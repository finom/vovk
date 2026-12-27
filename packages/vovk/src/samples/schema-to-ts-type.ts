import type { VovkJSONSchemaBase } from 'vovk';

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);

const isObjectType = (schema: VovkJSONSchemaBase, type: unknown) =>
  type === 'object' || !!schema.properties || schema.additionalProperties !== undefined;

const isArrayType = (schema: VovkJSONSchemaBase, type: unknown) =>
  type === 'array' || !!schema.items || !!schema.prefixItems;

// a type list builds each type once: building the object or array type of the schema once per type that leads to it
// would double the work at every level of nesting
const typeListKey = (schema: VovkJSONSchemaBase, type: unknown): string => {
  if (PRIMITIVE_TYPES.has(type as string)) return type as string;
  if (isObjectType(schema, type)) return 'object';
  if (isArrayType(schema, type)) return 'array';
  return String(type);
};

// "a" | "b"[] would be "a" or a list of "b"
const toArrayType = (items: VovkJSONSchemaBase | boolean) => {
  const type = schemaToTsType(items);
  const isUnion = typeof items === 'object' && ((items.enum?.length ?? 0) > 1 || items['x-tsType']?.includes(' | '));
  return isUnion ? `(${type})[]` : `${type}[]`;
};

export function schemaToTsType(jsonSchema: VovkJSONSchemaBase | boolean): string {
  if (jsonSchema === true) return 'unknown';
  if (jsonSchema === false) return 'never';
  if (jsonSchema === null || jsonSchema === undefined) return 'unknown';
  if (typeof jsonSchema !== 'object') return 'unknown';

  // a mixin component ref carries its Mixins type
  if (typeof jsonSchema['x-tsType'] === 'string') return jsonSchema['x-tsType'];

  if ('const' in jsonSchema) {
    return JSON.stringify(jsonSchema.const);
  }

  if (jsonSchema.enum) {
    return jsonSchema.enum.map((v: VovkJSONSchemaBase) => JSON.stringify(v)).join(' | ') || 'never';
  }

  const { allOf, anyOf, oneOf, ...rest } = jsonSchema;
  // the fields next to allOf, anyOf or oneOf belong to every branch
  if ((allOf || anyOf || oneOf) && rest.properties) {
    return `(${[...[{ allOf }, { anyOf }, { oneOf }].filter((part) => Object.values(part)[0]), rest]
      .map((part) => schemaToTsType(part as VovkJSONSchemaBase))
      .join(' & ')})`;
  }

  if (jsonSchema.allOf) {
    const parts = jsonSchema.allOf.map((s: VovkJSONSchemaBase) => schemaToTsType(s));
    return parts.length ? `(${parts.join(' & ')})` : 'unknown';
  }

  if (jsonSchema.anyOf) {
    const parts = jsonSchema.anyOf.map((s: VovkJSONSchemaBase) => schemaToTsType(s));
    return parts.length ? `(${parts.join(' | ')})` : 'never';
  }

  if (jsonSchema.oneOf) {
    const parts = jsonSchema.oneOf.map((s: VovkJSONSchemaBase) => schemaToTsType(s));
    return parts.length ? `(${parts.join(' | ')})` : 'never';
  }

  if (jsonSchema.not) {
    return 'unknown';
  }

  if (Array.isArray(jsonSchema.type)) {
    const types = new Map<string, string>();
    for (const t of jsonSchema.type) {
      const key = typeListKey(jsonSchema, t);
      if (!types.has(key)) types.set(key, schemaToTsType({ ...jsonSchema, type: t }));
    }
    return types.size ? `(${[...types.values()].join(' | ')})` : 'unknown';
  }

  const type = jsonSchema.type;

  // a binary string is a file, which the client sends as a Blob
  if (type === 'string') return jsonSchema.format === 'binary' ? 'Blob' : 'string';
  if (type === 'number' || type === 'integer') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'null') return 'null';

  if (isObjectType(jsonSchema, type)) {
    const props = jsonSchema.properties || {};
    const required: string[] = jsonSchema.required || [];
    const propEntries = Object.entries(props);

    const propStrings = propEntries.map(([key, value]) => {
      const isRequired = required.includes(key);
      const safeName = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
      return `${safeName}${isRequired ? '' : '?'}: ${schemaToTsType(value)}`;
    });

    let additionalType: string | null = null;
    if (jsonSchema.additionalProperties === true) {
      additionalType = 'unknown';
    } else if (jsonSchema.additionalProperties && typeof jsonSchema.additionalProperties === 'object') {
      additionalType = schemaToTsType(jsonSchema.additionalProperties);
    }

    if (propStrings.length === 0 && additionalType) {
      return `{ [key: string]: ${additionalType} }`;
    }

    if (propStrings.length === 0 && !additionalType) {
      return jsonSchema.additionalProperties === false ? '{}' : '{ [key: string]: unknown }';
    }

    let result = `{ ${propStrings.join('; ')} }`;
    if (additionalType) {
      result = `(${result} & { [key: string]: ${additionalType} })`;
    }
    return result;
  }

  if (isArrayType(jsonSchema, type)) {
    if (jsonSchema.prefixItems) {
      const tupleTypes = jsonSchema.prefixItems.map((s: VovkJSONSchemaBase) => schemaToTsType(s));
      if (jsonSchema.items === false) {
        return `[${tupleTypes.join(', ')}]`;
      }
      const restType = jsonSchema.items ? toArrayType(jsonSchema.items) : 'unknown[]';
      return `[${tupleTypes.join(', ')}, ...${restType}]`;
    }

    if (jsonSchema.items) {
      if (Array.isArray(jsonSchema.items)) {
        // Legacy tuple syntax
        const tupleTypes = jsonSchema.items.map((s: VovkJSONSchemaBase) => schemaToTsType(s));
        if (jsonSchema.additionalItems === false) {
          return `[${tupleTypes.join(', ')}]`;
        }
        const restType = jsonSchema.additionalItems ? toArrayType(jsonSchema.additionalItems) : 'unknown[]';
        return `[${tupleTypes.join(', ')}, ...${restType}]`;
      }
      return toArrayType(jsonSchema.items);
    }

    return 'unknown[]';
  }

  return 'unknown';
}
