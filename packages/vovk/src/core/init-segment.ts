import type { VovkController, VovkErrorFormat } from '../types/core.js';
import type { HttpMethod } from '../types/enums.js';
import type { VovkRequest } from '../types/request.js';
import type { KnownAny, StaticClass } from '../types/utils.js';
import { trimPath } from '../utils/trim-path.js';
import { toSegmentLayers } from './create-decorator.js';
import { getSchema } from './get-schema.js';
import { getCatchAllPath, type VovkRouteParams, vovkApp } from './vovk-app.js';

export const initSegment = (options: {
  segmentName?: string;
  controllers: Record<string, StaticClass>;
  exposeValidation?: boolean;
  emitSchema?: boolean;
  onError?: (err: Error, req: VovkRequest) => void | Promise<void>;
  onSuccess?: (resp: unknown, req: VovkRequest) => void | Promise<void>;
  onBefore?: (req: VovkRequest) => void | Promise<void>;
  /**
   * Decorators made with createDecorator that wrap every HTTP request of the segment, the first one outermost, before
   * the decorators of the classes and of the members: `decorators: [authGuard()]`. A member or a class marked with
   * `authGuard.skip()` is left out.
   */
  decorators?: ((target: KnownAny, propertyKeyOrContext?: unknown) => KnownAny)[];
  /**
   * Another shape for the error responses of the segment: thrown errors, failed validation, no route, wrong method.
   * The same object goes to the client through the `errorFormat` import of the config, so its `parse` reads what its
   * `format` wrote. A `format` that keeps the default keys, as `{ ...error.toJSON(), cause: error.cause }`, needs no
   * `parse`.
   */
  errorFormat?: Omit<VovkErrorFormat, 'parse'> & Partial<Pick<VovkErrorFormat, 'parse'>>;
  /**
   * The largest request body, in bytes: a larger one answers 413. The `maxBodySize` of a procedure wins. No limit by
   * default.
   */
  maxBodySize?: number;
}) => {
  const segmentName = trimPath(options.segmentName ?? '');
  options.segmentName = segmentName;
  const controllerEntries = Object.entries(options.controllers ?? {}) as [string, VovkController][];
  const controllerSet = new Set(controllerEntries.map(([, c]) => c));

  for (const [rpcModuleName, controller] of controllerEntries) {
    controller._segmentName = segmentName;
    controller._rpcModuleName = rpcModuleName;
    controller._onError = options?.onError;
    controller._onSuccess = options?.onSuccess;
    controller._onBefore = options?.onBefore;
  }

  vovkApp.setSegment(segmentName, {
    controllers: controllerSet,
    onError: options.onError,
    onSuccess: options.onSuccess,
    onBefore: options.onBefore,
    decorators: toSegmentLayers(options.decorators),
    errorFormat: options.errorFormat,
    maxBodySize: options.maxBodySize,
  });

  async function GET_DEV(req: Request, data: { params: Promise<VovkRouteParams> }) {
    const params = await data.params;
    if (getCatchAllPath(params)[0] === '_schema_') {
      const schema = await getSchema(options);
      return vovkApp.respond({
        req,
        statusCode: 200,
        responseBody: { schema },
      });
    }
    return vovkApp.GET(req, data, segmentName);
  }

  return {
    GET: process.env.NODE_ENV === 'development' ? GET_DEV : (req, data) => vovkApp.GET(req, data, segmentName),
    POST: (req, data) => vovkApp.POST(req, data, segmentName),
    PUT: (req, data) => vovkApp.PUT(req, data, segmentName),
    PATCH: (req, data) => vovkApp.PATCH(req, data, segmentName),
    DELETE: (req, data) => vovkApp.DELETE(req, data, segmentName),
    HEAD: (req, data) => vovkApp.HEAD(req, data, segmentName),
    OPTIONS: (req, data) => vovkApp.OPTIONS(req, data, segmentName),
    QUERY: (req, data) => vovkApp.QUERY(req, data, segmentName),
  } satisfies Record<HttpMethod, (req: Request, data: { params: Promise<VovkRouteParams> }) => Promise<unknown>>;
};
