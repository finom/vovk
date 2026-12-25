import { reqMeta } from '../req/req-meta.js';
import type { VovkController, VovkHandlerSchema } from '../types/core.js';
import type { VovkRequest } from '../types/request.js';
import type { KnownAny } from '../types/utils.js';
import { applyDecoratorAdapter } from './apply-decorator-adapter.js';
import { getOwn } from './get-served-handlers.js';

type Next = () => Promise<unknown>;

// the outermost wrapper of each decorated member: legacy decorators put the own descriptor of a static method back on
// the class once they all ran, so the class itself may hold the method without its decorators
const decoratedMembers = new WeakMap<VovkController, Map<string, (...args: KnownAny[]) => unknown>>();

export const getDecoratedMember = (controller: VovkController, propertyKey: string) =>
  decoratedMembers.get(controller)?.get(propertyKey);

type InitHandler<TArgs extends unknown[]> = (
  this: VovkController,
  ...args: TArgs
) =>
  | Omit<VovkHandlerSchema, 'path' | 'httpMethod'>
  | ((
      handlerSchema: VovkHandlerSchema | null,
      options: { handlerName: string }
    ) => Omit<Partial<VovkHandlerSchema>, 'path' | 'httpMethod'>)
  | null
  | undefined;

type ServerMeta = Record<string, unknown>;

type ServerMetaHandler<TArgs extends unknown[]> = (
  this: VovkController,
  ...args: TArgs
) => ServerMeta | null | undefined;

type DecoratorCreator<TArgs extends unknown[]> = {
  (...args: TArgs): (target: KnownAny, propertyKeyOrContext?: unknown) => KnownAny;
  /**
   * Above a member or a class: leaves it out of this decorator when the decorator is set on its class or its segment.
   */
  skip: () => (target: KnownAny, propertyKeyOrContext?: unknown) => KnownAny;
};

// a decorator put above a class or given to initSegment: it wraps a route when the route is called
export type DecoratorLayer = {
  // what createDecorator returned, skip() marks are kept by it
  creator: object;
  handler: null | ((this: VovkController, req: KnownAny, next: Next, ...args: KnownAny[]) => unknown);
  initHandler?: InitHandler<KnownAny[]>;
  serverMetaHandler?: ServerMetaHandler<KnownAny[]>;
  args: unknown[];
};

const layerOfDecorator = new WeakMap<object, DecoratorLayer>();
// the outermost first
const classLayers = new WeakMap<VovkController, DecoratorLayer[]>();
const WHOLE_CLASS = Symbol('whole class');
const skipped = new WeakMap<object, WeakMap<VovkController, Set<string | typeof WHOLE_CLASS>>>();

/** The layer of a decorator made with createDecorator, as authGuard() */
export const getDecoratorLayer = (decorator: unknown) =>
  typeof decorator === 'function' ? layerOfDecorator.get(decorator) : undefined;

/** The layers of the decorators option of initSegment */
export function toSegmentLayers(decorators: unknown[] | undefined) {
  if (!decorators?.length) return undefined;
  return decorators.map((decorator) => {
    const layer = getDecoratorLayer(decorator);
    if (!layer) {
      throw new Error(
        'The decorators option of initSegment takes decorators made with createDecorator, called: [authGuard()]'
      );
    }
    return layer;
  });
}

// from the class that serves a route to the class that declares it
function getClassChain(servingController: VovkController, declaringController: VovkController) {
  const chain: VovkController[] = [];
  for (
    let current: VovkController | null = servingController;
    typeof current === 'function' && current !== Function.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    chain.push(current);
    if (current === declaringController) break;
  }
  return chain;
}

const isSkipped = (layer: DecoratorLayer, chain: VovkController[], propertyKey: string) => {
  const marks = skipped.get(layer.creator);
  return (
    !!marks &&
    chain.some((controller) => {
      const mark = marks.get(controller);
      return !!mark && (mark.has(WHOLE_CLASS) || mark.has(propertyKey));
    })
  );
};

/**
 * The layers around a member: the given ones, as those of a segment, then the ones above the class that serves the
 * member and above each class down to the one that declares it. A skip() mark on the member or on one of these classes
 * leaves a layer out.
 */
