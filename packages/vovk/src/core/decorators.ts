import type { DecoratorOptions, RouteHandler, VovkController, VovkHandlerSchema } from '../types/core.js';
import { HttpMethod } from '../types/enums.js';
import type { VovkRequest } from '../types/request.js';
import type { KnownAny } from '../types/utils.js';
import { resolveLocalRef } from '../utils/map-json-schema-refs.js';
import { toKebabCase } from '../utils/to-kebab-case.js';
import { trimPath } from '../utils/trim-path.js';
import { applyDecoratorAdapter } from './apply-decorator-adapter.js';
import {
  getDecoratedMember,
  getOwnClassLayers,
  withClassLayers,
  withLayersInit,
  withLayersServerMeta,
} from './create-decorator.js';
import { getOwn } from './get-served-handlers.js';
import { vovkApp } from './vovk-app.js';

const isClass = (func: unknown) => typeof func === 'function' && /class/.test(func.toString());

// the handler name by method and path of each route a controller declares itself, not the ones it inherits
const declaredRoutes = new WeakMap<VovkController, Map<string, string>>();

const assignSchema = ({
  controller,
  propertyKey,
  path,
  options,
  httpMethod,
}: {
  controller: VovkController;
  propertyKey: string;
  path: string;
  options?: DecoratorOptions;
  httpMethod: HttpMethod;
}) => {
  if (typeof window !== 'undefined') {
    throw new Error(
      'HTTP decorators can be used on server-side only. You have probably imported a controller on the client-side.'
    );
  }

  if (!isClass(controller)) {
    let decoratorName = httpMethod.toLowerCase();
    if (decoratorName === 'delete') decoratorName = 'del';

    throw new Error(
      `Decorator must be used on a static class method. Check the controller method named "${propertyKey}" used with @${decoratorName}().`
    );
  }

  // the same handler declaring the route again is no conflict
  const routes = declaredRoutes.get(controller) ?? new Map<string, string>();
  declaredRoutes.set(controller, routes);
  const declaredBy = routes.get(`${httpMethod} ${path}`);
  if (declaredBy !== undefined && declaredBy !== propertyKey) {
    throw new Error(`Duplicate route ${httpMethod} '${path}' in ${controller.name}: ${declaredBy} and ${propertyKey}`);
  }
  routes.set(`${httpMethod} ${path}`, propertyKey);

  const methods: Record<string, RouteHandler> = vovkApp.routes[httpMethod].get(controller) ?? {};
  vovkApp.routes[httpMethod].set(controller, methods);

  type Member = ((...args: unknown[]) => unknown) & {
    _controller?: VovkController;
    _createFn?: (run: Member) => unknown;
    _sourceMethod?: Member & { _getSchema?: (controller: VovkController) => VovkHandlerSchema };
    schema?: VovkHandlerSchema;
    _serverMeta?: Record<string, unknown>;
    definition?: { maxBodySize?: number; contentType?: string[] };
    fn?: unknown;
  };

  let member = controller[propertyKey] as Member;
  if (member._controller !== controller) {
    if (!member._controller && !member._createFn) {
      // a plain function no controller holds yet, as a static method of this class
      member._controller = controller;
    } else {
      // a procedure, or another controller's member: each member is a copy, with its own schema and fn()
      const target = member;
      member = function (this: VovkController, req: VovkRequest, params: Record<string, string>) {
        return target.call(this, req, params);
      } as Member;
      member._controller = controller;
      member._sourceMethod = target._sourceMethod ?? target;
      member.definition = target.definition;
      // fn() of a member runs the decorators above its class too
      member.fn = member._sourceMethod._createFn?.(withClassLayers(controller, propertyKey, member));
      member.schema = target.schema;
      member._serverMeta = target._serverMeta;
      controller[propertyKey] = member;
    }
  }

  member._sourceMethod ??= member;
  const schema = member._sourceMethod._getSchema?.(controller);
  // a reused member carries what the decorators of its controller added, this controller's own decorators win
  // the status is the route's as the path and the method are
  const { path: _path, httpMethod: _httpMethod, status: _status, ...carried } = member.schema ?? {};
  const handlers = getOwn(controller, '_handlers');
  const { status: _ownStatus, ...own } = (handlers?.[propertyKey] ?? {}) as Partial<VovkHandlerSchema>;
  controller._handlers = {
    ...handlers,
    [propertyKey]: {
      ...schema,
      ...carried,
      ...own,
      path,
      httpMethod,
      ...(options?.status === undefined ? {} : { status: options.status }),
    },
  };
  // the schema of the RPC method, with what the decorators applied before this one added
  member.schema = controller._handlers[propertyKey];

  // the route calls the outermost decorator of the member, also one placed above the HTTP decorator; the options stay
  // on the route, as one procedure can serve several members, each with its own decorators and routes
  const route = function (this: VovkController, req: VovkRequest, params: Record<string, string>) {
    return ((getDecoratedMember(controller, propertyKey) ?? member) as RouteHandler).call(this, req, params);
  } as RouteHandler;
  route._options = options;
  route._maxBodySize = member.definition?.maxBodySize;
  route._contentType = member.definition?.contentType;
  route._controller = controller;
  route._propertyKey = propertyKey;
  methods[path] = route;

  const handlersMetadata = getOwn(controller, '_handlersMetadata');
  // as the schema, the server meta comes along with a reused member
  const serverMeta = handlersMetadata?.[propertyKey]?.serverMeta ?? member._serverMeta;
  controller._handlersMetadata = {
    ...handlersMetadata,
    [propertyKey]: {
      ...handlersMetadata?.[propertyKey],
      staticParams: options?.staticParams,
      ...(serverMeta ? { serverMeta } : {}),
    },
  };
};

