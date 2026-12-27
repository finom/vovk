import type { OpenAPIObject } from 'openapi3-ts/oas31';
import { mapDocumentSchemas } from './map-document-schemas.js';
import { mapSubschemas } from './map-subschemas.js';

type Node = Record<string, unknown>;

const isObject = (value: unknown): value is Node => !!value && typeof value === 'object' && !Array.isArray(value);

// OpenAPI 3.0 marks an exclusive bound with a flag next to minimum or maximum and allows null with `nullable`;
// JSON Schema 2020-12, which the Python and Rust clients validate with, has neither
function toJSONSchema2020(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  const result = mapSubschemas(schema, toJSONSchema2020) as Node;
  for (const [exclusive, bound] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ] as const) {
    if (typeof result[exclusive] !== 'boolean') continue;
    if (result[exclusive] && typeof result[bound] === 'number') {
      result[exclusive] = result[bound];
      delete result[bound];
    } else {
      delete result[exclusive];
    }
  }
  const { nullable, ...rest } = result;
  if (typeof nullable !== 'boolean') return result;
  if (!nullable) return rest;
  if (Array.isArray(rest.enum) && !rest.enum.includes(null)) rest.enum = [...rest.enum, null];
  if (typeof rest.type === 'string') return { ...rest, type: [rest.type, 'null'] };
  if (Array.isArray(rest.type)) return rest.type.includes('null') ? rest : { ...rest, type: [...rest.type, 'null'] };
  // with no type, as next to a $ref or an allOf, null is one more option
  return rest.enum ? rest : { anyOf: [rest, { type: 'null' }] };
}

// the schemas of an OpenAPI 3.0 document the importer reads, written as JSON Schema 2020-12
export const normalizeOpenAPI30 = (document: OpenAPIObject) => mapDocumentSchemas(document, toJSONSchema2020);
