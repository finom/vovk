import type { VovkJSONSchemaBase } from '../../types/json-schema.js';
import { mapSubschemas } from './map-subschemas.js';

const BINARY_MEDIA_TYPE = /^(?:application\/octet-stream|(?:image|audio|video)\/.+)$/i;

// OpenAPI 3.1 writes a file as a string with a contentMediaType, as FastAPI does, OpenAPI 3.0 as format: binary, which
// is what the clients look for
export function markBinaryStrings(schema: unknown): unknown {
  const result = mapSubschemas(schema, markBinaryStrings) as VovkJSONSchemaBase | undefined;
  if (typeof result !== 'object' || result === null) return result;
  const { type, format, contentMediaType, contentEncoding } = result as VovkJSONSchemaBase & {
    contentMediaType?: unknown;
  };
  const isString = type === 'string' || (Array.isArray(type) && type.includes('string'));
  const isBinary = isString && !format && !contentEncoding && BINARY_MEDIA_TYPE.test(String(contentMediaType));
  return isBinary ? { ...result, format: 'binary' } : result;
}
