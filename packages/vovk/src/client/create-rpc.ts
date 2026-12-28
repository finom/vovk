import { HttpException } from '../core/http-exception.js';
import type { ClientMethod, VovkFetcher, VovkFetcherOptions, VovkRPCModule } from '../types/client.js';
import type { ControllerStaticMethod, VovkErrorFormat, VovkHandlerSchema, VovkSchema } from '../types/core.js';
import { type HttpMethod, HttpStatus } from '../types/enums.js';
import type { VovkControllerParams } from '../types/inference.js';
import type { VovkRequest } from '../types/request.js';
import type { KnownAny } from '../types/utils.js';
import type { CombinedSpec, VovkValidateOnClient } from '../types/validation.js';
import { deepExtend } from '../utils/deep-extend.js';
import { defaultHandler } from './default-handler.js';
import { defaultStreamHandler } from './default-stream-handler.js';
import { fetcher as defaultFetcher } from './fetcher.js';
import { encodeURIComponentWellFormed, serializeQuery } from './serialize-query.js';
import { fromJSON, getStyledSerializers } from './serialize-styled.js';
import { takesNullBody } from './takes-null-body.js';

export type { CombinedSpec, VovkErrorFormat, VovkHandlerSchema, VovkRequest, VovkRPCModule, VovkValidateOnClient };

const trimPath = (path: string) => path.trim().replace(/^\/|\/$/g, '');

// "", "." and ".." would drop or climb a path segment and so reach another route; the value is encoded, so a literal
// "%2e" is sent as "%252e" and stays one segment
const isUnsafeSegment = (value: string) => value === '' || value === '.' || value === '..';

const getHandlerPath = <T extends ControllerStaticMethod>(endpoint: string, params?: VovkControllerParams<T>) => {
  let result = endpoint;
  for (const [key, given] of Object.entries(params ?? {})) {
    const placeholder = `{${key}}`;
    // as in the query, a Date is written as its ISO string, an invalid one as nothing
    const value = fromJSON(given);
    // a missing value keeps its placeholder, which the fetcher reports
    if (!result.includes(placeholder) || value === undefined || value === null) continue;
    const segment = String(value);
    if (isUnsafeSegment(segment)) {
      throw new HttpException(
        HttpStatus.NULL,
        `Param "${key}" can't be empty, "." or "..", got ${JSON.stringify(segment)} in ${endpoint}`,
        { params }
      );
    }
    // encode so a value stays one path segment, the callback form also keeps $& from being a replacement pattern
    result = result.replaceAll(placeholder, () => encodeURIComponentWellFormed(segment));
  }
  return result;
};

const FORM_CONTENT_TYPES = ['multipart/form-data', 'application/x-www-form-urlencoded'];

// a form field is text or a file: null and undefined are left out, a Date is sent as ISO and other objects as JSON
const toFormValue = (value: unknown): string | Blob | null => {
  if (value === undefined || value === null) return null;
  if (value instanceof Blob) return value;
  if (value instanceof Date) return value.toJSON();
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
};

const isFormSource = (body: unknown): body is Record<string, unknown> =>
  typeof body === 'object' &&
  body !== null &&
  !(body instanceof FormData || body instanceof URLSearchParams || body instanceof Blob);

const isJSONContentType = (type: string) => type === 'application/json' || type.endsWith('+json');

// a form field holds a file, JSON can't
const holdsBlob = (source: Record<string, unknown>) =>
  Object.values(source).some((value) => [value].flat().some((item) => item instanceof Blob));

// urlencoded when the procedure takes no multipart, since then the server answers multipart with 415
const toFormBody = (
  source: Record<string, unknown>,
  contentTypes: string[],
  // a style applies to an urlencoded body only, as OpenAPI defines
  appendStyledField?: (form: URLSearchParams, key: string, value: unknown) => boolean
) => {
  const form = contentTypes.includes('multipart/form-data') ? new FormData() : new URLSearchParams();
  for (const [key, value] of Object.entries(source)) {
    if (form instanceof URLSearchParams && appendStyledField?.(form, key, value)) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const formValue = toFormValue(item);
      if (formValue === null) continue;
      if (form instanceof FormData) form.append(key, formValue);
      else form.append(key, String(formValue));
    }
  }
  return form;
};

// a FormData without files goes urlencoded, as an object does, when the procedure takes no multipart
const toURLEncodedForm = (form: FormData, contentTypes: string[]) =>
  contentTypes.includes('application/x-www-form-urlencoded') &&
  !contentTypes.includes('multipart/form-data') &&
  !Array.from(form.values()).some((value) => value instanceof Blob)
    ? new URLSearchParams(Array.from(form.entries()) as [string, string][])
    : form;

// a module promise, as from import('vovk-ajv'), gives its validateOnClient export
const resolveValidateOnClient = async <OPTS>(
  validateOnClient: VovkValidateOnClient<OPTS> | Promise<{ validateOnClient: VovkValidateOnClient<OPTS> }> | undefined
): Promise<VovkValidateOnClient<OPTS> | undefined> =>
  validateOnClient instanceof Promise ? (await validateOnClient)?.validateOnClient : validateOnClient;