export function getLayers(
  servingController: VovkController,
  declaringController: VovkController,
  propertyKey: string,
  outerLayers?: DecoratorLayer[],
  // false for the schema: the declaring class described its members when it was decorated
  withDeclaringClass = true
) {
  const chain = getClassChain(servingController, declaringController);
  let layers: DecoratorLayer[] | undefined;
  for (const controller of chain) {
    if (!withDeclaringClass && controller === declaringController) break;
    const own = classLayers.get(controller);
    if (own) layers = layers ? [...layers, ...own] : own;
  }
  if (outerLayers?.length) layers = layers ? [...outerLayers, ...layers] : outerLayers;
  if (!layers) return undefined;
  return layers.some(({ creator }) => skipped.has(creator))
    ? layers.filter((layer) => !isSkipped(layer, chain, propertyKey))
    : layers;
}

/** Calls the member through its layers, the first one outermost */
export function runLayers(
  layers: DecoratorLayer[] | undefined,
  controller: VovkController,
  req: unknown,
  member: () => unknown
) {
  if (!layers?.length) return member();
  const run = (index: number): unknown => {
    for (let i = index; i < layers.length; i++) {
      const { handler, args } = layers[i];
      // a layer without a handler only describes the schema
      if (handler) return handler.call(controller, req, async () => run(i + 1), ...args);
    }
    return member();
  };
  return run(0);
}

// what the init handler of a decorator adds to the schema of a member
function withInit(
  controller: VovkController,
  { initHandler, args }: Pick<DecoratorLayer, 'initHandler' | 'args'>,
  handlerSchema: VovkHandlerSchema | null,
  handlerName: string
) {
  const initResultReturn = initHandler?.call(controller, ...args);
  const initResult =
    typeof initResultReturn === 'function' ? initResultReturn(handlerSchema, { handlerName }) : initResultReturn;

  return {
    ...handlerSchema,
    // avoid override of path and httpMethod
    ...(initResult?.validation ? { validation: initResult.validation } : {}),
    ...(initResult?.operationObject ? { operationObject: initResult.operationObject } : {}),
    ...(initResult?.misc ? { misc: initResult.misc } : {}),
  } as VovkHandlerSchema;
}

/** The schema of a member with what the init handlers of the layers add, the innermost layer first */
export function withLayersInit(
  controller: VovkController,
  layers: DecoratorLayer[] | undefined,
  handlerSchema: VovkHandlerSchema,
  handlerName: string
) {
  let schema = handlerSchema;
  for (let i = (layers?.length ?? 0) - 1; i >= 0; i--) {
    const layer = (layers as DecoratorLayer[])[i];
    if (layer.initHandler) schema = withInit(controller, layer, schema, handlerName);
  }
  return schema;
}

// the server meta of a member with the piece a decorator adds, merged as req.vovk.meta(piece) does
function withServerMeta(
  controller: VovkController,
  { serverMetaHandler, args }: Pick<DecoratorLayer, 'serverMetaHandler' | 'args'>,
  serverMeta: ServerMeta | undefined
): ServerMeta | undefined {
  const piece = serverMetaHandler?.call(controller, ...args);
  return piece ? { ...serverMeta, ...piece } : serverMeta;
}

/** The server meta of a member with what the layers add, the innermost layer first */
export const withLayersServerMeta = (
  controller: VovkController,
  layers: DecoratorLayer[] | undefined,
  serverMeta: ServerMeta | undefined
) => (layers ?? []).reduceRight((result, layer) => withServerMeta(controller, layer, result), serverMeta);

/** What req.vovk.meta() of a member starts from: its server meta with what the classes that inherit it add */
export const getMemberServerMeta = (
  servingController: VovkController,
  declaringController: VovkController,
  propertyKey: string
) =>
  withLayersServerMeta(
    servingController,
    getLayers(servingController, declaringController, propertyKey, undefined, false),
    getOwn(declaringController, '_handlersMetadata')?.[propertyKey]?.serverMeta
  );

// kept out of _handlers, which is the public schema
function setServerMeta(controller: VovkController, propertyKey: string, serverMeta: ServerMeta | undefined) {
  if (!serverMeta) return;
  const handlersMetadata = getOwn(controller, '_handlersMetadata');
  controller._handlersMetadata = {
    ...handlersMetadata,
    [propertyKey]: { ...handlersMetadata?.[propertyKey], serverMeta },
  };
}

/** The layers above a class itself, for the members it gets from its parent */
export const getOwnClassLayers = (controller: VovkController, propertyKey: string) =>
  classLayers.get(controller)?.filter((layer) => !isSkipped(layer, [controller], propertyKey));

// 2018-09 decorators (SWC without experimentalDecorators) get a class descriptor and reach the class in a finisher
const isClassDescriptor = (target: unknown): target is { kind: 'class' } =>
  typeof target === 'object' && target !== null && (target as { kind?: unknown }).kind === 'class';

