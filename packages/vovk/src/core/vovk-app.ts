import { limitBody } from '../req/buffer-body.js';
import { parseBody } from '../req/parse-body.js';
import { reqMeta } from '../req/req-meta.js';
import { reqQuery } from '../req/req-query.js';
import type {
  DecoratorOptions,
  RouteHandler,
  VovkController,
  VovkControllerInternal,
  VovkErrorFormat,
  VovkErrorResponse,
} from '../types/core.js';
import { HttpMethod, HttpStatus } from '../types/enums.js';
import type { VovkRequest } from '../types/request.js';
import { type DecoratorLayer, getLayers, getMemberServerMeta, runLayers } from './create-decorator.js';
import { getServingClasses } from './get-served-handlers.js';
import { getResponseCause, HttpException, isHttpException, toResponseStatus } from './http-exception.js';
import { JSONLinesResponder, Responder, setResponderHooks } from './json-lines-responder.js';

// conflictsWith: the other controllers whose own handler has the same method and path in the segment
type Route = {
  staticMethod: RouteHandler;
  controller: VovkController;
  serverMeta?: Record<string, unknown>;
  conflictsWith?: VovkController[];
};

// a route segment as the literals around its params: "{from}-{to}.json" is ['', '-', '.json'] around ['from', 'to']
type ParamSegment = { literals: string[]; paramNames: string[] };

// the routes with params of one method, by path segment: a lookup follows the path, whatever the number of routes
type RouteTreeNode = {
  literals: Map<string, RouteTreeNode>;
  // one edge per distinct segment pattern, so users/{id} and users/{id}/posts share theirs
  params: { pattern: string; paramSegment: ParamSegment; node: RouteTreeNode }[];
  route?: string;
};
type RouteTree = {
  root: RouteTreeNode;
  // the routes in Object.keys order, so a conflict lists them as it always has
  order: Map<string, number>;
  // a route that repeats a param name answers 500 whenever its shape matches, so it's checked apart
  withDuplicateParam: string[];
};

const createRouteTreeNode = (): RouteTreeNode => ({ literals: new Map(), params: [] });

// param values in paramNames order, each as long as a greedy regex would take it; lastIndexOf finds the literals
// from the right, so a long segment costs linear time where a regex could backtrack for seconds
function matchParamSegment(pathSegment: string, { literals }: ParamSegment) {
  const prefix = literals[0];
  // the whole segment is the value, as in {id}
  if (literals.length === 2 && !prefix && !literals[1]) return pathSegment ? [pathSegment] : null;
  const suffix = literals[literals.length - 1];
  if (!pathSegment.startsWith(prefix) || !pathSegment.endsWith(suffix)) return null;

  const values: string[] = [];
  let end = pathSegment.length - suffix.length;
  for (let i = literals.length - 2; i > 0; i--) {
    const literal = literals[i];
    const at = pathSegment.lastIndexOf(literal, end - literal.length - 1);
    if (at === -1 || at + literal.length >= end) return null;
    values[i] = pathSegment.slice(at + literal.length, end);
    end = at;
  }
  if (end <= prefix.length) return null;
  values[0] = pathSegment.slice(prefix.length, end);

  return values;
}

// every route with params that matches the path, each with its params; more than one is a conflict
function matchRouteTree(
  node: RouteTreeNode,
  path: string[],
  index: number,
  // names and values in turn: name, value, name, value
  values: string[],
  matches: { route: string; params: Record<string, string> }[]
) {
  if (index === path.length) {
    if (!node.route) return;
    const params: Record<string, string> = {};
    for (let i = 0; i < values.length; i += 2) params[values[i]] = values[i + 1];
    matches.push({ route: node.route, params });
    return;
  }
  const literal = node.literals.get(path[index]);
  if (literal) matchRouteTree(literal, path, index + 1, values, matches);
  for (let e = 0; e < node.params.length; e++) {
    const { paramSegment, node: next } = node.params[e];
    // matched per segment, so a decoded "/" from %2F belongs to the value
    const segmentValues = matchParamSegment(path[index], paramSegment);
    if (!segmentValues) continue;
    const { paramNames } = paramSegment;
    for (let i = 0; i < paramNames.length; i++) values.push(paramNames[i], segmentValues[i]);
    matchRouteTree(next, path, index + 1, values, matches);
    values.length -= paramNames.length * 2;
  }
}