// a module promise, as from import('./error-format'), gives its errorFormat export
const resolveErrorFormat = async (
  errorFormat: Pick<VovkErrorFormat, 'parse'> | Promise<{ errorFormat: Pick<VovkErrorFormat, 'parse'> }> | undefined
) => (errorFormat instanceof Promise ? (await errorFormat)?.errorFormat : errorFormat);

// deep merge, as per-call options and chained defaults merge; the headers of every layer, an object, a Headers
// instance or entries, merge by name with the later layer winning
const mergeOptions = <T>(...layers: unknown[]): T => {
  const merged = deepExtend({}, ...layers) as T & { init?: RequestInit };
  const headerLayers = layers.map((layer) => (layer as { init?: RequestInit } | undefined)?.init?.headers);
  if (!headerLayers.some(Boolean)) return merged;
  const headers = new Headers();
  for (const layer of headerLayers) {
    for (const [key, value] of new Headers(layer)) headers.set(key, value);
  }
  merged.init = { ...merged.init, headers: Object.fromEntries(headers.entries()) };
  return merged;
};

/**
 * Creates a client-side RPC module for interacting with server-side controllers.
 * @see https://vovk.dev/typescript
 */
export const createRPC = <T, OPTS extends Record<string, KnownAny> = VovkFetcherOptions<unknown>>(
  givenSchema: unknown,
  segmentName: string,
  rpcModuleName: string,
  givenFetcher?: VovkFetcher<OPTS> | Promise<{ fetcher: VovkFetcher<OPTS> }>,
  options?: VovkFetcherOptions<OPTS> & { segmentNameOverride?: string }
): VovkRPCModule<T, OPTS> => {
  const schema = givenSchema as VovkSchema; // fixes incompatibilities with JSON module
  const segmentNamePath = options?.segmentNameOverride ?? segmentName;
  const segmentSchema = schema.segments[segmentName];
  if (!segmentSchema)
    throw new Error(`Unable to create RPC module. Segment schema is missing for segment "${segmentName}".`);
  let controllerSchema = schema.segments[segmentName]?.controllers[rpcModuleName];
  const client = {} as VovkRPCModule<T, OPTS>;
  if (!controllerSchema) {
    console.warn(
      `[[v]] Unable to create RPC module. Controller schema is missing for module "${rpcModuleName}" from segment "${segmentName}". Assuming that schema is not ready yet and a segment is importing an uncompiled RPC module.`
    );

    controllerSchema = {
      rpcModuleName,
      prefix: '',
      handlers: {},
    };
  }
  const controllerPrefix = trimPath(controllerSchema.prefix ?? '');

  const forceApiRoot = segmentSchema.forceApiRoot;
  const configRootEntry = schema.meta?.config?.rootEntry;
  // an empty rootEntry serves the API from the root of the origin
  const originalApiRoot =
    forceApiRoot ?? options?.apiRoot ?? (typeof configRootEntry === 'string' ? `/${configRootEntry}` : '/api');

  for (const [staticMethodName, handlerSchema] of Object.entries(controllerSchema.handlers ?? {})) {
    const { path, httpMethod, validation } = handlerSchema;
    // an OpenAPI mixin sends its query and form body in the styles its document declares
    const styled = getStyledSerializers(handlerSchema);
    const getURL = ({ apiRoot, params, query }: { apiRoot?: string; params?: unknown; query?: unknown } = {}) => {
      // an operation of an OpenAPI mixin may have a server of its own
      apiRoot = apiRoot ?? (handlerSchema.misc?.apiRoot as string | undefined) ?? originalApiRoot;
      // a root without a host is a path on the current origin, so "api" must not become the protocol-relative "//api"
      const hasHost = /^([a-z][a-z\d+.-]*:)?\/\//i.test(apiRoot);
      const endpoint = [
        apiRoot,
        forceApiRoot ? '' : segmentNamePath,
        getHandlerPath([controllerPrefix, path].filter(Boolean).join('/'), params),
      ]
        .filter(Boolean)
        .join('/')
        .replace(/([^:])\/+/g, '$1/'); // replace // by / but not for protocols (http://, https://)
      // the query goes after the joined path, so a handler at the segment root gets no trailing slash
      const queryStr = query ? (styled?.serializeQuery ?? serializeQuery)(query as Record<string, unknown>) : '';
      const url = hasHost ? endpoint : `/${endpoint.replace(/^\/+/, '')}`;
      return queryStr ? `${url}?${queryStr}` : url;
    };

    const handler = (async (
      input: {
        body?: unknown;
        query?: unknown;
        params?: unknown;
        meta?: unknown;
        validateOnClient?: VovkValidateOnClient<OPTS> | Promise<{ validateOnClient: VovkValidateOnClient<OPTS> }>;
        transform?: (respData: unknown, resp: Response) => unknown;
        fetcher?: VovkFetcher<OPTS>;
      } & OPTS = {} as OPTS
    ) => {
      const optionsResolvedValidateOnClient = await resolveValidateOnClient(options?.validateOnClient);
      const inputResolvedValidateOnClient = await resolveValidateOnClient(input.validateOnClient);
      const errorFormat = await resolveErrorFormat(input.errorFormat ?? options?.errorFormat);
      const parseError = typeof errorFormat?.parse === 'function' ? errorFormat.parse : undefined;
      const fetcher =
        input.fetcher ??
        (givenFetcher instanceof Promise
          ? (await givenFetcher).fetcher
          : (givenFetcher ?? (defaultFetcher as unknown as VovkFetcher<OPTS>)));

      const contentTypes: string[] = validation?.body?.['x-contentType'] ?? [];
      // null is no body, as undefined is, unless the body schema takes null; the validator sees the same
      const givenBody = input.body === null && !takesNullBody(validation?.body) ? undefined : input.body;
      // an object goes out as a form only when JSON can't carry it: no JSON declared, or a file inside;
      // it's validated as the object, so numbers and arrays keep their types
      const formSource =
        contentTypes.some((type) => FORM_CONTENT_TYPES.includes(type)) &&
        isFormSource(givenBody) &&
        (!contentTypes.some(isJSONContentType) || holdsBlob(givenBody))
          ? givenBody
          : null;
      const body = formSource
        ? toFormBody(formSource, contentTypes, styled?.appendFormField)
        : givenBody instanceof FormData
          ? toURLEncodedForm(givenBody, contentTypes)
          : givenBody;

      const validate: Parameters<typeof fetcher>[0]['validate'] = async (
        validationInput,
        {
          endpoint,
        }: {
          endpoint: string;
        }
      ) => {
        const validateOnClient = inputResolvedValidateOnClient ?? optionsResolvedValidateOnClient;
        if (validateOnClient && validation) {
          if (typeof validateOnClient !== 'function') {
            throw new Error('validateOnClient must be a function');
          }
          const validatesFormSource = formSource !== null && validationInput.body === body;
          const toValidate = validatesFormSource ? { ...validationInput, body: formSource } : { ...validationInput };
          const validated =
            (await validateOnClient(toValidate, validation, { fullSchema: schema, endpoint })) ?? toValidate;
          return validatesFormSource && isFormSource(validated.body)
            ? { ...validated, body: toFormBody(validated.body, contentTypes, styled?.appendFormField) }
            : validated;
        }

        return validationInput;
      };

      const internalOptions: Parameters<typeof fetcher>[0] = {
        name: staticMethodName,
        httpMethod: httpMethod as HttpMethod,
        getURL,
        validate,
        // an error format reads the error responses; parseError is there for a fetcher that reads one itself
        defaultHandler: parseError
          ? Object.assign(
              ((handlerInput) => defaultHandler({ ...handlerInput, parseError })) as typeof defaultHandler,
              { parseError }
            )
          : defaultHandler,
        defaultStreamHandler: parseError
          ? (handlerInput) => defaultStreamHandler({ ...handlerInput, parseError })
          : defaultStreamHandler,
        schema: handlerSchema,
      };

      const internalInput = {
        ...mergeOptions<OPTS>(
          options,
          {
            validateOnClient: optionsResolvedValidateOnClient,
            errorFormat: await resolveErrorFormat(options?.errorFormat),
          },
          input
        ),
        // undefined is no body; null is left only for a body schema that takes it
        body,
        query: input.query ?? {},
        params: input.params ?? {},
      };

      if (!fetcher) throw new Error('Fetcher is not provided');

      const [respData, resp] = await fetcher(internalOptions, internalInput);

      return input.transform ? input.transform(respData, resp) : respData;
    }) as ClientMethod<KnownAny, KnownAny, KnownAny>;

    // TODO: make these read-only
    handler.schema = handlerSchema;
    handler.controllerSchema = controllerSchema;
    handler.segmentSchema = segmentSchema;
    handler.fullSchema = schema;
    handler.isRPC = true;
    handler.apiRoot = originalApiRoot;
    handler.getURL = getURL;
    handler.queryKey = (key?: unknown[]) => [
      handler.segmentSchema.segmentName,
      handler.controllerSchema.prefix ?? '',
      handler.controllerSchema.rpcModuleName,
      handler.schema.path,
      handler.schema.httpMethod,
      ...(key ?? []),
    ];

    // @ts-expect-error TODO
    client[staticMethodName] = handler;
  }

  Object.defineProperty(client, 'withDefaults', {
    value: (newOptions?: VovkFetcherOptions<OPTS>) => {
      // merged as per-call options are, so chained defaults don't clobber nested keys
      return createRPC<T, OPTS>(
        schema,
        segmentName,
        rpcModuleName,
        givenFetcher,
        mergeOptions<VovkFetcherOptions<OPTS>>(options, newOptions)
      );
    },
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return client;
};
