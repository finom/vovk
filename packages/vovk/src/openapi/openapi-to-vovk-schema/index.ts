import type {
  ContentObject,
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  PathItemObject,
  RequestBodyObject,
  ResponseObject,
  ServerObject,
} from 'openapi3-ts/oas31';
import { schemaToTsType } from '../../samples/schema-to-ts-type.js';
import type { VovkOpenAPIMixinNormalized } from '../../types/config.js';
import type { VovkHandlerSchema, VovkSchema } from '../../types/core.js';
import { type HttpMethod, VovkSchemaIdEnum } from '../../types/enums.js';
import type { VovkJSONSchemaBase } from '../../types/json-schema.js';
import type { ContentType } from '../../types/validation.js';
import { resolveLocalRef } from '../../utils/map-json-schema-refs.js';
import { isJSONMediaType, JSON_LINES_MEDIA_TYPES } from '../../utils/media-types.js';
import { applyComponentsSchemas } from './apply-components-schemas.js';
import { inlineRefs } from './inline-refs.js';
import { mapSubschemas, SUBSCHEMA_MAP_KEYWORDS } from './map-subschemas.js';
import { normalizeOpenAPI30 } from './normalize-openapi-30.js';
import { normalizeSwagger2 } from './normalize-swagger-2.js';
import { pruneComponentsSchemas } from './prune-components-schemas.js';

// the Path Item fields that hold an operation; fetch refuses TRACE, so it has no client method
// query is the QUERY method of OpenAPI 3.2
const OPERATION_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'query']);

const BODY_CONTENT_TYPES: ContentType[] = [
  'application/json',
  'multipart/form-data',
  'application/x-www-form-urlencoded',
  'text/plain',
  'application/octet-stream',
];

const mediaTypeEssence = (mediaType: string) => mediaType.split(';')[0].trim().toLowerCase();

// a parameter has a schema, or a content with one media type that says how its value is written
const getParameterMedia = (parameter: ParameterObject) => Object.entries(parameter.content ?? {})[0] ?? [];
const getParameterSchema = (parameter: ParameterObject) =>
  (parameter.schema ?? getParameterMedia(parameter)[1]?.schema ?? {}) as VovkJSONSchemaBase;

// the style and explode each field declares, for the client to serialize the request with; null when none does
function pickStyles(fields: [string, { style?: string; explode?: boolean; json?: boolean } | undefined][]) {
  const styles = Object.fromEntries(
    fields.flatMap(([name, { style, explode, json } = {}]) =>
      style === undefined && explode === undefined && !json
        ? []
        : [
            [
              name,
              {
                ...(style !== undefined && { style }),
                ...(explode !== undefined && { explode }),
                ...(json && { json }),
              },
            ],
          ]
    )
  );
  return Object.keys(styles).length ? styles : null;
}

// success body: 200/201, then other 2xx, then the 2XX wildcard
// exact media type first, then +json suffix; `default` is the error shape, skip it
function makeResponseSchemaPicker(operation: OperationObject, openAPIObject: OpenAPIObject) {
  const responses = operation.responses ?? {};
  const codes = Object.keys(responses);
  const successCodes = [
    ...['200', '201'].filter((code) => code in responses),
    ...codes.filter((code) => /^2\d\d$/.test(code) && code !== '200' && code !== '201'),
    ...codes.filter((code) => /^2xx$/i.test(code)),
  ];

  return (exact: string[], suffix?: string): VovkJSONSchemaBase | null => {
    for (const code of successCodes) {
      // a response may be a $ref to components/responses
      const content = inlineRefs<ResponseObject>(responses[code], openAPIObject)?.content;
      if (!content) continue;
      for (const [mediaType, media] of Object.entries(content)) {
        if (exact.includes(mediaTypeEssence(mediaType)) && media?.schema) return media.schema as VovkJSONSchemaBase;
      }
      if (suffix) {
        for (const [mediaType, media] of Object.entries(content)) {
          if (mediaTypeEssence(mediaType).endsWith(suffix) && media?.schema) return media.schema as VovkJSONSchemaBase;
        }
      }
    }
    return null;
  };
}

