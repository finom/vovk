import { Ajv, type Options, type ValidateFunction } from 'ajv';
import _Ajv2020 from 'ajv/dist/2020.js';
import _ajvFormats from 'ajv-formats';
import {
  createValidateOnClient,
  HttpException,
  HttpStatus,
  type VovkJSONSchemaBase,
  type VovkSchema,
} from 'vovk/create-validate-on-client';

// CJS packages: imported from ESM, the export may sit on .default
const Ajv2020 = _Ajv2020.default ?? _Ajv2020;
const ajvFormats = _ajvFormats.default ?? _ajvFormats;

export type VovkAjvConfig = {
  options?: Options;
  target?: 'draft-2020-12' | 'draft-07';
};

type Target = NonNullable<VovkAjvConfig['target']>;

const DEFAULT_OPTIONS: Options = {};

// a pattern is read with the u flag, which \p{…} needs (z.emoji()), and without it when the u flag refuses it,
// as it does escapes such as \- or \_ that JavaScript and Zod's regexes allow
const regExp = Object.assign(
  (pattern: string, flags: string) => {
    try {
      return new RegExp(pattern, flags);
    } catch (error) {
      if (!flags.includes('u')) throw error;
      return new RegExp(pattern, flags.replace('u', ''));
    }
  },
  // the code standalone validation would write, which vovk-ajv doesn't generate
  { code: 'new RegExp' }
);

const testFormat = (format: unknown, value: string): boolean => {
  if (typeof format === 'function') return !!format(value);
  if (format instanceof RegExp) return format.test(value);
  if (typeof format === 'object' && format !== null && 'validate' in format) return testFormat(format.validate, value);
  return true;
};

const canParseURL = (value: string) => {
  try {
    return !!new URL(value.trim());
  } catch {
    return false;
  }
};

// Zod's duration, which also takes a fraction of a second (PT0.5S)
const ZOD_DURATION = /^P(?:(\d+W)|(?!.*W)(?=\d|T\d)(\d+Y)?(\d+M)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+([.,]\d+)?S)?)?)$/;

