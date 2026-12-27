import type { ComponentsObject } from 'openapi3-ts/oas31';
import type { VovkJSONSchemaBase } from '../../types/json-schema.js';
import { decodeJSONPointerToken, resolveLocalRef } from '../../utils/map-json-schema-refs.js';
import { toTypeName, toTypeNames } from '../../utils/to-identifier.js';

function cloneJSON(obj: unknown): unknown {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(cloneJSON);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value instanceof Date || value instanceof RegExp || typeof value === 'function') continue;
    result[key] = cloneJSON(value);
  }
  return result;
}

// the names vovk-cli declares in mixins.d.ts, computed once per components object
const componentTypeNames = new WeakMap<object, Map<string, string>>();
function getComponentTypeNames(components: NonNullable<ComponentsObject['schemas']>) {
  let typeNames = componentTypeNames.get(components);
  if (!typeNames) {
    typeNames = toTypeNames(Object.keys(components));
    componentTypeNames.set(components, typeNames);
  }
  return typeNames;
}

export function applyComponentsSchemas(
  schema: VovkJSONSchemaBase,
  components: ComponentsObject['schemas'],
  mixinName: string,
  // true: a self-contained slot with the ref closure in $defs, for AJV and Rust; false: the refs to components stay,
  // which avoids a $defs copy per handler that overflows a big spec
  emitDefs = true
): VovkJSONSchemaBase {
  const key = 'components/schemas';
  if (!components || !Object.keys(components).length) return schema;
  const mixinTypeName = toTypeName(mixinName);
  const typeNames = getComponentTypeNames(components);

  const result = cloneJSON(schema) as VovkJSONSchemaBase;

  if (emitDefs) {
    result.$defs = result.$defs || {};
  }

  const addedComponents = new Set<string>();
  // the refs into a component that are being replaced by what they point to
  const openRefs = new Set<string>();

  function processSchema(obj: VovkJSONSchemaBase): VovkJSONSchemaBase | VovkJSONSchemaBase[] {
    if (!obj || typeof obj !== 'object') return obj;

    if (Array.isArray(obj)) {
      return obj.map((item) => processSchema(item)) as VovkJSONSchemaBase[];
    }

    const newObj = { ...obj };
    const $ref = newObj.$ref;

    if ($ref && typeof $ref === 'string' && $ref.startsWith(`#/${key}/`)) {
      const [token, ...rest] = $ref.slice(`#/${key}/`.length).split('/');
      // a generic type such as Page«User» or PagedResult[User] is percent-encoded in a ref
      const componentName = Object.hasOwn(components ?? {}, token) ? token : (decodeJSONPointerToken(token) ?? token);
      const typeName = typeNames.get(componentName);
      if (rest.length) {
        // into a component, as #/components/schemas/Pet/properties/tag: the schema it points to takes its place
        delete newObj.$ref;
        const target = resolveLocalRef({ $ref }, { components: { schemas: components } });
        if (target && typeof target === 'object' && !openRefs.has($ref)) {
          openRefs.add($ref);
          const inlined = processSchema({ ...(cloneJSON(target) as VovkJSONSchemaBase), ...newObj });
          openRefs.delete($ref);
          return inlined;
        }
      } else if (typeName && components?.[componentName]) {
        // x-tsType types the ref without local $defs
        newObj['x-tsType'] ??= `Mixins.${mixinTypeName}.${typeName}`;

        if (emitDefs) {
          newObj.$ref = `#/$defs/${token}`;
          if (!addedComponents.has(componentName)) {
            addedComponents.add(componentName);
            if (result.$defs) {
              result.$defs[componentName] = processSchema(
                cloneJSON(components[componentName]) as VovkJSONSchemaBase
              ) as VovkJSONSchemaBase;
            }
          }
        }
        // otherwise the ref stays on components, kept once in the segment's meta
      } else {
        delete newObj.$ref; // $ref to a component not in components (e.g. Telegram API)
      }
    }

    for (const key in newObj) {
      if (Object.hasOwn(newObj, key)) {
        newObj[key as keyof VovkJSONSchemaBase] = processSchema(
          newObj[key as keyof VovkJSONSchemaBase]
        ) as VovkJSONSchemaBase;
      }
    }

    return newObj;
  }

  // arrays only come from recursion, the top level is always an object
  return processSchema(result) as VovkJSONSchemaBase;
}

// re-attaches a response slot's `$defs` closure at render time (Rust needs self-contained schemas);
// pulls components from the segment's shared meta, no-op for non-mixin
export function reattachMixinDefs(
  slot: VovkJSONSchemaBase | undefined,
  segment: {
    segmentType?: string;
    segmentName: string;
    meta?: { openAPIObject?: { components?: ComponentsObject } };
  }
): VovkJSONSchemaBase | undefined {
  if (!slot || segment?.segmentType !== 'mixin') return slot;
  const components = segment.meta?.openAPIObject?.components?.schemas;
  if (!components) return slot;
  return applyComponentsSchemas(slot, components, segment.segmentName, true);
}