// one schema per body content type; media type parameters are ignored and a `+json` media type is a JSON body under its
// own name
function pickBodySchemas(content: ContentObject): VovkJSONSchemaBase[] {
  const media = Object.entries(content).flatMap(([mediaType, mediaTypeObject]) =>
    mediaTypeObject?.schema ? [{ essence: mediaTypeEssence(mediaType), schema: mediaTypeObject.schema }] : []
  );
  return BODY_CONTENT_TYPES.flatMap((contentType) => {
    const match =
      media.find(({ essence }) => essence === contentType) ??
      (contentType === 'application/json' ? media.find(({ essence }) => essence.endsWith('+json')) : undefined);
    return match ? [{ ...(match.schema as VovkJSONSchemaBase), 'x-contentType': [match.essence as ContentType] }] : [];
  });
}

function getTsTypeString(contentType: ContentType[], schema: VovkJSONSchemaBase): string {
  const tsTypes = new Set(
    contentType.flatMap((ct) => {
      if (isJSONMediaType(ct)) return [schemaToTsType(schema)];
      switch (ct) {
        case 'multipart/form-data':
          return ['FormData', schemaToTsType(schema)];
        case 'application/x-www-form-urlencoded':
          return ['FormData', 'URLSearchParams', schemaToTsType(schema)];
        case 'text/plain':
          return ['string'];
        default:
          return ['Blob', 'ArrayBuffer', 'Uint8Array'];
      }
    })
  );
  return [...tsTypes].join(' | ') || schemaToTsType(schema);
}

// a form, text or binary body also takes the JS types the client sends; a JSON body is typed from its schema only
function withBodyTsType(body: VovkJSONSchemaBase, contentTypes: ContentType[]): VovkJSONSchemaBase {
  if (contentTypes.every(isJSONMediaType)) return body;
  return { ...body, 'x-tsType': getTsTypeString(contentTypes, body) };
}

type Defs = VovkJSONSchemaBase['$defs'];

// a property marked readOnly itself or through a component in $defs
const isReadOnly = (property: VovkJSONSchemaBase | undefined, defs: Defs) =>
  [property, property?.$ref ? resolveLocalRef(property, { $defs: defs }) : undefined].some(
    (schema) => (schema as { readOnly?: unknown } | undefined)?.readOnly === true
  );

// OpenAPI: a readOnly property listed in required is required in a response only, the server assigns it
function withoutReadOnlyRequired(schema: unknown, defs: Defs): unknown {
  const result = mapSubschemas(schema, (subschema) => withoutReadOnlyRequired(subschema, defs)) as VovkJSONSchemaBase;
  const { required, properties } = result ?? {};
  if (Array.isArray(required) && properties) {
    result.required = required.filter((name) => !isReadOnly(properties[name], defs));
  }
  return result;
}

const toRequestBody = (body: VovkJSONSchemaBase) => withoutReadOnlyRequired(body, body.$defs) as VovkJSONSchemaBase;

// a server URL may hold `{name}` variables, each declares a default; a name holds no brace, which keeps the match
// linear on a long run of unclosed ones
function resolveServerURL(server: ServerObject | undefined): string | undefined {
  return server?.url?.replace(/\{([^{}]+)\}/g, (variable, name: string) => {
    const value = server.variables?.[name]?.default;
    return value === undefined ? variable : String(value);
  });
}

// a spec is third party input, its x-tsType would land in the generated client as raw TS;
// a key of a map such as properties is a name, not the keyword
function stripXTsType<T>(value: T, isNameMap = false): T {
  if (Array.isArray(value)) return value.map((item) => stripXTsType(item)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => isNameMap || key !== 'x-tsType')
      .map(([key, item]) => [key, stripXTsType(item, !isNameMap && SUBSCHEMA_MAP_KEYWORDS.has(key))])
  ) as T;
}

