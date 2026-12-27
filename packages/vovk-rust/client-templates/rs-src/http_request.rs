use serde::{Serialize, de::DeserializeOwned};
use reqwest::{Client, Method};
use reqwest::multipart;
use std::cell::RefCell;
use std::collections::HashMap;
use std::error::Error;
use std::fmt;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{ready, Context, Poll};
use jsonschema::{Draft, Validator};
use serde_json::Value;
// relative paths, so the files also build as a module of another crate
use super::read_full_schema;
use once_cell::sync::Lazy;
use futures_util::{Stream, StreamExt, TryStreamExt};
use tokio_util::codec::{FramedRead, LinesCodec, LinesCodecError};
use tokio_util::io::StreamReader;

#[derive(Debug, Serialize)]
pub struct HttpException {
    message: String,
    status_code: i32,
    cause: Option<Value>,
    // the error behind a call that got no response or a broken one, such as reqwest's
    #[serde(skip)]
    source: Option<Box<dyn Error + Send + Sync>>,
}

impl HttpException {
    fn new(message: impl Into<String>, status_code: i32, cause: Option<Value>) -> Self {
        HttpException { message: message.into(), status_code, cause, source: None }
    }

    // a reqwest error without its URL, whose query may hold a token
    fn from_reqwest(error: reqwest::Error, status_code: i32) -> Self {
        Self::with_source(error.without_url(), status_code)
    }

    fn with_source(error: impl Error + Send + Sync + 'static, status_code: i32) -> Self {
        HttpException { message: error.to_string(), status_code, cause: None, source: Some(Box::new(error)) }
    }

    #[cfg_attr(not(doctest), doc = "The error message")]
    pub fn message(&self) -> &str {
        &self.message
    }

    #[cfg_attr(not(doctest), doc = "The HTTP status code, 0 when the call failed before a response came")]
    pub fn status_code(&self) -> i32 {
        self.status_code
    }

    #[cfg_attr(not(doctest), doc = "The cause the server sent with the error")]
    pub fn cause(&self) -> Option<&Value> {
        self.cause.as_ref()
    }
}

impl fmt::Display for HttpException {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "[Status: {}] {}", self.status_code, self.message)
    }
}

