import type { OpenAPIObject } from 'openapi3-ts/oas31';
import { mapValues } from './map-subschemas.js';

type Node = Record<string, unknown>;

const OPERATION_KEYS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query']);

const isObject = (value: unknown): value is Node => !!value && typeof value === 'object' && !Array.isArray(value);

// a copy of a document with fn applied to each schema the importer reads
export function mapDocumentSchemas(document: OpenAPIObject, fn: (schema: unknown) => unknown): OpenAPIObject {
  // a parameter and a media type hold a schema; a parameter, a request body and a response hold media types
  const withSchemas = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    return {
      ...value,
      ...('schema' in value && { schema: fn(value.schema) }),
      ...(isObject(value.content) && { content: mapValues(value.content, withSchemas) }),
    };
  };

  const toOperation = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    return {
      ...value,
      ...(Array.isArray(value.parameters) && { parameters: value.parameters.map(withSchemas) }),
      ...('requestBody' in value && { requestBody: withSchemas(value.requestBody) }),
      ...(isObject(value.responses) && { responses: mapValues(value.responses, withSchemas) }),
    };
  };

  const toPathItem = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (key === 'parameters' && Array.isArray(item)) return [key, item.map(withSchemas)];
        return [key, OPERATION_KEYS.has(key) ? toOperation(item) : item];
      })
    );
  };

  const { paths, components } = document;
  return {
    ...document,
    ...(paths && { paths: mapValues(paths, toPathItem) }),
    ...(components && {
      components: {
        ...components,
        ...(components.schemas && { schemas: mapValues(components.schemas, fn) }),
        ...(components.parameters && { parameters: mapValues(components.parameters, withSchemas) }),
        ...(components.requestBodies && { requestBodies: mapValues(components.requestBodies, withSchemas) }),
        ...(components.responses && { responses: mapValues(components.responses, withSchemas) }),
      },
    }),
  } as OpenAPIObject;
}
