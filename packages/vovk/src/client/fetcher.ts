import { asNetworkFailure, HttpException } from '../core/http-exception.js';
import type { VovkFetcher, VovkFetcherOptions, VovkStreamAsyncIterable } from '../types/client.js';
import type { VovkErrorFormat, VovkHandlerSchema } from '../types/core.js';
import { HttpStatus } from '../types/enums.js';
import type { VovkValidateOnClient } from '../types/validation.js';
import { fileNameToDisposition } from '../utils/file-name-to-disposition.js';
import {
  FORM_MEDIA_TYPES,
  getBinaryContentType,
  isJSONMediaType,
  JSON_LINES_MEDIA_TYPES,
} from '../utils/media-types.js';
import type { ParseError } from './default-handler.js';
import { takesNullBody } from './takes-null-body.js';

const DEFAULT_ERROR_MESSAGE = 'Unknown error at default fetcher';

// header values must be ByteString, escape non-ASCII as \uXXXX which JSON.parse reads natively
const toAsciiJson = (value: unknown) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

// invokes emitError once for errors that surface during stream consumption, after the fetcher has returned
function wrapStreamErrors(
  stream: VovkStreamAsyncIterable<unknown>,
  emitError: (error: unknown) => Promise<void>
): VovkStreamAsyncIterable<unknown> {
  let emitted = false;
  const emitOnce = async (error: unknown) => {
    if (emitted) return;
    emitted = true;
    await emitError(error);
  };
  const getIterator = stream[Symbol.asyncIterator].bind(stream);
  const asPromise = stream.asPromise.bind(stream);

  return Object.assign(stream, {
    [Symbol.asyncIterator]: (): AsyncIterator<unknown> => {
      const iterator = getIterator();
      return {
        next: async () => {
          try {
            return await iterator.next();
          } catch (error) {
            await emitOnce(error);
            throw error;
          }
        },
        return: iterator.return?.bind(iterator),
        throw: iterator.throw?.bind(iterator),
      };
    },
    asPromise: async () => {
      try {
        return await asPromise();
      } catch (error) {
        await emitOnce(error);
        throw error;
      }
    },
  });
}

// "Application/JSON; charset=utf-8" is "application/json"
const getMediaType = (contentType: string | null | undefined) => contentType?.split(';')[0].trim().toLowerCase() ?? '';

// AbortSignal.any is missing in React Native and Safari before 17.4, where the given signal aborts the controller
function anySignal(controller: AbortController, signal: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([controller.signal, signal]);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  return controller.signal;
}

// the return type of createFetcher names these, so a module that exports a fetcher can emit declarations
export type {
  HttpException,
  VovkErrorFormat,
  VovkFetcher,
  VovkFetcherOptions,
  VovkHandlerSchema,
  VovkValidateOnClient,
};

type CreateFetcherOnSuccess<T> = (
  respData: unknown,
  options: VovkFetcherOptions<T>,
  info: { response: Response; init: RequestInit; schema: VovkHandlerSchema }
) => void | Promise<void>;

type CreateFetcherOnError<T> = (
  error: HttpException,
  options: VovkFetcherOptions<T>,
  info: {
    response: Response | null;
    init: RequestInit | null;
    respData: unknown | null;
    schema: VovkHandlerSchema;
  }
) => void | Promise<void>;

// a JSON body goes out as the +json type the procedure declares when it doesn't take application/json
const getJSONContentType = (declared: string[]) =>
  declared.some((type) => ['application/json', 'application/*', '*/*'].includes(type))
    ? 'application/json'
    : (declared.find(isJSONMediaType) ?? 'application/json');

// a string goes out raw as the text type the procedure declares, e.g. application/jsonl; with JSON declared, or
// nothing, it's a JSON value; a wildcard or form type says nothing about it, so it's text/plain
const getStringBodyContentType = (declared: string[]) =>
  declared.find((type) => !type.includes('*') && !FORM_MEDIA_TYPES.includes(type) && !isJSONMediaType(type)) ??
  (!declared.length || declared.some(isJSONMediaType) ? getJSONContentType(declared) : 'text/plain');