impl Error for HttpException {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        self.source.as_deref().map(|error| error as &(dyn Error + 'static))
    }
}

#[cfg_attr(not(doctest), doc = "Where a handler is: the segment's root, its path in the URL and the names that find it in the schema")]
pub struct Endpoint {
    pub api_root: &'static str,
    // empty for an OpenAPI mixin, whose root already points at the API
    pub segment_path: &'static str,
    pub segment_name: &'static str,
    pub controller_name: &'static str,
    pub handler_name: &'static str,
}

#[cfg_attr(not(doctest), doc = "The request body, as the handler's content type sends it")]
// a crate builds only the variants its procedures send
#[allow(dead_code)]
pub enum RequestBody<'a, B: ?Sized> {
    None,
    Json(&'a B),
    UrlEncoded(&'a B),
    Multipart(multipart::Form),
    Text(String, &'static str),
    Binary(Vec<u8>, &'static str),
}

static FULL_SCHEMA: Lazy<Result<Value, String>> = Lazy::new(|| {
    read_full_schema::read_full_schema()
        .map(|schema| serde_json::to_value(schema).expect("Failed to convert schema to Value"))
        .map_err(|e| format!("Failed to read schema: {}", e))
});

// segment, controller, handler and slot
type ValidatorKey = (&'static str, &'static str, &'static str, &'static str);

// each schema is compiled on its first use; None for one the jsonschema crate can't compile, which the server checks,
// as vovk-ajv leaves a schema Ajv can't compile to the server
static VALIDATORS: Lazy<Mutex<HashMap<ValidatorKey, Option<Arc<Validator>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

type ClientFactory = Arc<dyn Fn() -> Client + Send + Sync>;

static CLIENT_FACTORY: Lazy<Mutex<(u64, Option<ClientFactory>)>> = Lazy::new(|| Mutex::new((0, None)));

#[cfg_attr(not(doctest), doc = "Sets how the calls build their `reqwest::Client`, for example with a timeout, a proxy or default headers:")]
#[cfg_attr(not(doctest), doc = "`set_client_factory(|| reqwest::Client::builder().timeout(Duration::from_secs(30)).build().unwrap())`.")]
#[cfg_attr(not(doctest), doc = "The client is the crate's reqwest, which it re-exports as `reqwest`.")]
#[cfg_attr(not(doctest), doc = "It is called again for each thread and tokio runtime the calls run on, and for the calls made after it is set.")]
pub fn set_client_factory(factory: impl Fn() -> Client + Send + Sync + 'static) {
    let mut slot = CLIENT_FACTORY.lock().unwrap_or_else(|e| e.into_inner());
    *slot = (slot.0 + 1, Some(Arc::new(factory)));
}

thread_local! {
    // a pooled connection works only while the runtime that opened it runs, and a current-thread runtime runs only in
    // block_on: the thread keeps a client for the runtime it calls from and builds a new one when the runtime changes
    static CLIENT: RefCell<Option<(tokio::runtime::Id, u64, Client)>> = const { RefCell::new(None) };
}

fn client() -> Client {
    let runtime = tokio::runtime::Handle::current().id();
    let (version, factory) = CLIENT_FACTORY.lock().unwrap_or_else(|e| e.into_inner()).clone();
    CLIENT.with_borrow_mut(|slot| match slot {
        Some((id, built_with, client)) if *id == runtime && *built_with == version => client.clone(),
        _ => slot.insert((runtime, version, factory.map_or_else(Client::new, |factory| factory()))).2.clone(),
    })
}

// draft 7 only when the schema declares it, any other schema is read as 2020-12, as vovk-ajv does
fn compile_schema(schema: &Value) -> Result<Validator, String> {
    let is_draft7 = schema
        .get("$schema")
        .and_then(Value::as_str)
        .is_some_and(|uri| uri.contains("://json-schema.org/draft-07/schema"));
    jsonschema::options()
        .with_draft(if is_draft7 { Draft::Draft7 } else { Draft::Draft202012 })
        .should_validate_formats(true)
        // as zod checks them, so the client takes what the server takes
        .with_format("uri", is_url)
        .with_format("time", is_iso_time)
        .with_format("date-time", is_iso_date_time)
        .with_format("email", is_email)
        .with_format("duration", is_duration)
        .with_format("hostname", is_hostname)
        .offline()
        .build(&with_rust_patterns(schema))
        .map_err(|e| e.to_string())
}

// the +json type the procedure declares when it doesn't take application/json
fn json_content_type(body_schema: Option<&Value>) -> &str {
    let declared: Vec<&str> = body_schema
        .and_then(|schema| schema.get("x-contentType"))
        .and_then(Value::as_array)
        .map(|types| types.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if declared.iter().any(|t| matches!(*t, "application/json" | "application/*" | "*/*")) {
        return "application/json";
    }
    declared.into_iter().find(|t| is_json(t)).unwrap_or("application/json")
}

// a clock time; Valibot's isoTime() takes no seconds and no time zone
fn is_iso_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    let number = |at: usize, max: u8| {
        matches!(bytes.get(at..at + 2), Some([a, b]) if a.is_ascii_digit() && b.is_ascii_digit() && (a - b'0') * 10 + (b - b'0') <= max)
    };
    if !number(0, 23) {
        return false;
    }
    let mut at = 2;
    for max in [59, 60] {
        if bytes.get(at) != Some(&b':') {
            break;
        }
        if !number(at + 1, max) {
            return false;
        }
        at += 3;
    }
    if at == 8 && matches!(bytes.get(at), Some(b'.' | b',')) {
        let digits = bytes[at + 1..].iter().take_while(|b| b.is_ascii_digit()).count();
        if digits == 0 {
            return false;
        }
        at += 1 + digits;
    }
    match &bytes[at..] {
        [] | [b'Z' | b'z'] => true,
        [b'+' | b'-', ..] => number(at + 1, 23) && match bytes.len() - at {
            3 => true,
            5 => number(at + 3, 59),
            6 => bytes[at + 3] == b':' && number(at + 4, 59),
            _ => false,
        },
        _ => false,
    }
}

// a date with a time; Valibot's isoDateTime() takes no seconds and no time zone, ArkType's string.date.iso a date alone
fn is_iso_date_time(value: &str) -> bool {
    static DATE: Lazy<Validator> = Lazy::new(|| {
        jsonschema::options()
            .should_validate_formats(true)
            .build(&serde_json::json!({ "type": "string", "format": "date" }))
            .expect("a valid schema")
    });
    let (Some(date), Some(rest)) = (value.get(..10), value.get(10..)) else { return false };
    DATE.is_valid(&Value::String(date.to_string()))
        && (rest.is_empty() || rest.strip_prefix(['T', 't', ' ']).is_some_and(is_iso_time))
}

// one @ between a name and a host with a dot, in any letters, as Zod's unicodeEmail takes
fn is_email(value: &str) -> bool {
    let Some((name, host)) = value.split_once('@') else { return false };
    !name.is_empty()
        && !value.contains(char::is_whitespace)
        && !host.contains('@')
        && host.contains('.')
        && host.split('.').all(|label| !label.is_empty())
}

// what new URL() parses, as z.url() checks it
fn is_url(value: &str) -> bool {
    reqwest::Url::parse(value.trim()).is_ok()
}

// ISO 8601 as z.iso.duration() reads it: P, then weeks alone, or years, months, days and a time part of hours, minutes
// and seconds, each in that order, with a fraction only on the seconds
fn is_duration(value: &str) -> bool {
    let Some(rest) = value.strip_prefix('P') else { return false };
    if let Some(weeks) = rest.strip_suffix('W') {
        return is_digits(weeks);
    }
    let (date, time) = match rest.split_once('T') {
        Some((date, time)) => (date, Some(time)),
        None => (rest, None),
    };
    let time_ok = time.is_none_or(|time| time.starts_with(|c: char| c.is_ascii_digit()) && has_units(time, "HMS"));
    (!date.is_empty() || time.is_some()) && has_units(date, "YMD") && time_ok
}

fn is_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

// numbers each followed by one of the designators, in their order and at most once; a fraction only before S
fn has_units(mut value: &str, designators: &str) -> bool {
    let mut allowed = designators;
    while !value.is_empty() {
        let Some(end) = value.find(|c: char| !c.is_ascii_digit() && c != '.' && c != ',') else { return false };
        let (number, rest) = value.split_at(end);
        let Some(designator) = rest.chars().next() else { return false };
        let Some(position) = allowed.find(designator) else { return false };
        let fraction = number.split_once(['.', ',']);
        let number_ok = match fraction {
            Some((whole, part)) => designator == 'S' && is_digits(whole) && is_digits(part),
            None => is_digits(number),
        };
        if !number_ok {
            return false;
        }
        allowed = &allowed[position + 1..];
        value = &rest[1..];
    }
    true
}

// as z.hostname() reads it: up to 253 characters and an optional trailing dot, labels of 1 to 63 letters, digits and
// hyphens that neither start nor end with a hyphen
fn is_hostname(value: &str) -> bool {
    let name = value.strip_suffix('.').unwrap_or(value);
    (1..=253).contains(&name.len())
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
}

// a schema pattern is a JavaScript one: \< and \> are the characters, not word boundaries, and a [ inside a class is
// the character, not a nested class
fn to_rust_pattern(pattern: &str) -> String {
    let mut rust = String::with_capacity(pattern.len());
    let mut chars = pattern.chars();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some(escaped @ ('<' | '>')) => rust.push(escaped),
                Some(escaped) => {
                    rust.push('\\');
                    rust.push(escaped);
                }
                None => rust.push('\\'),
            },
            '[' if in_class => rust.push_str("\\["),
            '[' => {
                in_class = true;
                rust.push(c);
            }
            ']' => {
                in_class = false;
                rust.push(c);
            }
            _ => rust.push(c),
        }
    }
    rust
}

// the schema with its patterns in Rust's dialect; a const, an enum, a default or examples are data, left as they are
fn with_rust_patterns(schema: &Value) -> Value {
    // a map of names, or of patterns, each to a schema
    let schemas = |map: &serde_json::Map<String, Value>, key: fn(&str) -> String| {
        Value::Object(map.iter().map(|(name, schema)| (key(name), with_rust_patterns(schema))).collect())
    };
    match schema {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| {
                    let value = match (key.as_str(), value) {
                        ("pattern", Value::String(pattern)) => Value::String(to_rust_pattern(pattern)),
                        ("patternProperties", Value::Object(map)) => schemas(map, to_rust_pattern),
                        ("properties" | "$defs" | "definitions" | "dependentSchemas", Value::Object(map)) => {
                            schemas(map, str::to_string)
                        }
                        ("const" | "enum" | "default" | "examples", _) => value.clone(),
                        _ => with_rust_patterns(value),
                    };
                    (key.clone(), value)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(with_rust_patterns).collect()),
        _ => schema.clone(),
    }
}

fn validate(endpoint: &Endpoint, label: &'static str, schema: &Value, value: &Value) -> Result<(), String> {
    let key = (endpoint.segment_name, endpoint.controller_name, endpoint.handler_name, label);
    let cached = VALIDATORS.lock().unwrap_or_else(|e| e.into_inner()).get(&key).cloned();
    let validator = match cached {
        Some(validator) => validator,
        None => {
            // such as a pattern with a JavaScript construct Rust's regex can't read: [^], \k<name> or a{,3}
            let validator = compile_schema(schema).ok().map(Arc::new);
            VALIDATORS.lock().unwrap_or_else(|e| e.into_inner()).insert(key, validator.clone());
            validator
        }
    };
    let Some(validator) = validator else { return Ok(()) };
    let errors: Vec<String> = validator
        .iter_errors(value)
        .map(|err| format!("{}: {}", err.instance_path(), err))
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!("{} validation failed: {}", label, errors.join(", ")))
    }
}