const isClassContext = (context: unknown) =>
  typeof context === 'object' && context !== null && (context as { kind?: unknown }).kind === 'class';

// a class decorator gets the class alone (experimental), the class and a context (TC39 Stage 3) or a class descriptor
const isClassDecoratorCall = (target: unknown, propertyKeyOrContext: unknown) =>
  isClassDescriptor(target) ||
  (typeof target === 'function' && (propertyKeyOrContext === undefined || isClassContext(propertyKeyOrContext)));

// runs the callback once the class and its static members exist
function applyClassDecoratorAdapter(
  target: unknown,
  context: unknown,
  callback: (controller: VovkController) => void
): KnownAny {
  if (isClassDescriptor(target)) {
    return {
      ...target,
      finisher(klass: VovkController) {
        callback(klass);
      },
    };
  }
  if (isClassContext(context)) {
    (context as { addInitializer: (fn: (this: VovkController) => void) => void }).addInitializer(function () {
      callback(this);
    });
    return;
  }
  callback(target as VovkController);
}

/**
 * Creates a custom decorator for Vovk controllers. Above a static member it wraps that member; above a controller
 * class it wraps every route the class serves, before the decorators of the members. `decorator.skip()` above a
 * member or a class leaves it out of the same decorator set on its class or on its segment.
 * @deprecated Pass an object with the function as `schema`: `createDecorator(handler, { schema })`.
 * @see https://vovk.dev/decorator
 */
export function createDecorator<TArgs extends unknown[], TRequest = VovkRequest>(
  handler: null | ((this: VovkController, req: TRequest, next: Next, ...args: TArgs) => unknown),
  initHandler: InitHandler<TArgs> | undefined
): DecoratorCreator<TArgs>;

/**
 * Creates a custom decorator for Vovk controllers. Above a static member it wraps that member; above a controller
 * class it wraps every route the class serves, before the decorators of the members. `decorator.skip()` above a
 * member or a class leaves it out of the same decorator set on its class or on its segment.
 * @see https://vovk.dev/decorator
 */
export function createDecorator<TArgs extends unknown[], TRequest = VovkRequest>(
  handler: null | ((this: VovkController, req: TRequest, next: Next, ...args: TArgs) => unknown),
  options?: {
    /** Adds to the schema of the member, which is public: `.vovk-schema`, the client and OpenAPI have it */
    schema?: InitHandler<TArgs>;
    /**
     * Returns the piece to add to the server meta of the member. It stays on the server: `req.vovk.meta()` starts from
     * it, `deriveTools` gives it as `tool.serverMeta`.
     */
    serverMeta?: ServerMetaHandler<TArgs>;
  }
): DecoratorCreator<TArgs>;

