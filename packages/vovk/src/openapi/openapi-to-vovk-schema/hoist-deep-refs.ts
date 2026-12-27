import type { OpenAPIObject } from 'openapi3-ts/oas31';
import {
  decodeJSONPointerToken,
  encodeJSONPointerToken,
  isJSONObject,
  resolveLocalRef,
} from '../../utils/map-json-schema-refs.js';

const PREFIX = '#/components/schemas/';

// a ref into a component, as a bundler writes #/components/schemas/Order/properties/user: the schema it points to
// becomes a component of its own, so it is typed and stays in the schema once however many refs lead to it
export function hoistDeepRefs(document: OpenAPIObject): OpenAPIObject {
  const schemas = document.components?.schemas;
  if (!schemas) return document;
  const names = new Map<string, string | null>();
  const hoisted: Record<string, unknown> = {};

  const getName = (ref: string): string | null => {
    let name = names.get(ref);
    if (name !== undefined) return name;
    const target = resolveLocalRef({ $ref: ref }, document);
    if (!isJSONObject(target)) {
      names.set(ref, null);
      return null;
    }
    const base = ref
      .slice(PREFIX.length)
      .split('/')
      .map((token) => decodeJSONPointerToken(token) ?? token)
      .filter((token, i) => i === 0 || token !== 'properties')
      .join('_');
    name = base;
    for (let i = 2; Object.hasOwn(schemas, name) || Object.hasOwn(hoisted, name); i++) name = `${base}_${i}`;
    names.set(ref, name);
    // taken before its own refs are read, one of them may lead back here
    hoisted[name] = null;
    hoisted[name] = visit(target);
    return name;
  };

  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isJSONObject(value)) return value;
    const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    const { $ref } = value;
    if (typeof $ref === 'string' && $ref.startsWith(PREFIX) && $ref.slice(PREFIX.length).includes('/')) {
      const name = getName($ref);
      if (name) result.$ref = `${PREFIX}${encodeJSONPointerToken(name)}`;
    }
    return result;
  };

  const result = visit(document) as OpenAPIObject;
  if (!Object.keys(hoisted).length) return document;
  return {
    ...result,
    components: { ...result.components, schemas: { ...result.components?.schemas, ...hoisted } as typeof schemas },
  };
}
