import type { VovkJSONSchemaBase } from '../types/json-schema.js';

/** The number a code sample shows: the lowest one the schema takes, or the highest one when it has no lower bound. */
export function getSampleNumber(schema: VovkJSONSchemaBase): number {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema;
  // Zod gives every integer the safe integer range, which is no bound of the author's
  const isBound = (value: unknown): value is number =>
    typeof value === 'number' && Math.abs(value) !== Number.MAX_SAFE_INTEGER;
  const step = (schema as { multipleOf?: number }).multipleOf ?? 1;
  const upper = isBound(exclusiveMaximum) ? exclusiveMaximum : isBound(maximum) ? maximum : Infinity;

  if (isBound(exclusiveMinimum) && !(isBound(minimum) && minimum > exclusiveMinimum)) {
    const next = exclusiveMinimum + step;
    return next < upper || next === maximum ? next : (exclusiveMinimum + upper) / 2;
  }
  if (isBound(minimum)) return minimum;
  if (isBound(exclusiveMaximum)) return exclusiveMaximum - step;
  if (isBound(maximum)) return maximum;
  return 0;
}