// spelled out, so the declaration a client bundle ships imports nothing from the server side of the package
type CreatedFetcher<T> = VovkFetcher<VovkFetcherOptions<T>> & {
  onSuccess(cb: CreateFetcherOnSuccess<T>): () => void;
  onError(cb: CreateFetcherOnError<T>): () => void;
};

/**
 * Creates a customizable fetcher function for client requests.
 * @see https://vovk.dev/imports
 */
export function createFetcher<T>({
  prepareRequestInit,
  transformResponse,
  onSuccess: onSuccessInit,
  onError: onErrorInit,
}: {
  prepareRequestInit?: (init: RequestInit, options: VovkFetcherOptions<T>) => RequestInit | Promise<RequestInit>;
  transformResponse?: (
    respData: unknown,
    options: VovkFetcherOptions<T>,
    info: { response: Response; init: RequestInit; schema: VovkHandlerSchema }
  ) => unknown | Promise<unknown>;
  onSuccess?: CreateFetcherOnSuccess<T>;
  onError?: CreateFetcherOnError<T>;
} = {}): CreatedFetcher<T> {
  const onSuccessCallbacks: CreateFetcherOnSuccess<T>[] = onSuccessInit ? [onSuccessInit] : [];
  const onErrorCallbacks: CreateFetcherOnError<T>[] = onErrorInit ? [onErrorInit] : [];
  // a client-side failure throws an HttpException with status 0, an HTTP error the response's status and message
  const newFetcher: VovkFetcher<VovkFetcherOptions<T>> = async (
    { httpMethod, getURL, validate, defaultHandler, defaultStreamHandler, schema },
    inputOptions
  ) => {
    let response: Response | null = null;
    let respData: unknown | null = null;
    let requestInit: RequestInit | null = null;

    try {
      const { meta, apiRoot, disableClientValidation, init, interpretAs } = inputOptions;
      let { body, query, params } = inputOptions;

      if (!disableClientValidation) {
        const endpoint = getURL({ apiRoot, params, query });
        try {
          ({ body, query, params } = (await validate(inputOptions, { endpoint })) ?? { body, query, params });
        } catch (e) {
          if (e instanceof HttpException) throw e;
          throw new HttpException(HttpStatus.NULL, (e as Error).message ?? DEFAULT_ERROR_MESSAGE, {
            body,
            query,
            params,
            endpoint,
          });
        }
      }

      // built from the validated query and params, which are the ones to send
      const endpoint = getURL({ apiRoot, params, query });
      // a given param replaces its placeholder with an encoded value, so a brace left in the path is a missing one
      const missingParams = Array.from(endpoint.split('?')[0].matchAll(/\{([^{}]+)\}/g), ([, name]) => name);

      if (missingParams.length) {
        throw new HttpException(HttpStatus.NULL, `Missing params: ${missingParams.join(', ')} in ${endpoint}`, {
          body,
          query,
          params,
          endpoint,
        });
      }

      const bodySchema = schema.validation?.body;
      // a body schema that declares no content type takes JSON, as the server checks it
      const declaredContentTypes = (
        (bodySchema?.['x-contentType'] ?? (bodySchema ? ['application/json'] : [])) as string[]
      ).map(getMediaType);
      const hasBody = body !== undefined && (body !== null || takesNullBody(bodySchema));
      const isBinary = body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
      const resolvedContentType = !hasBody
        ? undefined // no body, no content type: a cross-origin GET then needs no preflight
        : body instanceof FormData
          ? undefined // browser sets multipart/form-data with boundary automatically
          : body instanceof URLSearchParams
            ? 'application/x-www-form-urlencoded'
            : typeof body === 'string'
              ? getStringBodyContentType(declaredContentTypes)
              : isBinary
                ? getBinaryContentType(body instanceof Blob ? body.type : '', declaredContentTypes)
                : getJSONContentType(declaredContentTypes);
      const resolvedFileName = body instanceof File ? body.name : undefined;

      const defaultHeaders: Record<string, string> = {
        accept: [...JSON_LINES_MEDIA_TYPES, 'application/json'].join(', '),
        ...(resolvedContentType ? { 'content-type': resolvedContentType } : {}),
        ...(resolvedFileName ? { 'content-disposition': fileNameToDisposition(resolvedFileName) } : {}),
        ...(meta ? { 'x-meta': toAsciiJson(meta) } : {}),
      };

      // lowercase keys, as the defaults have, so a user header replaces its default
      const userHeaders = init?.headers ? Object.fromEntries(new Headers(init.headers as HeadersInit).entries()) : {};

      requestInit = {
        method: httpMethod,
        ...init,
        headers: { ...defaultHeaders, ...userHeaders },
      };

      if (body instanceof FormData || body instanceof URLSearchParams || isBinary) {
        requestInit.body = body as BodyInit;
      } else if (typeof body === 'string') {
        requestInit.body = isJSONMediaType(resolvedContentType ?? '') ? JSON.stringify(body) : body;
      } else if (hasBody) {
        requestInit.body = JSON.stringify(body);
      }

      const abortController = new AbortController();

      // keep the internal controller for stream disposal but let a user-provided init.signal abort too
      requestInit.signal = init?.signal ? anySignal(abortController, init.signal) : abortController.signal;

      requestInit = prepareRequestInit ? await prepareRequestInit(requestInit, inputOptions) : requestInit;

      try {
        response = await fetch(endpoint, requestInit);
      } catch (e) {
        // an abort, an AbortError or the caller's own reason, is not a network failure
        if (requestInit.signal?.aborted) throw e;
        const message = String((e as Error)?.message ?? DEFAULT_ERROR_MESSAGE);
        // a URL the runtime can't parse, as one without an origin on the server, is in its message already
        throw asNetworkFailure(
          new HttpException(HttpStatus.NULL, message.includes(endpoint) ? message : `${message} ${endpoint}`, e)
        );
      }

      const mediaType = getMediaType(interpretAs ?? response.headers.get('content-type'));
      const isJSONLines = JSON_LINES_MEDIA_TYPES.includes(mediaType);

      // a HEAD answer or a 204 has no body to stream, whatever the content type says
      if (isJSONLines && response.body) {
        // route mid-stream errors to onError callbacks, which otherwise never see them
        respData = wrapStreamErrors(defaultStreamHandler({ response, abortController }), async (error) => {
          for (const cb of [...onErrorCallbacks]) {
            await cb(error as HttpException, inputOptions, { response, init: requestInit, respData, schema });
          }
        });
      } else if (isJSONLines || isJSONMediaType(mediaType)) {
        respData = await defaultHandler({ response, schema });
      } else if (response.status >= 400) {
        // a proxy's error page or a plain text error; a lower non-ok status comes from redirect: 'manual' or no-cors
        const text = await response.text().catch(() => '');
        // an error format reads a body that is no JSON too
        const { parseError } = defaultHandler as { parseError?: ParseError };
        const parsedError = parseError?.(text, response);
        if (parsedError) throw parsedError;
        throw new HttpException(response.status, text || response.statusText || DEFAULT_ERROR_MESSAGE);
      } else {
        respData = response;
      }

      respData = transformResponse
        ? await transformResponse(respData, inputOptions, { response, init: requestInit, schema })
        : respData;

      // a copy, so a callback that unsubscribes itself doesn't make the next one skip
      for (const cb of [...onSuccessCallbacks]) {
        await cb(respData, inputOptions, { response, init: requestInit, schema });
      }

      return [respData, response];
    } catch (error) {
      for (const cb of [...onErrorCallbacks]) {
        await cb(error as HttpException, inputOptions, { response, init: requestInit, respData, schema });
      }

      throw error;
    }
  };

  return Object.assign(newFetcher, {
    onSuccess(cb: CreateFetcherOnSuccess<T>) {
      onSuccessCallbacks.push(cb);
      return () => {
        const index = onSuccessCallbacks.indexOf(cb);
        if (index !== -1) onSuccessCallbacks.splice(index, 1);
      };
    },
    onError(cb: CreateFetcherOnError<T>) {
      onErrorCallbacks.push(cb);
      return () => {
        const index = onErrorCallbacks.indexOf(cb);
        if (index !== -1) onErrorCallbacks.splice(index, 1);
      };
    },
  });
}

/**
 * Default fetcher implementation for client requests.
 * @see https://vovk.dev/imports
 */
export const fetcher: CreatedFetcher<unknown> = createFetcher();