// a number as JavaScript prints it, so 5.0 stays "5"
fn number_to_string(number: &serde_json::Number) -> String {
    match number.as_f64() {
        Some(float) if number.is_f64() && float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 => {
            format!("{}", float as i64)
        }
        _ => number.to_string(),
    }
}

// "", "." and ".." would drop or climb a path segment and so reach another route; any other value is encoded, so "%2e"
// goes out as "%252e"
fn is_unsafe_segment(value: &str) -> bool {
    matches!(value, "" | "." | "..")
}

// a form field is text: null is left out, an array repeats its key and an object is sent as JSON; a property with an
// OpenAPI style goes in that style
fn to_form_fields(value: &Value, styles: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    let map = value.as_object().ok_or("A form body must be an object")?;
    let mut fields = Vec::new();
    for (key, value) in map {
        if let Some(style) = styles.and_then(|styles| styles.get(key)) {
            for field in styled_fields(key, value, Some(style)) {
                fields.push((field.key, field.parts.join(field.delimiter)));
            }
            continue;
        }
        let items = match value {
            Value::Array(items) => items.iter().collect(),
            other => vec![other],
        };
        for item in items {
            match item {
                Value::Null => {}
                Value::String(text) => fields.push((key.clone(), text.clone())),
                Value::Number(number) => fields.push((key.clone(), number_to_string(number))),
                Value::Bool(flag) => fields.push((key.clone(), flag.to_string())),
                other => fields.push((key.clone(), other.to_string())),
            }
        }
    }
    Ok(fields)
}