function createHTTPDecorator<T extends HttpMethod>(httpMethod: T) {
  function decoratorFactory(
    givenPath = '',
    options?: T extends HttpMethod.GET ? DecoratorOptions : Omit<DecoratorOptions, 'staticParams'>
  ) {
    const path = trimPath(givenPath);

    function decorator(givenTarget: unknown, propertyKeyOrContext?: unknown): KnownAny {
      return applyDecoratorAdapter(givenTarget, propertyKeyOrContext, (controller, propertyKey) => {
        assignSchema({ controller, propertyKey, path, options, httpMethod });
      });
    }

    return decorator;
  }

  const auto = (options?: DecoratorOptions) => {
    function decorator(givenTarget: unknown, propertyKeyOrContext?: unknown): KnownAny {
      return applyDecoratorAdapter(givenTarget, propertyKeyOrContext, (controller, propertyKey) => {
        type Source = { schema?: VovkHandlerSchema; definition?: Record<string, KnownAny> };
        // a procedure's schema reaches _handlers only with the HTTP decorator, so it's read from the source method
        const method = controller[propertyKey] as (Source & { _sourceMethod?: Source }) | undefined;
        const source = method?._sourceMethod ?? method;
        const validation = getOwn(controller, '_handlers')?.[propertyKey]?.validation ?? source?.schema?.validation;
        const definition = source?.definition;
        // skipSchemaEmission leaves the params out of the schema, the path still needs them
        const paramsSchema =
          validation?.params ??
          (definition?.params && definition.toJSONSchema?.(definition.params, { validationType: 'params' }));
        // a schema with an id is a $ref to its definition
        const paramsObject = paramsSchema?.properties
          ? paramsSchema
          : (resolveLocalRef(paramsSchema, paramsSchema) as KnownAny);
        const properties = Object.keys(paramsObject?.properties ?? {});
        const kebabCasePath = toKebabCase(propertyKey);
        const path = properties.length
          ? `${kebabCasePath}/${properties.map((prop) => `{${prop}}`).join('/')}`
          : kebabCasePath;
        assignSchema({ controller, propertyKey, path, options, httpMethod });
      });
    }

    return decorator;
  };

  const decoratorFactoryWithAuto = decoratorFactory as {
    (...args: Parameters<typeof decoratorFactory>): ReturnType<typeof decoratorFactory>;
    auto: typeof auto;
  };

  decoratorFactoryWithAuto.auto = auto;

  return decoratorFactoryWithAuto;
}