type SegmentHooks = {
  onError?: VovkControllerInternal['_onError'];
  onSuccess?: VovkControllerInternal['_onSuccess'];
  onBefore?: VovkControllerInternal['_onBefore'];
  decorators?: DecoratorLayer[];
  errorFormat?: Pick<VovkErrorFormat, 'format'>;
  maxBodySize?: number;
};

// the catch-all is the one array param, a dynamic parent folder such as [lang] adds string params
export type VovkRouteParams = Record<string, string | string[] | undefined>;

export const getCatchAllPath = (params: VovkRouteParams) =>
  Object.values(params).find((value): value is string[] => Array.isArray(value)) ?? [];

// redirect(), notFound(), forbidden() and unauthorized() from next/navigation throw these for Next.js to answer
const isNextNavigationError = (error: unknown) => {
  const { digest, message } = (error ?? {}) as { digest?: unknown; message?: unknown };
  return (
    (typeof digest === 'string' &&
      (digest.startsWith('NEXT_REDIRECT') || digest.startsWith('NEXT_HTTP_ERROR_FALLBACK'))) ||
    message === 'NEXT_REDIRECT' ||
    message === 'NEXT_NOT_FOUND'
  );
};

// the headers option of a route describes its successful answer: these say what that body is and how long to cache it
const BODY_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-disposition',
  'content-range',
  'content-location',
  'content-md5',
]);
const CACHE_HEADERS = new Set(['cache-control', 'surrogate-control', 'age', 'etag', 'last-modified', 'expires']);

// a CDN has a header of its own, as vercel-cdn-cache-control or cloudflare-cdn-cache-control
// no-store is as right for an error as it is for a successful answer
const isCacheHeader = ([name, value]: [string, string]) =>
  (CACHE_HEADERS.has(name) || name.endsWith('cdn-cache-control')) && !/\bno-store\b/i.test(value);

class VovkApp {
  private static getHeadersFromDecoratorOptions(options?: DecoratorOptions): Record<string, string> {
    if (!options) return {};

    // a preflight adds access-control-allow-methods, see #respondToPreflight
    const corsHeaders = {
      'access-control-allow-origin': '*',
      // x-meta is ours, the client sends it whenever meta is set
      // content-disposition: the client sends it with a File body
      'access-control-allow-headers': 'content-type, content-disposition, authorization, x-meta',
    };

    return {
      ...(options.cors ? corsHeaders : {}),
      // in lower case, so a Content-Type of the route replaces the built-in one, not joins it
      ...Object.fromEntries(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
    };
  }

  // the other headers of the route, as the CORS ones and content-security-policy, stay on an error answer
  private static getErrorHeaders(options?: DecoratorOptions): Record<string, string> {
    const routeHeaders = Object.entries(VovkApp.getHeadersFromDecoratorOptions(options)).filter(
      (header) => !BODY_HEADERS.has(header[0]) && !isCacheHeader(header)
    );
    return { ...Object.fromEntries(routeHeaders), 'x-content-type-options': 'nosniff' };
  }

  // fetch() and Response.redirect() responses have immutable headers, a copy takes the extra headers then
  private static withHeaders(response: Response, headers: Record<string, string>) {
    const missing = Object.entries(headers)
      // the cache headers of a route are for its successful answer, a returned 401 or 503 goes without
      .filter((header) => !response.headers.has(header[0]) && !(response.status >= 400 && isCacheHeader(header)));
    // a stream varies on Accept, and a route may name more headers its answer depends on
    const vary = response.headers.get('vary');
    const varied = vary?.toLowerCase().split(/\s*,\s*/);
    // a Response kept in a constant comes here on every request
    const added = varied && headers.vary?.split(/\s*,\s*/).filter((name) => !varied.includes(name.toLowerCase()));
    if (added?.length) missing.push(['vary', [vary, ...added].join(', ')]);
    if (!missing.length) return response;
    try {
      for (const [key, value] of missing) response.headers.set(key, value);
      return response;
    } catch {
      const copy = new Response(response.body, response);
      for (const [key, value] of missing) copy.headers.set(key, value);
      return copy;
    }
  }

  // an error onError throws is logged, it doesn't replace the response
  private static async callOnError(onError: SegmentHooks['onError'], error: unknown, req: VovkRequest) {
    try {
      await onError?.(error as Error, req);
    } catch (onErrorError) {
      console.error('An error caught in onError handler:', onErrorError);
    }
  }

  // HEAD answers with the status and headers only, a stream behind the dropped body is cancelled
  private static withoutBody(response: Response) {
    if (!response.body) return response;
    response.body.cancel().catch(() => {});
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  // weak: a class defined again, as on a dev reload, leaves the old one to be collected
  routes: Record<HttpMethod, WeakMap<VovkController, Record<string, RouteHandler>>> = {
    GET: new WeakMap(),
    POST: new WeakMap(),
    PUT: new WeakMap(),
    PATCH: new WeakMap(),
    DELETE: new WeakMap(),
    HEAD: new WeakMap(),
    OPTIONS: new WeakMap(),
    QUERY: new WeakMap(),
  };

  GET = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.GET, req, params: await data.params, segmentName });

