import type { VovkJSONSchemaBase } from '../types/json-schema.js';
import type { StandardSchemaV1 } from '../types/standard-schema.js';
import type { CombinedProps, CombinedSpec } from '../types/validation.js';
import { toEnvelopeJSONSchema } from './envelope-json-schema.js';

const SLOT_KEYS = ['body', 'query', 'params'] as const;
type SlotKey = (typeof SLOT_KEYS)[number];

type JSONSchemasObject = {
  body?: VovkJSONSchemaBase;
  query?: VovkJSONSchemaBase;
  params?: VovkJSONSchemaBase;
};

function makeSpec(getJSONSchema: () => VovkJSONSchemaBase, validate: CombinedProps['validate']): CombinedSpec {
  return {
    '~standard': {
      version: 1,
      vendor: 'vovk',
      validate,
      jsonSchema: {
        input: () => getJSONSchema() as Record<string, unknown>,
        output: () => getJSONSchema() as Record<string, unknown>,
      },
    },
  };
}

// CombinedSpec from a plain JSON Schema, made when it is first read: jsonSchema.input/output return it as is, validate
// always passes since the real validation happens during tool execution, not here
export function jsonSchemaToJSONSchemaOnlySpec(getJSONSchema: () => VovkJSONSchemaBase): CombinedSpec {
  let jsonSchema: VovkJSONSchemaBase | undefined;
  return makeSpec(
    () => (jsonSchema ??= getJSONSchema()),
    (value) => ({ value })
  );
}

// the same for body, query and params in one envelope; validate checks only the envelope's shape, required slots
// and unknown keys, and lets the slot contents pass
export function jsonSchemasObjectToSingleJSONSchemaOnlySpec({
  schemas,
}: {
  schemas: JSONSchemasObject;
}): CombinedSpec | undefined {
  const definedEntries = SLOT_KEYS.flatMap((key): [SlotKey, VovkJSONSchemaBase][] => {
    const schema = schemas[key];
    return schema ? [[key, schema]] : [];
  });

  if (definedEntries.length === 0) {
    return undefined;
  }

  const definedSlots = definedEntries.map(([key]) => key);
  const definedSlotSet = new Set<string>(definedSlots);

  const validate = (input: unknown): StandardSchemaV1.Result<unknown> => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { issues: [{ message: 'Expected object', path: [] }] };
    }

    const issues: StandardSchemaV1.Issue[] = [];
    const inputRecord = input as Record<string, unknown>;

    for (const slot of definedSlots) {
      if (!(slot in inputRecord)) {
        issues.push({ message: 'Required', path: [{ key: slot }] });
      }
    }

    for (const key of Object.keys(inputRecord)) {
      if (!definedSlotSet.has(key)) {
        issues.push({ message: 'Unexpected key', path: [{ key }] });
      }
    }

    return issues.length > 0 ? { issues } : { value: input };
  };

  const envelope = toEnvelopeJSONSchema(definedEntries) as VovkJSONSchemaBase;
  return makeSpec(() => envelope, validate);
}