// Valibot's isoDateTime() and isoTime() take no time zone and no seconds, ArkType's string.date.iso a date alone
const ZONE = '(?:Z|[+-]\\d{2}(?::?\\d{2})?)?';
const LOCAL_TIME = `(?:[01]\\d|2[0-3])(?::[0-5]\\d(?::(?:[0-5]\\d|60)(?:[.,]\\d+)?)?)?${ZONE}`;
const ISO_TIME = new RegExp(`^${LOCAL_TIME}$`, 'i');
const ISO_DATE_TIME = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})(?:[T ]${LOCAL_TIME})?$`, 'i');
// a letter outside ASCII, which Zod's unicodeEmail takes
const UNICODE_EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;

// Zod's z.url() takes what the URL parser takes, such as an IRI host or a space in the path, and z.iso.duration() a
// fraction of a second: a value that either ajv-formats or the validation library takes passes
const widenFormats = (ajv: Ajv) => {
  const { uri, duration, date, time, email, 'date-time': dateTime } = ajv.formats;
  ajv.addFormat('time', (value: string) => testFormat(time, value) || ISO_TIME.test(value));
  ajv.addFormat('date-time', (value: string) => {
    const [, day] = ISO_DATE_TIME.exec(value) ?? [];
    return testFormat(dateTime, value) || (day !== undefined && testFormat(date, day));
  });
  ajv.addFormat('email', (value: string) => testFormat(email, value) || UNICODE_EMAIL.test(value));
  ajv.addFormat('uri', (value: string) => testFormat(uri, value) || canParseURL(value));
  ajv.addFormat('duration', (value: string) => testFormat(duration, value) || ZOD_DURATION.test(value));
};

const createAjv = (options: Options, target: Target, coercesStrings: boolean) => {
  const AjvClass = target === 'draft-2020-12' ? Ajv2020 : Ajv;
  const ajv = new AjvClass({
    allErrors: true,
    // a schema is not registered by its $id, so two handlers that share one can't collide in a shared instance
    addUsedSchema: false,
    // strict mode refuses keywords JSON Schema doesn't define, such as Zod's example or OpenAPI's discriminator and x-*
    strict: false,
    // multipleOf is checked to six decimal places: 19.99 / 0.01 is not a whole number in floating point
    multipleOfPrecision: 6,
    // a form, the query and params hold strings, so "5" is checked as the number the server reads it as
    ...(coercesStrings && { coerceTypes: true }),
    ...options,
    code: { regExp, ...options.code },
  });
  ajvFormats(ajv);
  widenFormats(ajv);
  ajv.addKeyword('x-contentType');
  ajv.addKeyword('x-tsType');
  return ajv;
};

type AjvInstance = ReturnType<typeof createAjv>;

// where Ajv can't generate code, as under a CSP without 'unsafe-eval', the whole page or process gets no Ajv and the
// server validates alone; any other error, such as an option Ajv refuses, still throws
let generatesCode = true;

const tryCreateAjv = (options: Options, target: Target, coercesStrings: boolean) => {
  if (!generatesCode) return null;
  try {
    const ajv = createAjv(options, target, coercesStrings);
    // Ajv generates code only when it compiles a schema: the smallest one tells here whether it can
    ajv.compile(true);
    return ajv;
  } catch (error) {
    if ((error as Error | null)?.name !== 'EvalError') throw error;
    generatesCode = false;
    console.warn("[[v]] Client-side validation is skipped, Ajv can't generate code here:", error);
    return null;
  }
};

// null for a schema Ajv can't compile, which is left to the server
type Validator = ValidateFunction | null;

// Ajv keeps every function it compiles, so a schema compiles once per text, also when each call brings a new object
type CachedAjv = { ajv: AjvInstance | null; validators: WeakMap<object, Validator>; byText: Map<string, Validator> };

// one Ajv per options object, draft, and whether it coerces strings
const cache = new WeakMap<Options, Partial<Record<`${Target}${'' | ' coerced'}`, CachedAjv>>>();

// formats ajv-formats doesn't know, such as Zod's cuid, nanoid or e164, pass instead of failing compilation;
// Zod emits a pattern for most of them, which is still checked
const allowUnknownFormats = (ajv: AjvInstance, schema: unknown) => {
  if (typeof schema !== 'object' || schema === null) return;
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'format' && typeof value === 'string') {
      if (!ajv.formats[value]) ajv.addFormat(value, true);
    } else {
      allowUnknownFormats(ajv, value);
    }
  }
};

// keywords whose value is a schema or a list of them, and those whose value maps names to schemas
// biome-ignore format: a word list
const SUBSCHEMA_KEYWORDS = new Set([
  'items', 'prefixItems', 'additionalItems', 'contains', 'additionalProperties', 'unevaluatedItems',
  'unevaluatedProperties', 'propertyNames', 'not', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf',
]);
const SUBSCHEMA_MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions']);

// OpenAPI 3.0 writes an exclusive bound as a boolean next to minimum or maximum, JSON Schema as the bound itself
const toNumericBounds = (schema: unknown): unknown => {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return schema;
  const result: Record<string, unknown> = { ...schema };
  for (const [key, value] of Object.entries(result)) {
    if (SUBSCHEMA_KEYWORDS.has(key)) {
      result[key] = Array.isArray(value) ? value.map(toNumericBounds) : toNumericBounds(value);
    } else if (SUBSCHEMA_MAP_KEYWORDS.has(key) && typeof value === 'object' && value !== null) {
      result[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, toNumericBounds(sub)]));
    }
  }
  for (const [exclusive, bound] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ]) {
    if (typeof result[exclusive] !== 'boolean') continue;
    if (result[exclusive] && typeof result[bound] === 'number') {
      result[exclusive] = result[bound];
      delete result[bound];
    } else {
      delete result[exclusive];
    }
  }
  return result;
};

const getValidator = (
  schema: VovkJSONSchemaBase,
  options: Options,
  target: Target,
  coercesStrings: boolean,
  description: string
) => {
  const instances = cache.get(options) ?? {};
  cache.set(options, instances);
  const key = coercesStrings ? (`${target} coerced` as const) : target;
  const cached = instances[key] ?? {
    ajv: tryCreateAjv(options, target, coercesStrings),
    validators: new WeakMap(),
    byText: new Map(),
  };
  instances[key] = cached;
  if (!cached.ajv) return { ajv: null, validator: null };

  let validator = cached.validators.get(schema);
  if (validator === undefined) {
    const text = JSON.stringify(schema);
    validator = cached.byText.get(text);
    if (validator === undefined) {
      allowUnknownFormats(cached.ajv, schema);
      try {
        const bounded = toNumericBounds(schema) as VovkJSONSchemaBase;
        // Ajv resolves "$ref": "#", which a schema that refers to itself has, only in a schema with an $id;
        // with addUsedSchema set by the user the id would be registered, and two schemas would collide
        validator = cached.ajv.compile(
          cached.ajv.opts.addUsedSchema ? bounded : ({ $id: 'vovk', ...bounded } as VovkJSONSchemaBase)
        );
      } catch (error) {
        console.warn(`[[v]] Client-side validation of ${description} is skipped, Ajv can't compile its schema:`, error);
        validator = null;
      }
      cached.byText.set(text, validator);
    }
    cached.validators.set(schema, validator);
  }
  return { ajv: cached.ajv, validator };
};