// a field of an OpenAPI style: the key, its parts and what joins them
struct StyledField {
    key: String,
    parts: Vec<String>,
    delimiter: &'static str,
}

// null is left out, an array or an object is JSON
fn style_part(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number_to_string(number)),
        other => Some(other.to_string()),
    }
}

// deepObject: a bracket for every nested key, an array item by its index
fn deep_fields(key: &str, value: &Value, fields: &mut Vec<StyledField>) {
    match value {
        Value::Object(map) => map.iter().for_each(|(k, v)| deep_fields(&format!("{}[{}]", key, k), v, fields)),
        Value::Array(items) => items.iter().enumerate().for_each(|(i, v)| deep_fields(&format!("{}[{}]", key, i), v, fields)),
        _ => fields.extend(style_part(value).map(|part| StyledField { key: key.to_string(), parts: vec![part], delimiter: "" })),
    }
}

// a query parameter or a form property in the style and explode an OpenAPI document declares, as the TypeScript client
// sends it; without either, form and exploded
fn styled_fields(name: &str, value: &Value, style: Option<&Value>) -> Vec<StyledField> {
    // the document gives the parameter a JSON media type
    if style.and_then(|s| s.get("json")) == Some(&Value::Bool(true)) {
        return vec![StyledField { key: name.to_string(), parts: vec![value.to_string()], delimiter: "" }];
    }
    let style_name = style.and_then(|s| s.get("style")).and_then(Value::as_str).unwrap_or("form");
    let explode = style.and_then(|s| s.get("explode")).and_then(Value::as_bool).unwrap_or(style_name == "form");
    let mut fields = Vec::new();
    if style_name == "deepObject" && (value.is_object() || value.is_array()) {
        deep_fields(name, value, &mut fields);
        return fields;
    }
    let delimiter = match style_name {
        "spaceDelimited" => " ",
        "pipeDelimited" => "|",
        _ => ",",
    };
    let entries: Vec<(String, String)> = match value {
        Value::Array(items) => items.iter().filter_map(|item| Some((name.to_string(), style_part(item)?))).collect(),
        Value::Object(map) => map.iter().filter_map(|(key, item)| Some((key.clone(), style_part(item)?))).collect(),
        _ => {
            fields.extend(style_part(value).map(|part| StyledField { key: name.to_string(), parts: vec![part], delimiter }));
            return fields;
        }
    };
    if entries.is_empty() {
        return fields;
    }
    if explode {
        fields.extend(entries.into_iter().map(|(key, part)| StyledField { key, parts: vec![part], delimiter }));
    } else {
        let parts = if value.is_array() {
            entries.into_iter().map(|(_, part)| part).collect()
        } else {
            entries.into_iter().flat_map(|(key, part)| [key, part]).collect()
        };
        fields.push(StyledField { key: name.to_string(), parts, delimiter });
    }
    fields
}