// 2018-09 decorators (SWC without experimentalDecorators) get a class descriptor and reach the class in a finisher
const isClassDescriptor = (target: unknown) =>
  typeof target === 'object' && target !== null && (target as { kind?: unknown }).kind === 'class';

/**
 * Prefix for all routes in the controller.
 */
export const prefix = (givenPath = '') => {
  const path = trimPath(givenPath);

  const decorator = (givenTarget: KnownAny, _context?: KnownAny): KnownAny => {
    if (isClassDescriptor(givenTarget)) {
      return {
        ...givenTarget,
        finisher(klass: KnownAny) {
          decorator(klass);
        },
      };
    }
    const controller = givenTarget as VovkController;
    controller._prefix = path;

    return givenTarget;
  };
  return decorator;
};

/**
 * Clones metadata from parent controller to child controller.
 */
export function cloneControllerMetadata() {
  return function inherit<T extends new (...args: KnownAny[]) => KnownAny>(c: T, _context?: KnownAny): T {
    if (isClassDescriptor(c)) {
      return {
        ...(c as object),
        finisher(klass: T) {
          inherit(klass);
        },
      } as unknown as T;
    }
    const parent = Object.getPrototypeOf(c) as VovkController;
    const controller = c as unknown as VovkController;
    const ownHandlers = getOwn(controller, '_handlers');
    // a decorator already above the child describes the members the child takes from its parent
    const clonedHandlers = Object.fromEntries(
      Object.entries(getOwn(parent, '_handlers') ?? {}).map(([propertyKey, handlerSchema]) => [
        propertyKey,
        withLayersInit(controller, getOwnClassLayers(controller, propertyKey), handlerSchema, propertyKey),
      ])
    );
    controller._handlers = { ...clonedHandlers, ...ownHandlers };
    const parentMetadata = getOwn(parent, '_handlersMetadata');
    const ownMetadata = getOwn(controller, '_handlersMetadata');
    const clonedMetadata = Object.fromEntries(
      Object.keys(clonedHandlers).map((propertyKey) => {
        const parentMember = parentMetadata?.[propertyKey];
        const ownMember = ownMetadata?.[propertyKey];
        const serverMeta =
          ownHandlers && Object.hasOwn(ownHandlers, propertyKey)
            ? ownMember?.serverMeta
            : withLayersServerMeta(
                controller,
                getOwnClassLayers(controller, propertyKey),
                parentMember?.serverMeta,
                propertyKey
              );
        return [propertyKey, { ...parentMember, ...ownMember, serverMeta }];
      })
    );
    controller._handlersMetadata = { ...ownMetadata, ...clonedMetadata };

    Object.values(vovkApp.routes).forEach((methods) => {
      const parentMethods = methods.get(parent) ?? {};
      methods.set(controller, { ...parentMethods, ...methods.get(controller) });
    });

    return controller as unknown as T;
  };
}

/**
 * GET HTTP method decorator.
 */
export const get = createHTTPDecorator(HttpMethod.GET);
/**
 *  POST HTTP method decorator.
 */
export const post = createHTTPDecorator(HttpMethod.POST);
/**
 *  PUT HTTP method decorator.
 */
export const put = createHTTPDecorator(HttpMethod.PUT);
/**
 *  PATCH HTTP method decorator.
 */
export const patch = createHTTPDecorator(HttpMethod.PATCH);
/**
 *  DELETE HTTP method decorator.
 */
export const del = createHTTPDecorator(HttpMethod.DELETE);
/**
 * HEAD HTTP method decorator.
 */
export const head = createHTTPDecorator(HttpMethod.HEAD);
/**
 * OPTIONS HTTP method decorator.
 */
export const options = createHTTPDecorator(HttpMethod.OPTIONS);
/**
 * QUERY HTTP method decorator: a safe request with a body (RFC 10008). The route file has to export QUERY too, which
 * needs a Next.js version that serves the method.
 */
export const query = createHTTPDecorator(HttpMethod.QUERY);
