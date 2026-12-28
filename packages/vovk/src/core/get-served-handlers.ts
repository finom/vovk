import type { VovkController, VovkControllerInternal } from '../types/core.js';
import { type DecoratorLayer, getLayers, withLayersInit } from './create-decorator.js';

// what a controller class holds itself, not what it reads from the class it extends
export const getOwn = <TKey extends keyof VovkControllerInternal>(controller: VovkController, key: TKey) =>
  Object.hasOwn(controller, key) ? controller[key] : undefined;

// a controller serves its own routes, cloned ones included, and those of the class it extends while that class is in
// the segment too; the farthest class comes first, so a nearer one overrides it
export function getServingClasses(controller: VovkController, controllers: ReadonlySet<VovkController>) {
  const classes = [controller];
  for (
    let parent = Object.getPrototypeOf(controller);
    controllers.has(parent);
    parent = Object.getPrototypeOf(parent)
  ) {
    classes.unshift(parent);
  }
  return classes;
}

// the handlers of a controller that its segment serves, which its schema lists; a handler of a parent class is
// described by the decorators above the classes that inherit it, and each handler by those of the segment; a member
// with no HTTP decorator, as a procedure that is only a tool, is no handler
export function getServedHandlers(
  controller: VovkController,
  controllers: ReadonlySet<VovkController>,
  segmentLayers?: DecoratorLayer[]
) {
  const classes = getServingClasses(controller, controllers);
  const handlers: VovkControllerInternal['_handlers'] = {};
  const handlersMetadata: NonNullable<VovkControllerInternal['_handlersMetadata']> = {};
  for (const servingClass of classes) {
    const own = getOwn(servingClass, '_handlers');
    if (!own) continue;
    const ownMetadata = getOwn(servingClass, '_handlersMetadata');
    for (const [propertyKey, handlerSchema] of Object.entries(own)) {
      if (!handlerSchema.httpMethod) continue;
      const layers = getLayers(controller, servingClass, propertyKey, segmentLayers, false);
      handlers[propertyKey] = layers?.length
        ? withLayersInit(controller, layers, handlerSchema, propertyKey)
        : handlerSchema;
      handlersMetadata[propertyKey] = ownMetadata?.[propertyKey] ?? {};
    }
  }
  return { handlers, handlersMetadata };
}