// a space joins as %20, other delimiters stay as they are, so an encoded one inside a value isn't read as one
fn build_styled_query_string(query: &Value, styles: Option<&Value>) -> String {
    let Value::Object(map) = query else { return String::new() };
    map.iter()
        .flat_map(|(name, value)| styled_fields(name, value, styles.and_then(|styles| styles.get(name))))
        .map(|field| {
            let parts: Vec<String> = field.parts.iter().map(|part| urlencoding::encode(part).into_owned()).collect();
            let delimiter = if field.delimiter == " " { "%20" } else { field.delimiter };
            format!("{}={}", urlencoding::encode(&field.key), parts.join(delimiter))
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn prepare_request<B, Q, P>(
    endpoint: &Endpoint,
    body: RequestBody<'_, B>,
    query: Option<&Q>,
    params: Option<&P>,
    headers: Option<&HashMap<String, String>>,
    api_root: Option<&str>,
    disable_client_validation: bool,
) -> Result<(reqwest::RequestBuilder, Option<String>), Box<dyn Error + Send + Sync>>
where
    B: Serialize + ?Sized,
    Q: Serialize + ?Sized,
    P: Serialize + ?Sized,
{
    let schema = match &*FULL_SCHEMA {
        Ok(schema) => schema,
        Err(e) => return Err(format!("Failed to load schema: {}", e).into()),
    };
    
    let segment = schema.get("segments")
        .and_then(|s| s.get(endpoint.segment_name))
        .ok_or("Segment not found")?;
    
    let controller = segment.get("controllers")
        .and_then(|c| c.get(endpoint.controller_name))
        .ok_or("Controller not found")?;
    
    let handlers = controller.get("handlers")
        .and_then(|h| h.as_object())
        .ok_or("Handlers not found")?;
    
    let handler = handlers.get(endpoint.handler_name).ok_or("Handler not found")?;
    // an OpenAPI mixin's controller has no prefix
    let prefix = controller.get("prefix")
        .and_then(|p| p.as_str())
        .unwrap_or("");
    let handler_path = handler.get("path")
        .and_then(|p| p.as_str())
        .ok_or("Path not found")?;
    let http_method = handler.get("httpMethod")
        .ok_or("HTTP method not found")?
        .as_str()
        .ok_or("HTTP method is not a string")?;
    // a mixin's errorMessageKey: where its error bodies hold the message
    let error_message_key = handler
        .get("operationObject")
        .and_then(|operation| operation.get("x-errorMessageKey"))
        .and_then(Value::as_str)
        .map(str::to_string);
    // an OpenAPI mixin sends its query and an urlencoded body in the styles its document declares
    let misc = handler.get("misc");
    let is_mixin = misc.and_then(|misc| misc.get("isOpenAPIMixin")) == Some(&Value::Bool(true));
    let query_styles = misc.and_then(|misc| misc.get("queryStyles"));
    let form_styles = misc.and_then(|misc| misc.get("formStyles"));
    let default_validation = Value::Object(serde_json::Map::new());
    let validation = handler
        .get("validation")
        .unwrap_or(&default_validation);

    let path = [endpoint.segment_path, prefix, handler_path]
        .iter()
        .flat_map(|part| part.split('/'))
        .filter(|piece| !piece.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    let root = api_root.unwrap_or(endpoint.api_root).trim_end_matches('/');
    let mut url = if path.is_empty() { root.to_string() } else { format!("{}/{}", root, path) };
    // a mixin path keeps the trailing slash its OpenAPI document declares, as the TypeScript client sends it: /items/
    // and /items are different paths
    if handler_path.ends_with('/') {
        url.push('/');
    }

    let body_value = match &body {
        RequestBody::Json(b) | RequestBody::UrlEncoded(b) => {
            Some(serde_json::to_value(b).map_err(|e| format!("Failed to serialize body: {}", e))?)
        }
        // checked as the string it is, never sent as JSON
        RequestBody::Text(text, _) if !disable_client_validation => Some(Value::String(text.clone())),
        _ => None,
    };
        
    let query_value = query.map(serde_json::to_value)
        .transpose()
        .map_err(|e| format!("Failed to serialize query: {}", e))?;
        
    let params_value = params.map(serde_json::to_value)
        .transpose()
        .map_err(|e| format!("Failed to serialize params: {}", e))?;

    if !disable_client_validation {
        // a multipart or binary body is left to the server
        if let Some(body_schema) = validation.get("body") {
            if let Some(ref body_val) = body_value {
                validate(endpoint, "Body", body_schema, body_val)?;
            } else if matches!(body, RequestBody::None) && http_method != "GET" {
                return Err("Body is required for validation but not provided".into());
            }
        }
        
        if let Some(query_schema) = validation.get("query") {
            if let Some(ref query_val) = query_value {
                validate(endpoint, "Query", query_schema, query_val)?;
            } else {
                return Err("Query is required for validation but not provided".into());
            }
        }
        
        if let Some(params_schema) = validation.get("params") {
            if let Some(ref params_val) = params_value {
                validate(endpoint, "Params", params_schema, params_val)?;
            } else {
                return Err("Params are required for validation but not provided".into());
            }
        }
    }

    if let Some(Value::Object(map)) = &params_value {
        for (key, value) in map {
            let placeholder = format!("{{{}}}", key);
            if !url.contains(&placeholder) {
                continue;
            }
            let segment = match value {
                Value::String(s) => s.clone(),
                Value::Number(n) => number_to_string(n),
                Value::Bool(b) => b.to_string(),
                // a missing value keeps its placeholder, which is reported below
                Value::Null => continue,
                _ => return Err(format!("Param {} must be a string, a number or a boolean", key).into()),
            };
            if is_unsafe_segment(&segment) {
                return Err(format!("Param {} can't be empty, \".\" or \"..\", got {:?}", key, segment).into());
            }
            url = url.replace(&placeholder, &urlencoding::encode(&segment));
        }
    }

    let missing: Vec<&str> = url
        .split('{')
        .skip(1)
        .filter_map(|rest| rest.split_once('}').map(|(name, _)| name))
        .collect();
    if !missing.is_empty() {
        return Err(format!("Missing params: {}", missing.join(", ")).into());
    }

    if let Some(ref query_val) = query_value {
        let query_string = if is_mixin {
            build_styled_query_string(query_val, query_styles)
        } else {
            build_query_string(query_val, "")
        };
        if !query_string.is_empty() {
            if url.contains('?') {
                url += "&";
            } else {
                url += "?";
            }
            url += &query_string;
        }
    }

    let mut headers_map = reqwest::header::HeaderMap::new();
    headers_map.insert("Accept", "application/jsonl, application/json".parse().unwrap());
    let content_type = match &body {
        RequestBody::Json(_) => Some(json_content_type(validation.get("body"))),
        RequestBody::UrlEncoded(_) => Some("application/x-www-form-urlencoded"),
        RequestBody::Text(_, content_type) | RequestBody::Binary(_, content_type) => Some(*content_type),
        // reqwest writes the multipart boundary itself
        RequestBody::Multipart(_) | RequestBody::None => None,
    };
    if let Some(content_type) = content_type {
        let value = reqwest::header::HeaderValue::from_str(content_type)
            .map_err(|e| format!("Invalid content type {}: {}", content_type, e))?;
        headers_map.insert("Content-Type", value);
    }

    // a value goes out without the spaces, tabs and line breaks around it, and as Latin-1 bytes, as fetch sends it; a
    // name or value that is still invalid, such as one with a character past U+00FF, fails the call, which otherwise
    // would go out without it (the value stays out of the message)
    if let Some(provided_headers) = headers {
        for (key, value) in provided_headers {
            let header_name = reqwest::header::HeaderName::from_bytes(key.as_bytes())
                .map_err(|_| format!("Invalid header name {:?}", key))?;
            let latin1: Option<Vec<u8>> = value
                .trim_matches(|c| matches!(c, ' ' | '\t' | '\r' | '\n'))
                .chars()
                .map(|c| u8::try_from(c).ok())
                .collect();
            let header_value = latin1
                .and_then(|bytes| reqwest::header::HeaderValue::from_bytes(&bytes).ok())
                .ok_or_else(|| format!("Invalid value of header {:?}", key))?;
            headers_map.insert(header_name, header_value);
        }
    }

    let method = match http_method.to_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "DELETE" => Method::DELETE,
        "PATCH" => Method::PATCH,
        "OPTIONS" => Method::OPTIONS,
        "HEAD" => Method::HEAD,
        "QUERY" => Method::from_bytes(b"QUERY").map_err(|e| e.to_string())?,
        _ => return Err("Invalid HTTP method".into()),
    };

    let request = client().request(method, &url).headers(headers_map);

    let request = match body {
        RequestBody::None => request,
        RequestBody::Json(_) => request.json(&body_value),
        RequestBody::UrlEncoded(_) => request.form(&to_form_fields(body_value.as_ref().unwrap_or(&Value::Null), form_styles)?),
        // names go out raw in quotes, as browsers write them: the server reads no name*=utf-8''... form
        RequestBody::Multipart(form) => request.multipart(form.percent_encode_noop()),
        RequestBody::Text(text, _) => request.body(text),
        RequestBody::Binary(bytes, _) => request.body(bytes),
    };

    Ok((request, error_message_key))
}

fn location(response: &reqwest::Response) -> Option<String> {
    let value = response.headers().get(reqwest::header::LOCATION)?;
    value.to_str().ok().map(str::to_string)
}

// "application/json; charset=utf-8" => "application/json"
fn media_type(response: &reqwest::Response) -> String {
    response
        .headers()
        .get("Content-Type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn is_json(media_type: &str) -> bool {
    media_type == "application/json" || media_type.ends_with("+json")
}

fn is_json_lines(media_type: &str) -> bool {
    matches!(media_type, "application/jsonl" | "application/jsonlines" | "application/x-ndjson")
}

// text/* or any type that names a charset
fn is_text(response: &reqwest::Response, media_type: &str) -> bool {
    media_type.starts_with("text/")
        || response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.split(';').skip(1).any(|p| p.trim().to_ascii_lowercase().starts_with("charset=")))
}

// as the TypeScript client reads an error: the JSON message, or the value at the errorMessageKey path such as
// "error.message", else the detail or title of a problem document, else the text a proxy sent; the cause is the body's
// cause, or the whole JSON body
fn error_from_body(
    body: &[u8],
    media_type: &str,
    status: reqwest::StatusCode,
    location: Option<&str>,
    error_message_key: Option<&str>,
) -> HttpException {
    let status_code = status.as_u16() as i32;
    if let (true, Some(location)) = (status.is_redirection(), location) {
        let reason = status.canonical_reason().unwrap_or("Redirect");
        return HttpException::new(format!("{} to {} was not followed", reason, location), status_code, None);
    }
    let text = String::from_utf8_lossy(body).trim().to_string();
    let json = if is_json(media_type) { serde_json::from_slice::<Value>(body).ok() } else { None };
    let message = json
        .as_ref()
        .and_then(|value| {
            [error_message_key.unwrap_or("message"), "detail", "title"]
                .iter()
                .find_map(|path| path.split('.').try_fold(value, |value, key| value.get(key))?.as_str())
        })
        .map(str::to_string)
        .unwrap_or(if text.is_empty() {
            status.canonical_reason().unwrap_or("Unknown error").to_string()
        } else {
            text
        });
    let cause = json.map(|value| match value.get("cause") {
        Some(cause) if !cause.is_null() => cause.clone(),
        _ => value,
    });
    HttpException::new(message, status_code, cause)
}

// a text success that is not JSON: an empty body is null, text is a string unless the output type wants JSON
fn read_text<T: DeserializeOwned>(text: &str, status_code: i32) -> Result<T, HttpException> {
    let to_error = |e: serde_json::Error| HttpException::new(e.to_string(), status_code, None);
    if text.is_empty() {
        return serde_json::from_value(Value::Null).map_err(to_error);
    }
    serde_json::from_value(Value::String(text.to_string()))
        .or_else(|e| serde_json::from_str(text).map_err(|_| e))
        .map_err(to_error)
}

// a success of any other type, as a file: an empty body is null, the bytes are a base64 string, the one form a JSON
// value holds at about their size
fn read_bytes<T: DeserializeOwned>(body: &[u8], status_code: i32) -> Result<T, HttpException> {
    let value = if body.is_empty() { Value::Null } else { Value::String(base64(body)) };
    serde_json::from_value(value).map_err(|e| HttpException::new(e.to_string(), status_code, None))
}

// standard base64 with padding
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = ((chunk[0] as u32) << 16) | ((*chunk.get(1).unwrap_or(&0) as u32) << 8) | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= chunk.len() { ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[allow(dead_code)]
pub async fn http_request<T, B, Q, P>(
    endpoint: &Endpoint,
    body: RequestBody<'_, B>,
    query: Option<&Q>,
    params: Option<&P>,
    headers: Option<&HashMap<String, String>>,
    api_root: Option<&str>,
    disable_client_validation: bool,
) -> Result<T, HttpException> 
where 
    T: DeserializeOwned + 'static,
    B: Serialize + ?Sized,
    Q: Serialize + ?Sized,
    P: Serialize + ?Sized,
{
    let (request, error_message_key) = prepare_request(
        endpoint,
        body,
        query,
        params,
        headers,
        api_root,
        disable_client_validation,
    ).map_err(|e| HttpException::new(e.to_string(), 0, None))?;

    let response = request.send().await.map_err(|e| HttpException::from_reqwest(e, 0))?;

    let status = response.status();
    let status_code = status.as_u16() as i32;
    let media_type = media_type(&response);
    let location = location(&response);

    // decoded by the charset it names, UTF-8 by default
    if status.is_success() && !is_json(&media_type) && !is_json_lines(&media_type) && is_text(&response, &media_type) {
        let text = response.text().await.map_err(|e| HttpException::from_reqwest(e, status_code))?;
        return read_text(&text, status_code);
    }

    let bytes = response.bytes().await.map_err(|e| HttpException::from_reqwest(e, status_code))?;

    // a 2xx body may hold any keys; a redirect reqwest didn't follow, as for a multipart body it can't send again,
    // is an error like any other status
    if !status.is_success() {
        return Err(error_from_body(&bytes, &media_type, status, location.as_deref(), error_message_key.as_deref()));
    }

    if is_json_lines(&media_type) {
        // a stream read in one call: its items as an array, an error line fails the call
        let mut items = Vec::new();
        for line in String::from_utf8_lossy(&bytes).lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let value: Value =
                serde_json::from_str(line).map_err(|e| HttpException::new(e.to_string(), status_code, None))?;
            if is_error_line(&value) {
                return Err(error_from_line(&value, status_code));
            }
            items.push(value);
        }
        return serde_json::from_value(Value::Array(items))
            .map_err(|e| HttpException::new(e.to_string(), status_code, None));
    }

    if is_json(&media_type) && !bytes.is_empty() {
        return serde_json::from_slice::<T>(&bytes).map_err(|e| HttpException::new(e.to_string(), status_code, None));
    }

    read_bytes(&bytes, status_code)
}

#[allow(dead_code)]
pub async fn http_request_stream<T, B, Q, P>(
    endpoint: &Endpoint,
    body: RequestBody<'_, B>,
    query: Option<&Q>,
    params: Option<&P>,
    headers: Option<&HashMap<String, String>>,
    api_root: Option<&str>,
    disable_client_validation: bool,
) -> Result<Pin<Box<dyn Stream<Item = Result<T, HttpException>> + Send>>, HttpException> 
where 
    T: DeserializeOwned + 'static,
    B: Serialize + ?Sized,
    Q: Serialize + ?Sized,
    P: Serialize + ?Sized,
{
    let (request, error_message_key) = prepare_request(
        endpoint,
        body,
        query,
        params,
        headers,
        api_root,
        disable_client_validation,
    ).map_err(|e| HttpException::new(e.to_string(), 0, None))?;

    let response = request.send().await.map_err(|e| HttpException::from_reqwest(e, 0))?;

    let status = response.status();
    let status_code = status.as_u16() as i32;

    if !status.is_success() {
        let media_type = media_type(&response);
        let location = location(&response);
        let bytes = response.bytes().await.unwrap_or_default();
        return Err(error_from_body(&bytes, &media_type, status, location.as_deref(), error_message_key.as_deref()));
    }

    let byte_stream = response
        .bytes_stream()
        .map_err(|e| std::io::Error::other(e.without_url()));

    let reader = StreamReader::new(byte_stream);
    let lines = FramedRead::new(reader, LinesCodec::new());

    let json_stream = lines.filter_map(move |line| async move {
        match line {
            Ok(content) => {
                let trimmed = content.trim();
                if trimmed.is_empty() {
                    return None;
                }

                match serde_json::from_str::<Value>(trimmed) {
                    Ok(value) => Some(Ok(value)),
                    Err(e) => Some(Err(HttpException::new(e.to_string(), status_code, None))),
                }
            }
            // a stream cut or broken on the way: reqwest's error, out of the io::Error the lines are read through, as
            // for any other call
            Err(LinesCodecError::Io(error)) => Some(Err(match error.downcast::<reqwest::Error>() {
                Ok(error) => HttpException::from_reqwest(error, status_code),
                Err(error) => HttpException::with_source(LinesCodecError::Io(error), status_code),
            })),
            Err(e) => Some(Err(HttpException::with_source(e, status_code))),
        }
    });

    let typed_stream = json_stream.map(move |result| {
        result.and_then(|value| {
            if is_error_line(&value) {
                Err(error_from_line(&value, status_code))
            } else {
                serde_json::from_value::<T>(value).map_err(|e| HttpException::new(e.to_string(), status_code, None))
            }
        })
    });

    Ok(Box::pin(UntilError { stream: Some(Box::pin(typed_stream)) }))
}

// the first error ends the stream, as in the TypeScript client: an error line, a line that isn't JSON or isn't the
// item type, or a body that broke off
struct UntilError<S> {
    stream: Option<S>,
}

impl<S, T> Stream for UntilError<S>
where
    S: Stream<Item = Result<T, HttpException>> + Unpin,
{
    type Item = Result<T, HttpException>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let Some(stream) = self.stream.as_mut() else { return Poll::Ready(None) };
        let item = ready!(stream.poll_next_unpin(cx));
        if !matches!(item, Some(Ok(_))) {
            // drops the response, which closes its connection
            self.stream = None;
        }
        Poll::Ready(item)
    }
}

// only the envelope a responder writes ends the stream, not a data item that happens to have these keys
fn is_error_line(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.get("isError") == Some(&Value::Bool(true))
                && map.contains_key("reason")
                && map.keys().all(|key| key == "isError" || key == "reason" || key == "statusCode")
        }
        _ => false,
    }
}