export function openAPIToVovkSchema({
  apiRoot,
  source: { object: openAPIObject },
  getModuleName,
  getMethodName,
  filterOperations,
  pruneComponents,
  errorMessageKey,
  segmentName,
}: VovkOpenAPIMixinNormalized & { segmentName?: string }): VovkSchema {
  segmentName = segmentName ?? '';
  openAPIObject = stripXTsType(openAPIObject);
  if (String((openAPIObject as { swagger?: unknown }).swagger).startsWith('2.')) {
    openAPIObject = normalizeSwagger2(openAPIObject);
  }
  if (String(openAPIObject.openapi).startsWith('3.0')) openAPIObject = normalizeOpenAPI30(openAPIObject);
  const forceApiRoot = apiRoot || resolveServerURL(openAPIObject.servers?.[0]);

  if (!forceApiRoot) {
    throw new Error('API root URL is required in OpenAPI configuration');
  }

  const { paths, ...noPathsOpenAPIObject } = openAPIObject;
  const schema: VovkSchema = {
    $schema: VovkSchemaIdEnum.SCHEMA,
    segments: {
      [segmentName]: {
        $schema: VovkSchemaIdEnum.SEGMENT,
        emitSchema: true,
        segmentName,
        segmentType: 'mixin',
        controllers: {},
        forceApiRoot,
        meta: {
          openAPIObject: noPathsOpenAPIObject,
        },
      },
    },
  };
  const segment = schema.segments[segmentName];
  const componentsSchemas = openAPIObject.components?.schemas ?? {};
  const operations: {
    handler: VovkHandlerSchema;
    slots: Record<'query' | 'params' | 'body' | 'output' | 'iteration', VovkJSONSchemaBase | null>;
    bodyContentTypes: ContentType[];
  }[] = [];

  for (const [path, pathItemOrRef] of Object.entries(paths ?? {})) {
    const pathItem = inlineRefs<PathItemObject>(pathItemOrRef, openAPIObject) ?? {};
    const pathParameters = inlineRefs<ParameterObject[]>(pathItem.parameters ?? [], openAPIObject) ?? [];

    for (const [methodKey, operation] of Object.entries(pathItem) as [string, OperationObject][]) {
      if (!OPERATION_METHODS.has(methodKey.toLowerCase()) || !operation || typeof operation !== 'object') continue;
      const method = methodKey.toUpperCase() as HttpMethod;
      const nameInput = { method, path, openAPIObject, operationObject: operation };

      if (filterOperations && !filterOperations(nameInput)) continue;

      const rpcModuleName = getModuleName(nameInput);
      const methodName = getMethodName(nameInput);
      // a mixin has no controller class and no prefix, but every client reads both fields
      segment.controllers[rpcModuleName] ??= {
        rpcModuleName,
        originalControllerName: rpcModuleName,
        prefix: '',
        handlers: {},
      };
      const { handlers } = segment.controllers[rpcModuleName];
      // two operations with one name would overwrite each other, the later one gets a numbered name
      let handlerName = methodName;
      for (let i = 2; Object.hasOwn(handlers, handlerName); i++) handlerName = `${methodName}_${i}`;
      if (handlerName !== methodName) {
        const taken = handlers[methodName];
        console.warn(
          `[[v]] ${rpcModuleName}.${methodName} already calls ${taken.httpMethod} ${taken.path}, so ${method} ${path} is named ${handlerName}`
        );
      }

      const operationParameters = inlineRefs<ParameterObject[]>(operation.parameters ?? [], openAPIObject) ?? [];
      const isRedefined = (p: ParameterObject) => operationParameters.some((o) => o.name === p.name && o.in === p.in);
      // a path-level parameter applies to every operation of the path unless the operation redefines it
      const parameters = [...pathParameters.filter((p) => !isRedefined(p)), ...operationParameters];
      const queryProperties = parameters.filter((p) => p.in === 'query');
      const pathProperties = parameters.filter((p) => p.in === 'path');
      const query: VovkJSONSchemaBase | null = queryProperties.length
        ? {
            type: 'object',
            properties: Object.fromEntries(queryProperties.map((p) => [p.name, getParameterSchema(p)])),
            required: queryProperties.filter((p) => p.required).map((p) => p.name),
          }
        : null;
      const params: VovkJSONSchemaBase | null = pathProperties.length
        ? {
            type: 'object',
            properties: Object.fromEntries(pathProperties.map((p) => [p.name, getParameterSchema(p)])),
            required: pathProperties.filter((p) => p.required).map((p) => p.name),
          }
        : null;

      const requestBodyContent = inlineRefs<RequestBodyObject>(operation.requestBody, openAPIObject)?.content ?? {};
      const bodySchemas = pickBodySchemas(requestBodyContent);
      const bodyContentTypes = bodySchemas.flatMap((s) => s['x-contentType'] ?? []);
      // the clients pick the encoding from the body's own x-contentType, as for a procedure that takes several
      const body: VovkJSONSchemaBase | null =
        bodySchemas.length > 1 ? { anyOf: bodySchemas, 'x-contentType': bodyContentTypes } : (bodySchemas[0] ?? null);
      const queryStyles = pickStyles(
        queryProperties.map((p) => [
          p.name,
          {
            style: p.style,
            explode: p.explode,
            json: isJSONMediaType(mediaTypeEssence(getParameterMedia(p)[0] ?? '')),
          },
        ])
      );
      // OpenAPI applies a style to an urlencoded body only
      const formEncoding = Object.entries(requestBodyContent).find(
        ([mediaType]) => mediaTypeEssence(mediaType) === 'application/x-www-form-urlencoded'
      )?.[1]?.encoding;
      const formStyles = pickStyles(Object.entries(formEncoding ?? {}));
      const pickResponseSchema = makeResponseSchemaPicker(operation, openAPIObject);
      // */* is what springdoc writes for a controller that names no media type
      const output = pickResponseSchema(['application/json'], '+json') ?? pickResponseSchema(['*/*']);
      const iteration = pickResponseSchema(JSON_LINES_MEDIA_TYPES);

      if (errorMessageKey) {
        operation['x-errorMessageKey'] = errorMessageKey;
      }

      const handler: VovkHandlerSchema = {
        httpMethod: method,
        path,
        operationObject: operation,
        misc: {
          isOpenAPIMixin: true,
          originalPath: path,
          ...(queryStyles && { queryStyles }),
          ...(formStyles && { formStyles }),
        },
      };
      handlers[handlerName] = handler;
      operations.push({ handler, slots: { query, params, body, output, iteration }, bodyContentTypes });
    }
  }

  // Mixins types are named from the components the segment keeps, as vovk-cli declares them;
  // the closure of every operation and slot keeps each $ref resolvable
  const keptSchemas =
    pruneComponents && noPathsOpenAPIObject.components?.schemas
      ? pruneComponentsSchemas(
          operations.map(({ handler, slots }) => [handler.operationObject, slots]),
          noPathsOpenAPIObject.components
        )
      : componentsSchemas;

  for (const { handler, slots, bodyContentTypes } of operations) {
    const { query, params, body, output, iteration } = slots;
    handler.validation = {
      ...(query && {
        query: applyComponentsSchemas(query, keptSchemas, segmentName),
      }),
      ...(params && {
        params: applyComponentsSchemas(params, keptSchemas, segmentName),
      }),
      ...(body && {
        // after applyComponentsSchemas, so component refs carry their Mixins type
        body: withBodyTsType(toRequestBody(applyComponentsSchemas(body, keptSchemas, segmentName)), bodyContentTypes),
      }),
      ...(output && {
        // a response isn't validated and is typed by x-tsType, so it needs no $defs
        output: applyComponentsSchemas(output, keptSchemas, segmentName, false),
      }),
      ...(iteration && {
        iteration: applyComponentsSchemas(iteration, keptSchemas, segmentName, false),
      }),
    };
  }

  if (keptSchemas !== componentsSchemas) {
    // fresh objects only: the caller's spec shares references, so its components.schemas must stay untouched
    segment.meta = {
      openAPIObject: {
        ...noPathsOpenAPIObject,
        components: {
          ...noPathsOpenAPIObject.components,
          schemas: keptSchemas,
        },
      },
    };
  }

  return schema;
}