  POST = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.POST, req, params: await data.params, segmentName });
  PUT = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.PUT, req, params: await data.params, segmentName });

  PATCH = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.PATCH, req, params: await data.params, segmentName });

  DELETE = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.DELETE, req, params: await data.params, segmentName });

  HEAD = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    VovkApp.withoutBody(
      await this.#callMethod({ httpMethod: HttpMethod.HEAD, req, params: await data.params, segmentName })
    );

  OPTIONS = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.OPTIONS, req, params: await data.params, segmentName });

  QUERY = async (req: Request, data: { params: Promise<VovkRouteParams> }, segmentName: string) =>
    this.#callMethod({ httpMethod: HttpMethod.QUERY, req, params: await data.params, segmentName });

  // synchronous, so a body JSON can't serialize throws where the handler's errors are caught
  respond = ({
    statusCode,
    responseBody,
    options,
    headers,
  }: {
    req: Request;
    statusCode: HttpStatus;
    responseBody: unknown;
    options?: DecoratorOptions;
    headers?: Record<string, string>;
  }) => {
    // Response refuses a body with these statuses
    const isNullBodyStatus = statusCode === 204 || statusCode === 205 || statusCode === 304;
    const response = new Response(isNullBodyStatus ? null : JSON.stringify(responseBody), {
      status: statusCode,
      headers: {
        'content-type': 'application/json',
        ...VovkApp.getHeadersFromDecoratorOptions(options),
        ...headers,
      },
    });

    return response;
  };

  private static toErrorResponse(e: unknown) {
    // status 0 is what a client throws for a call that got no response, its message and cause hold the URL and the
    // input, so in production it is internal too
    if (isHttpException(e) && !(e.statusCode === HttpStatus.NULL && process.env.NODE_ENV === 'production')) {
      const statusCode = toResponseStatus(e.statusCode);
      const cause = getResponseCause(e);
      return {
        statusCode,
        message: e.message,
        cause,
        // an error format gets the thrown exception, a subclass with its own fields too, when what it holds is what
        // the response may say
        ...(statusCode === e.statusCode && cause === e.cause ? { error: e } : {}),
      };
    }

    // anything but an HttpException is internal, in production its message and cause stay on the server
    if (process.env.NODE_ENV === 'production') {
      console.error('[[v]] Unhandled error in a Vovk handler:', e);
      return { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' };
    }
    const { message } = (e ?? {}) as { message?: unknown };
    // a thrown value that is no Error, as a string, is the message itself
    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: typeof message === 'string' ? message : String(e),
      cause: getResponseCause(e),
    };
  }

  #respondWithError = async ({
    req,
    statusCode,
    message,
    options,
    cause,
    headers,
    error,
    segmentName,
  }: {
    req: Request;
    statusCode: HttpStatus;
    message: string;
    options?: DecoratorOptions;
    cause?: unknown;
    headers?: Record<string, string>;
    error?: HttpException;
    segmentName: string;
  }) => {
    const segment = this.#segments.get(segmentName);
    const errorHeaders = VovkApp.getErrorHeaders(options);
    if (segment?.errorFormat) {
      try {
        const formatted = await segment.errorFormat.format(
          error ?? new HttpException(statusCode, message, cause),
          req as VovkRequest
        );
        if (formatted instanceof Response) {
          // the headers of the error, as Allow of a 405, belong to its status: a Response with another one goes without
          return VovkApp.withHeaders(formatted, {
            ...errorHeaders,
            ...(formatted.body ? { 'content-type': 'application/json' } : {}),
            ...(formatted.status === statusCode ? headers : {}),
          });
        }
        return this.respond({ req, statusCode, responseBody: formatted, headers: { ...errorHeaders, ...headers } });
      } catch (formatError) {
        // a format that throws, or returns what JSON can't hold, leaves the error in the default shape
        await VovkApp.callOnError(segment.onError, formatError, req as VovkRequest);
      }
    }
    return this.respond({
      req,
      statusCode,
      // the cause stays on the server, an error format may send it
      responseBody: {
        statusCode,
        message,
        isError: true,
      } satisfies VovkErrorResponse,
      headers: { ...errorHeaders, ...headers },
    });
  };

  // set by initSegment: one controller may serve several segments, each with its own hooks
  #segments = new Map<string, SegmentHooks & { controllers: Set<VovkController> }>();
  #isProductionBuild: boolean | undefined;

  setSegment = (segmentName: string, segment: SegmentHooks & { controllers: Set<VovkController> }) => {
    this.#segments.set(segmentName, segment);
    // a segment initialized again, as on a dev reload, collects its handlers again
    this.#allHandlers.delete(segmentName);
    this.#literalPaths.delete(segmentName);
  };

  // a segment set up without initSegment keeps its hooks on the controller
  #getHooks = (segmentName: string, controller?: VovkController): SegmentHooks =>
    this.#segments.get(segmentName) ?? {
      onError: controller?._onError,
      onSuccess: controller?._onSuccess,
      onBefore: controller?._onBefore,
    };

  #routeShapeCache = new Map<
    string,
    { segments: string[]; paramSegments: Map<number, ParamSegment>; duplicateParam: string | undefined }
  >();

  #getRouteShape = (route: string) => {
    let shape = this.#routeShapeCache.get(route);
    if (!shape) {
      const segments = route.split('/');
      const paramSegments = new Map<number, ParamSegment>();
      segments.forEach((segment, index) => {
        // split keeps the captured names at the odd indexes, the literals around them at the even ones; a name is
        // anything but braces, as the clients and OpenAPI substitute any {name}
        const parts = segment.split(/\{([^{}]+)\}/);
        if (parts.length === 1) return;
        paramSegments.set(index, {
          literals: parts.filter((_, i) => i % 2 === 0),
          paramNames: parts.filter((_, i) => i % 2 === 1),
        });
      });
      const paramNames = [...paramSegments.values()].flatMap((paramSegment) => paramSegment.paramNames);
      const duplicateParam = paramNames.find((paramName, i) => paramNames.indexOf(paramName) !== i);
      shape = { segments, paramSegments, duplicateParam };
      this.#routeShapeCache.set(route, shape);
    }
    return shape;
  };

  #matchRoute = (route: string, path: string[]) => {
    const { segments, paramSegments, duplicateParam } = this.#getRouteShape(route);
    if (segments.length !== path.length) return null;
    if (segments.some((segment, i) => !paramSegments.has(i) && segment !== path[i])) return null;
    if (duplicateParam) {
      throw new HttpException(HttpStatus.INTERNAL_SERVER_ERROR, `Duplicate parameter "${duplicateParam}" at ${route}`);
    }

    const params: Record<string, string> = {};
    for (const [index, paramSegment] of paramSegments) {
      // matched per segment, so a decoded "/" from %2F belongs to the value
      const values = matchParamSegment(path[index], paramSegment);
      if (!values) return null;
      paramSegment.paramNames.forEach((paramName, i) => {
        params[paramName] = values[i];
      });
    }

    return params;
  };

  #routeTrees = new WeakMap<object, RouteTree>();

  #getRouteTree = (handlers: Record<string, Route>) => {
    let tree = this.#routeTrees.get(handlers);
    if (tree) return tree;
    tree = { root: createRouteTreeNode(), order: new Map(), withDuplicateParam: [] };
    for (const route of Object.keys(handlers)) {
      tree.order.set(route, tree.order.size);
      const { segments, paramSegments, duplicateParam } = this.#getRouteShape(route);
      // a route without params is found by its literal path
      if (!paramSegments.size) continue;
      if (duplicateParam) {
        tree.withDuplicateParam.push(route);
        continue;
      }
      let node = tree.root;
      segments.forEach((segment, i) => {
        const paramSegment = paramSegments.get(i);
        if (!paramSegment) {
          let next = node.literals.get(segment);
          if (!next) {
            next = createRouteTreeNode();
            node.literals.set(segment, next);
          }
          node = next;
          return;
        }
        let edge = node.params.find(({ pattern }) => pattern === segment);
        if (!edge) {
          edge = { pattern: segment, paramSegment, node: createRouteTreeNode() };
          node.params.push(edge);
        }
        node = edge.node;
      });
      node.route = route;
    }
    this.#routeTrees.set(handlers, tree);
    return tree;
  };

  #getHandler = ({
    handlers,
    path,
    literalPaths,
  }: {
    handlers: Record<string, Route>;
    path: string[];
    literalPaths: Set<string>;
  }) => {
    if (path.length === 0) {
      return { handler: Object.hasOwn(handlers, '') ? handlers[''] : null, methodParams: {} };
    }

    // a decoded "/" inside one segment makes the joined path ambiguous, /files/a%2Fb vs /files/a/b
    const hasEncodedSlash = path.some((segment) => segment.includes('/'));
    const pathStr = path.join('/');

    // a static route by its literal path, hasOwn so /toString doesn't resolve a prototype member;
    // a template is matched below, so /users/%7Bid%7D gets users/{id} with id "{id}"
    let methodKey =
      !hasEncodedSlash && Object.hasOwn(handlers, pathStr) && !this.#getRouteShape(pathStr).paramSegments.size
        ? pathStr
        : null;
    let methodParams: Record<string, string> = {};

    // a literal path belongs to its literal routes: with none for this method, the request gets 405, and no route
    // with a param takes it, as DELETE users/{id} would take DELETE users/me
    if (!methodKey && !hasEncodedSlash && literalPaths.has(pathStr)) return { handler: null, methodParams };

    if (!methodKey) {
      const tree = this.#getRouteTree(handlers);
      if (tree.withDuplicateParam.length) for (const route of tree.withDuplicateParam) this.#matchRoute(route, path);

      const matches: { route: string; params: Record<string, string> }[] = [];
      matchRouteTree(tree.root, path, 0, [], matches);
      if (matches.length > 1) {
        const methodKeys = matches.map(({ route }) => route);
        methodKeys.sort((a, b) => (tree.order.get(a) ?? 0) - (tree.order.get(b) ?? 0));
        throw new HttpException(HttpStatus.INTERNAL_SERVER_ERROR, `Conflicting routes found: ${methodKeys.join(', ')}`);
      }

      if (matches.length) ({ route: methodKey, params: methodParams } = matches[0]);
    }

    if (methodKey) {
      return { handler: handlers[methodKey], methodParams };
    }

    return { handler: null, methodParams };
  };

  // a Map and null-prototype tables, so a segment or route named __proto__ or toString is a key like any other
  #allHandlers = new Map<string, Partial<Record<HttpMethod, Record<string, Route>>>>();

  #collectHandlers = (httpMethod: HttpMethod, segmentName: string) => {
    const routes = this.routes[httpMethod];
    const { controllers = new Set<VovkController>(), decorators } = this.#segments.get(segmentName) ?? {};

    const handlers: Record<string, Route> = Object.create(null);

    controllers.forEach((controller) => {
      const prefix = controller._prefix ?? '';
      const staticMethods: Record<string, RouteHandler> = Object.assign(
        Object.create(null),
        ...getServingClasses(controller, controllers).map((servingClass) => routes.get(servingClass))
      );

      Object.entries(staticMethods).forEach(([path, staticMethod]) => {
        const fullPath = [prefix, path].filter(Boolean).join('/');
        const existing = handlers[fullPath];
        // a route a child inherits is its parent's handler, which answers the same
        const conflictsWith =
          existing && existing.staticMethod !== staticMethod
            ? [...(existing.conflictsWith ?? []), existing.controller]
            : existing?.conflictsWith;
        const { _controller: declaringController = controller, _propertyKey: propertyKey = '' } = staticMethod;
        const serverMeta = getMemberServerMeta(controller, declaringController, propertyKey, decorators);
        handlers[fullPath] = { staticMethod, controller, serverMeta, ...(conflictsWith ? { conflictsWith } : {}) };
      });
    });

    return handlers;
  };

  #getHandlers = (httpMethod: HttpMethod, segmentName: string) => {
    let segmentHandlers = this.#allHandlers.get(segmentName);
    if (!segmentHandlers) {
      segmentHandlers = {};
      this.#allHandlers.set(segmentName, segmentHandlers);
    }
    segmentHandlers[httpMethod] ??= this.#collectHandlers(httpMethod, segmentName);
    return segmentHandlers[httpMethod];
  };

  // the paths of a segment's routes without params, of every method
  #literalPaths = new Map<string, Set<string>>();

  #getLiteralPaths = (segmentName: string) => {
    let literalPaths = this.#literalPaths.get(segmentName);
    if (!literalPaths) {
      literalPaths = new Set();
      for (const httpMethod of Object.values(HttpMethod)) {
        for (const route of Object.keys(this.#getHandlers(httpMethod, segmentName))) {
          if (!this.#getRouteShape(route).paramSegments.size) literalPaths.add(route);
        }
      }
      this.#literalPaths.set(segmentName, literalPaths);
    }
    return literalPaths;
  };

  #findRoute = (httpMethod: HttpMethod, segmentName: string, path: string[]) => {
    const literalPaths = this.#getLiteralPaths(segmentName);
    let found = this.#getHandler({ handlers: this.#getHandlers(httpMethod, segmentName), path, literalPaths });
    // route.ts exports HEAD, so Next.js doesn't derive it from GET: a GET route answers it, HEAD drops the body
    if (!found.handler && httpMethod === HttpMethod.HEAD) {
      found = this.#getHandler({ handlers: this.#getHandlers(HttpMethod.GET, segmentName), path, literalPaths });
    }

    const { conflictsWith, controller } = found.handler ?? {};
    if (conflictsWith && controller) {
      const controllerNames = [...conflictsWith, controller].map(({ name }) => name).join(', ');
      throw new HttpException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        `Conflicting routes found: ${path.join('/')} in ${controllerNames}`
      );
    }
    return found;
  };

  // the route of each method on a path, in the order the Allow header lists them
  #getRoutesByMethod = (segmentName: string, path: string[]) => {
    const routes = new Map<string, Route>();
    for (const httpMethod of [
      HttpMethod.GET,
      HttpMethod.HEAD,
      HttpMethod.POST,
      HttpMethod.PUT,
      HttpMethod.PATCH,
      HttpMethod.DELETE,
      HttpMethod.QUERY,
      HttpMethod.OPTIONS,
    ]) {
      const { handler } = this.#findRoute(httpMethod, segmentName, path);
      if (handler) routes.set(httpMethod, handler);
    }
    return routes;
  };

  // the automatic preflight of the cors option: it approves and lists only the methods whose route on the path has
  // cors, and it runs no hooks, since a preflight carries no credentials and an auth hook would reject it
  #respondToPreflight = ({
    req,
    requestedMethod,
    routes,
  }: {
    req: VovkRequest;
    requestedMethod: string | null | undefined;
    routes: Map<string, Route>;
  }) => {
    const corsRoutes = new Map([...routes].filter(([, { staticMethod }]) => staticMethod._options?.cors));

    // a request without access-control-request-method is no preflight, it gets the headers of any cors route
    const corsRoute = requestedMethod ? corsRoutes.get(requestedMethod) : corsRoutes.values().next().value;
    if (!corsRoute) return null;

    return this.respond({
      req,
      statusCode: HttpStatus.OK,
      responseBody: null,
      options: corsRoute.staticMethod._options,
      headers: { 'access-control-allow-methods': [...corsRoutes.keys()].join(', ') },
    });
  };

  #callMethod = async ({
    httpMethod,
    req: request,
    params,
    segmentName,
  }: {
    httpMethod: HttpMethod;
    req: Request;
    params: VovkRouteParams;
    segmentName: string;
  }) => {
    const req = request as VovkRequest;
    const path = getCatchAllPath(params);
    let headerList: typeof request.headers | null = null;
    // next build prerenders with no client, and reading the headers there makes the route dynamic: Cache Components
    // and output: 'export' then refuse a static segment. next build sets the phase before its first request, and
    // process.env is slow to read, so it's read once
    this.#isProductionBuild ??= process.env.NEXT_PHASE === 'phase-production-build';
    if (!this.#isProductionBuild) {
      try {
        headerList = request.headers;
      } catch {
        // static rendering with dynamic = 'error' has no headers
      }
    }
    const xMeta = headerList?.get('x-meta');
    let xMetaHeader: Record<string, unknown> | null = null;
    if (xMeta) {
      try {
        xMetaHeader = JSON.parse(xMeta);
      } catch {
        return this.#respondWithError({
          req,
          segmentName,
          statusCode: HttpStatus.BAD_REQUEST,
          message: 'Invalid x-meta request header',
        });
      }
    }

    if (xMetaHeader) reqMeta(req, { xMetaHeader });

    let route: Route | null = null;
    // cancelled when the catch answers instead, so whatever produces the body stops
    let unsentBody: ReadableStream | null = null;

    try {
      const { handler, methodParams } = this.#findRoute(httpMethod, segmentName, path);

      if (!handler) {
        const routes = this.#getRoutesByMethod(segmentName, path);
        if (httpMethod === HttpMethod.OPTIONS) {
          const requestedMethod = headerList?.get('access-control-request-method');
          const preflight = this.#respondToPreflight({ req, requestedMethod, routes });
          if (preflight) return preflight;
        }

        const at = segmentName === '' ? 'the root segment' : `segment '${segmentName}'`;
        if (!routes.size) {
          return await this.#respondWithError({
            req,
            segmentName,
            statusCode: HttpStatus.NOT_FOUND,
            message: `Route '${path.join('/')}' is not found for ${httpMethod} method at ${at}`,
          });
        }

        const allowedMethods = [...routes.keys()];
        // a cors route answers the preflight
        const hasCors = [...routes.values()].some(({ staticMethod }) => staticMethod._options?.cors);
        if (hasCors && !routes.has(HttpMethod.OPTIONS)) allowedMethods.push(HttpMethod.OPTIONS);
        return await this.#respondWithError({
          req,
          segmentName,
          statusCode: HttpStatus.METHOD_NOT_ALLOWED,
          message: `Method ${httpMethod} is not allowed for route '${path.join('/')}' at ${at}`,
          headers: { allow: allowedMethods.join(', ') },
        });
      }

      route = handler;
      const { staticMethod, controller, serverMeta } = handler;
      const headersFromDecoratorOptions = VovkApp.getHeadersFromDecoratorOptions(staticMethod._options);
      const segmentHooks = this.#getHooks(segmentName, controller);
      const { onSuccess, onBefore, onError } = segmentHooks;

      // after x-meta, so a client can't set a key of the server meta
      reqMeta(req, serverMeta);
      req.vovk = {
        body: () => parseBody(req, staticMethod._contentType),
        query: () => reqQuery(req as VovkRequest<unknown, object>),
        meta: <T = unknown>(meta?: T | null) => reqMeta<T>(req, meta),
        params: () => methodParams,
      };
      setResponderHooks(req, { onError: (error) => void VovkApp.callOnError(onError, error, req) });

      const maxBodySize = staticMethod._maxBodySize ?? segmentHooks.maxBodySize;
      if (maxBodySize !== undefined) limitBody(req, maxBodySize, headerList?.get('content-length'));

      await staticMethod._options?.before?.call(controller, req);
      await onBefore?.(req);
      const layers = getLayers(
        controller,
        staticMethod._controller ?? controller,
        staticMethod._propertyKey ?? '',
        this.#segments.get(segmentName)?.decorators
      );
      const result = await (layers
        ? runLayers(layers, controller, req, () => staticMethod.call(controller, req, methodParams))
        : staticMethod.call(controller, req, methodParams));

      if (result instanceof Response) {
        unsentBody = result.body;
        await onSuccess?.(result, req);
        return VovkApp.withHeaders(result, headersFromDecoratorOptions);
      }

      if (result instanceof Responder) {
        if (result instanceof JSONLinesResponder) {
          result._onError = (error) => void VovkApp.callOnError(onError, error, req);
        }
        unsentBody = result.response.body;
        await onSuccess?.(result, req);
        return VovkApp.withHeaders(result.response, headersFromDecoratorOptions);
      }

      const isIterator =
        typeof result === 'object' &&
        !!result &&
        !Array.isArray(result) &&
        ((Reflect.has(result, Symbol.iterator) &&
          typeof (result as Iterable<unknown>)[Symbol.iterator] === 'function') ||
          (Reflect.has(result, Symbol.asyncIterator) &&
            typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'));

      if (isIterator) {
        const responder = new JSONLinesResponder(req, ({ headers, readableStream }) =>
          VovkApp.withHeaders(
            // a stream is 200 unless the route sets its status
            new Response(readableStream, { status: staticMethod._options?.status, headers }),
            headersFromDecoratorOptions
          )
        );
        responder._onError = (error) => void VovkApp.callOnError(onError, error, req);

        const iterable = result as Partial<AsyncIterable<unknown>> & Iterable<unknown>;
        const asyncIterator = iterable[Symbol.asyncIterator]?.();
        // the client went away: an iterator that waits for its next item, as on() of node:events, is let go at once;
        // a generator that waits stops at its next yield
        const release = () => void Promise.resolve(asyncIterator?.return?.()).catch(() => {});
        responder._onStop = release;

        void (async () => {
          try {
            // send() waits while the client reads slower than the generator yields
            for await (const chunk of asyncIterator ? { [Symbol.asyncIterator]: () => asyncIterator } : iterable) {
              await responder.send(chunk);
              // the client went away or a line failed: leaving the loop returns the iterator, so a generator's
              // finally runs
              if (responder.isClosed) break;
            }
          } catch (e) {
            // a handler that waits with req.signal throws this when the client goes away
            if (req.signal?.aborted && (e === req.signal.reason || (e as Error | null)?.name === 'AbortError')) {
              return responder.close();
            }
            // the outer catch already returned the response, so onError has to run here
            await VovkApp.callOnError(onError, e, req);
            // throw() doesn't report the error again
            responder._onError = undefined;
            return responder.throw(e);
          }

          return responder.close();
        })();
        // the client was gone before the stream started
        if (responder.isClosed) release();
        unsentBody = responder.response.body;
        await onSuccess?.(responder, req);
        return responder.response;
      }

      const responseBody = result ?? null;
      await onSuccess?.(responseBody, req);
      // HEAD of a GET route is 200 as GET is
      const statusCode =
        staticMethod._options?.status ?? (httpMethod === HttpMethod.POST ? HttpStatus.CREATED : HttpStatus.OK);
      return this.respond({ req, statusCode, responseBody, options: staticMethod._options });
    } catch (e) {
      unsentBody?.cancel().catch(() => {});
      const { onError } = this.#getHooks(segmentName, route?.controller);
      await VovkApp.callOnError(onError, e, req);

      if (isNextNavigationError(e)) throw e;

      const options = route?.staticMethod._options;

      return this.#respondWithError({ req, options, segmentName, ...VovkApp.toErrorResponse(e) });
    }
  };
}

const vovkApp = new VovkApp();

export { vovkApp };