export function createDecorator<TArgs extends unknown[], TRequest = VovkRequest>(
  handler: null | ((this: VovkController, req: TRequest, next: Next, ...args: TArgs) => unknown),
  options?: InitHandler<TArgs> | { schema?: InitHandler<TArgs>; serverMeta?: ServerMetaHandler<TArgs> }
): DecoratorCreator<TArgs> {
  const { schema: initHandler, serverMeta: serverMetaHandler } =
    typeof options === 'function' ? { schema: options, serverMeta: undefined } : (options ?? {});

  function decoratorCreator(...args: TArgs) {
    const layer: DecoratorLayer = {
      creator: decoratorCreator,
      handler: handler as DecoratorLayer['handler'],
      initHandler: initHandler as DecoratorLayer['initHandler'],
      serverMetaHandler: serverMetaHandler as DecoratorLayer['serverMetaHandler'],
      args,
    };

    function decorator(target: KnownAny, propertyKeyOrContext?: unknown): KnownAny {
      if (isClassDecoratorCall(target, propertyKeyOrContext)) {
        return applyClassDecoratorAdapter(target, propertyKeyOrContext, applyClassDecorator);
      }
      return applyDecoratorAdapter(target, propertyKeyOrContext, applyDecorator);

      function applyClassDecorator(controller: VovkController) {
        // a decorator placed higher is applied later and runs first
        classLayers.set(controller, [layer, ...(classLayers.get(controller) ?? [])]);
        if (!initHandler && !serverMetaHandler) return;
        const handlers = getOwn(controller, '_handlers');
        if (!handlers) return;
        const described = { ...handlers };
        for (const propertyKey of Object.keys(handlers)) {
          if (isSkipped(layer, [controller], propertyKey)) continue;
          described[propertyKey] = withInit(controller, layer, handlers[propertyKey], propertyKey);
          const serverMeta = withServerMeta(
            controller,
            layer,
            getOwn(controller, '_handlersMetadata')?.[propertyKey]?.serverMeta
          );
          setServerMeta(controller, propertyKey, serverMeta);
          // the member's own schema and server meta follow, unless the member is the parent's
          const member =
            getDecoratedMember(controller, propertyKey) ??
            (Object.hasOwn(controller, propertyKey) ? controller[propertyKey] : undefined);
          if (typeof member === 'function') {
            Object.assign(member, { schema: described[propertyKey], _serverMeta: serverMeta });
          }
        }
        controller._handlers = described;
      }

      function applyDecorator(controller: VovkController, propertyKey: string) {
        // a procedure makes the fn() of each member that holds it
        type CreateFn = (run: (req: TRequest, params?: unknown) => unknown) => unknown;
        const originalMethod = controller[propertyKey] as ((...args: unknown[]) => unknown) & {
          _sourceMethod?: ((...args: unknown[]) => unknown) & { _createFn?: CreateFn };
          _createFn?: CreateFn;
          schema?: VovkHandlerSchema;
          _serverMeta?: ServerMeta;
          definition?: Record<string, unknown>;
        };
        if (typeof originalMethod !== 'function') {
          throw new Error(`Unable to decorate: ${propertyKey} is not a function`);
        }
        const sourceMethod = originalMethod._sourceMethod ?? originalMethod;

        const method = function method(req: TRequest, params?: unknown) {
          const next: Next = async () => {
            return await originalMethod.call(controller, req, params);
          };

          return handler ? handler.call(controller, req, next, ...args) : next();
        };

        controller[propertyKey] = method;
        decoratedMembers.set(controller, (decoratedMembers.get(controller) ?? new Map()).set(propertyKey, method));

        method._controller = controller;
        method._sourceMethod = sourceMethod;
        // fn() of a decorated member runs its decorators and those above its class, the procedure's own fn() runs none
        method.fn = sourceMethod._createFn?.(withClassLayers(controller, propertyKey, method) as typeof method);
        method.definition = originalMethod.definition;

        // before the HTTP decorator, the procedure's own schema is the one to add to
        const ownSchema = getOwn(controller, '_handlers')?.[propertyKey];
        const handlerSchema: VovkHandlerSchema | null = ownSchema ?? originalMethod.schema ?? null;
        const methodSchema = withInit(controller, layer, handlerSchema, propertyKey);
        method.schema = methodSchema;

        controller._handlers = {
          ...getOwn(controller, '_handlers'),
          // path and httpMethod come with the HTTP decorator
          [propertyKey]: methodSchema,
        };

        const serverMeta = withServerMeta(
          controller,
          layer,
          ownSchema ? getOwn(controller, '_handlersMetadata')?.[propertyKey]?.serverMeta : originalMethod._serverMeta
        );
        method._serverMeta = serverMeta;
        setServerMeta(controller, propertyKey, serverMeta);
      }
    }

    layerOfDecorator.set(decorator, layer);
    return decorator;
  }

  decoratorCreator.skip = () =>
    function skip(target: KnownAny, propertyKeyOrContext?: unknown): KnownAny {
      const mark = (controller: VovkController, propertyKey: string | typeof WHOLE_CLASS) => {
        const marks = skipped.get(decoratorCreator) ?? new WeakMap<VovkController, Set<string | typeof WHOLE_CLASS>>();
        skipped.set(decoratorCreator, marks);
        marks.set(controller, (marks.get(controller) ?? new Set()).add(propertyKey));
      };
      if (isClassDecoratorCall(target, propertyKeyOrContext)) {
        return applyClassDecoratorAdapter(target, propertyKeyOrContext, (controller) => mark(controller, WHOLE_CLASS));
      }
      // a field initializer of the adapter returns the member, as it finds it
      return applyDecoratorAdapter(target, propertyKeyOrContext, mark);
    };

  return decoratorCreator;
}

/** The member fn() calls: through the decorators above its class, with its server meta in req.vovk.meta() */
export function withClassLayers<TMember extends (req: KnownAny, params?: KnownAny) => unknown>(
  controller: VovkController,
  propertyKey: string,
  member: TMember
) {
  return function withLayers(this: unknown, req: VovkRequest, params?: unknown) {
    // the meta option of fn() goes on top
    reqMeta(req, { ...getMemberServerMeta(controller, controller, propertyKey), ...reqMeta<ServerMeta>(req) });
    return runLayers(getLayers(controller, controller, propertyKey), controller, req, () =>
      member.call(controller, req, params)
    );
  } as unknown as TMember;
}