// a file schema is { type: 'string', format: 'binary' }, which a File can't match, so it's checked as this string
const BINARY_PLACEHOLDER = '<binary>';

const toValidatable = (value: unknown): unknown =>
  value instanceof Blob ? BINARY_PLACEHOLDER : Array.isArray(value) ? value.map(toValidatable) : value;

const hasBinary = (value: unknown): boolean => value instanceof Blob || (Array.isArray(value) && value.some(hasBinary));

// copied only when it holds files, so Ajv options that edit the data in place, such as useDefaults, still apply
const withBinaryPlaceholders = (input: unknown) =>
  typeof input === 'object' && input !== null && !Array.isArray(input) && Object.values(input).some(hasBinary)
    ? Object.fromEntries(Object.entries(input).map(([key, value]) => [key, toValidatable(value)]))
    : input;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// Ajv coerces in place, so the query and params are checked as a copy and sent as given
const copyContainers = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(copyContainers)
    : isPlainObject(value)
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyContainers(item)]))
      : value;

// options that make Ajv edit the data it checks, which the caller's query and params must not see
const writesIntoData = (options: Options) => !!(options.useDefaults || options.removeAdditional || options.coerceTypes);

// a repeated key becomes an array, the way the server parses a form
const formToObject = (form: FormData | URLSearchParams) => {
  const result: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) {
    const entry = toValidatable(value);
    if (!Object.hasOwn(result, key)) {
      result[key] = entry;
      continue;
    }
    const existing = result[key];
    result[key] = Array.isArray(existing) ? [...existing, entry] : [existing, entry];
  }
  return result;
};

const validate = ({
  input,
  schema,
  type,
  endpoint,
  options,
  target,
}: {
  input: unknown;
  schema: VovkJSONSchemaBase;
  type: 'body' | 'query' | 'params';
  endpoint: string;
  options: Options;
  target: VovkAjvConfig['target'] | undefined;
}) => {
  // a falsy value is checked, but no value and binary data are not
  const isBinary = input instanceof Blob || input instanceof ArrayBuffer || ArrayBuffer.isView(input);
  if (input === undefined || !schema || isBinary) return;
  const schemaTarget = schema.$schema?.includes('://json-schema.org/draft-07/schema') ? 'draft-07' : 'draft-2020-12';
  const isForm = input instanceof FormData || input instanceof URLSearchParams;
  // a URL carries the query and params as strings
  const isURLPart = type === 'query' || type === 'params';
  const description = `the ${type} of ${endpoint}`;
  // query and params that are valid as given need no copy and no coercion
  if (isURLPart && !isForm && !writesIntoData(options)) {
    const { validator } = getValidator(schema, options, target ?? schemaTarget, false, description);
    // a schema Ajv can't compile is left to the server
    if (!validator || validator(input)) return;
  }
  const { ajv, validator } = getValidator(schema, options, target ?? schemaTarget, isForm || isURLPart, description);
  // the server validates the input anyway
  if (!ajv || !validator) return;
  const data = isForm ? formToObject(input) : isURLPart ? copyContainers(input) : withBinaryPlaceholders(input);

  if (!validator(data)) {
    throw new HttpException(
      HttpStatus.NULL,
      `Client-side validation failed. Invalid ${type}: ${ajv.errorsText(validator.errors)}`,
      {
        input: data,
        errors: validator.errors,
        endpoint,
      }
    );
  }
};

const getConfig = (schema: VovkSchema) => {
  const config = schema.meta?.config?.libs?.ajv as VovkAjvConfig | undefined;

  const options = config?.options ?? DEFAULT_OPTIONS;
  const target = config?.target;

  return { options, target };
};

export const validateOnClient = createValidateOnClient({
  validate: (input, schema, { endpoint, type, fullSchema }) => {
    const { options, target } = getConfig(fullSchema);

    validate({
      input,
      schema,
      target,
      endpoint,
      options,
      type,
    });
  },
});