fn error_from_line(value: &Value, status_code: i32) -> HttpException {
    let message = match &value["reason"] {
        Value::String(reason) => reason.clone(),
        reason => reason.to_string(),
    };
    let line_status_code = value["statusCode"].as_i64().map(|code| code as i32);
    HttpException::new(message, line_status_code.unwrap_or(status_code), None)
}

fn build_query_string(data: &Value, prefix: &str) -> String {
    match data {
        Value::Object(map) => {
            let parts: Vec<String> = map
                .iter()
                .map(|(k, v)| {
                    let new_prefix = if prefix.is_empty() {
                        k.to_string()
                    } else {
                        format!("{}[{}]", prefix, k)
                    };
                    build_query_string(v, &new_prefix)
                })
                .filter(|part| !part.is_empty())
                .collect();
            parts.join("&")
        }
        Value::Array(arr) => {
            // an item that sends nothing, such as null, takes no index: the server reads indexes with a gap as an object
            let mut parts: Vec<String> = Vec::new();
            for item in arr {
                let part = build_query_string(item, &format!("{}[{}]", prefix, parts.len()));
                if !part.is_empty() {
                    parts.push(part);
                }
            }
            parts.join("&")
        }
        Value::Null => String::new(),
        _ => {
            let value_str = match data {
                Value::String(s) => s.clone(),
                Value::Number(n) => number_to_string(n),
                _ => data.to_string(),
            };
            format!("{}={}", urlencoding::encode(prefix), urlencoding::encode(&value_str))
        }
    }
}

