import { readableStreamToAsyncIterable } from '../client/default-stream-handler.js';
import { getOwn } from '../core/get-served-handlers.js';
import { HttpException } from '../core/http-exception.js';
import { JSONLinesResponder } from '../core/json-lines-responder.js';
import { reattachMixinDefs } from '../openapi/openapi-to-vovk-schema/apply-components-schemas.js';
import type { VovkController, VovkHandlerSchema, VovkSegmentSchema } from '../types/core.js';
import type { VovkRequest } from '../types/request.js';
import type { StandardToolV0 } from '../types/standard-tool.js';
import type { ToModelOutputFn, VovkDerivedTool } from '../types/tools.js';
import type { CombinedSpec } from '../types/validation.js';
import {
  jsonSchemasObjectToSingleJSONSchemaOnlySpec,
  jsonSchemaToJSONSchemaOnlySpec,
} from '../validation/json-schema-only-spec.js';
import type { procedure } from '../validation/procedure.js';
import { validationSchemasObjectToSingleValidationSchema } from '../validation/validation-schemas-object-to-single-validation-schema.js';
import { markControllerTool, responseErrorMessage } from './to-model-error-message.js';
import { ToModelOutput } from './to-model-output.js';
import type { DefaultModelOutput } from './to-model-output-default.js';

type Handler = ((...args: unknown[]) => unknown) & {
  fn?: (input: unknown) => [unknown, Pick<VovkRequest, 'vovk'> | null];
  isRPC?: boolean;
  schema?: VovkHandlerSchema;
  _serverMeta?: Record<string, unknown>;
  segmentSchema?: VovkSegmentSchema;
  definition?: Parameters<typeof procedure>[0];
};

type CallerInput<TOutput, TFormattedOutput> = {
  handler: Handler;
  body: unknown;
  query: unknown;
  params: unknown;
  schema: VovkHandlerSchema | undefined;
  meta: Record<string, unknown> | undefined;
  serverMeta: Record<string, unknown> | undefined;
  handlerName: string;
  moduleName: string;
  toModelOutput: ToModelOutputFn<unknown, TOutput, TFormattedOutput>;
};

const MAX_TOOL_NAME_LENGTH = 64;

// FNV-1a, tells apart two names cut to the same prefix
const hashName = (name: string) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

// model APIs take a name of up to 64 characters from A-Z, a-z, 0-9, _ and -
const toToolName = (name: string) => {
  const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
  return safeName.length > MAX_TOOL_NAME_LENGTH
    ? `${safeName.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${hashName(name)}`
    : safeName;
};

// what the server streams as JSON Lines: any iterable object but an array, a Set or a sync generator included
function isStreamable(value: unknown): value is Iterable<unknown> | AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function' ||
      typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function')
  );
}

// a member a tool can run: an RPC method, or a procedure, which has fn
const isCallable = (handler: Handler | undefined) => !!handler?.isRPC || typeof handler?.fn === 'function';

// a controller keeps the schema of each member in its own record, as another controller may hold the same function
const getHandlerSchema = (module: object, handlerName: string, handler: Handler) =>
  getOwn(module as VovkController, '_handlers')?.[handlerName] ?? handler.schema;

// taken from where the schema is taken
const getServerMeta = (module: object, handlerName: string, handler: Handler) =>
  getOwn(module as VovkController, '_handlers')?.[handlerName]
    ? getOwn(module as VovkController, '_handlersMetadata')?.[handlerName]?.serverMeta
    : handler._serverMeta;

async function caller<TOutput, TFormattedOutput>(
  {
    handler,
    handlerName,
    body,
    query,
    params,
    meta,
    serverMeta,
    toModelOutput,
  }: CallerInput<TOutput, TFormattedOutput>,
  tool: StandardToolV0<unknown, TOutput, TFormattedOutput>
): Promise<[TFormattedOutput, Pick<VovkRequest, 'vovk'> | null, Error | null]> {
  try {
    let result: unknown;
    let req = null;
    if (handler.isRPC) {
      result = await handler({
        handler,
        body,
        query,
        params,
        // an OpenAPI mixin calls a third-party host, the app's meta stays home
        meta: handler.segmentSchema?.segmentType === 'mixin' ? undefined : meta,
      });
    } else if (handler.fn) {
      const { definition } = handler;
      [result, req] = await handler.fn({
        // the model made the input up: a part with no schema stays out, as nothing checks it
        body: definition?.body && body,
        query: definition?.query && query,
        params: definition?.params && params,
        // a member shared with a parent class has the parent's fn(), which doesn't know what this class adds
        meta: { ...meta, ...serverMeta },
        transform: (result: unknown, req: unknown) => [result, req],
      });
    } else {
      throw new Error(
        `Unable to call handler "${handlerName}". It's neither RPC nor controller method with "fn" interface.`
      );
    }

    // an error status fails the call, the formatter still gets the Response to show its body
    if (result instanceof Response && !result.ok) {
      const error = new HttpException(result.status, await responseErrorMessage(result.clone()));
      return [await toModelOutput(result as TOutput, tool, req), req, error];
    }

    // a responder streams the lines a client would read
    if (result instanceof JSONLinesResponder && result.readableStream) {
      result = readableStreamToAsyncIterable({ readableStream: result.readableStream });
    }

    // a streaming handler yields its items, collect them so the model sees data instead of an iterator
    if (isStreamable(result)) {
      const items: unknown[] = [];
      for await (const item of result) items.push(item);
      result = items;
    }

    return [await toModelOutput(result as TOutput, tool, req), req, null];
  } catch (e) {
    // report the error separately; the formatted output is an Error only from ToModelOutput.RAW, to be thrown
    return [await toModelOutput(e as Error, tool, null), null, e as Error];
  }
}

const makeTool = <TOutput, TFormattedOutput>({
  moduleName,
  handlerName,
  module,
  meta,
  toModelOutput,
  onExecute,
  onError,
}: {
  moduleName: string;
  handlerName: string;
  module: Record<string, Handler>;
  meta: Record<string, unknown> | undefined;
  toModelOutput: ToModelOutputFn<unknown, TOutput, TFormattedOutput>;
  onExecute: (
    result: unknown,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
  onError: (
    error: Error,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
}): VovkDerivedTool<TOutput, TFormattedOutput> => {
  if (!module) {
    throw new Error(`Module "${moduleName}" not found.`);
  }

  const handler = module[handlerName];
  if (!handler) {
    throw new Error(`Handler "${handlerName}" not found in module "${moduleName}".`);
  }
  const schema = getHandlerSchema(module, handlerName, handler);
  const serverMeta = getServerMeta(module, handlerName, handler);
  const { definition } = handler;

  const name = toToolName(schema?.operationObject?.['x-tool']?.name ?? `${moduleName}_${handlerName}`);

  const inputSchemas = Object.fromEntries(
    (['body', 'query', 'params'] as const).map((key) => [key, definition?.[key]]).filter(([, value]) => Boolean(value))
  ) as { body?: CombinedSpec; query?: CombinedSpec; params?: CombinedSpec };

  // prefer real Standard Schemas from `definition` (procedures); RPC modules only have JSON Schemas
  // in `schema.validation`, so wrap those (envelope-only validate, see json-schema-only-spec.ts)
  const inputSchema =
    Object.keys(inputSchemas).length > 0
      ? validationSchemasObjectToSingleValidationSchema(inputSchemas)
      : jsonSchemasObjectToSingleJSONSchemaOnlySpec({
          schemas: {
            body: schema?.validation?.body,
            query: schema?.validation?.query,
            params: schema?.validation?.params,
          },
        });
  const { segmentSchema } = handler;
  const output = schema?.validation?.output;
  const outputSchema =
    definition?.output ??
    (output
      ? // the output of a mixin refers to the components its segment keeps
        jsonSchemaToJSONSchemaOnlySpec(() => (segmentSchema && reattachMixinDefs(output, segmentSchema)) ?? output)
      : undefined);

  // the input is untrusted, as the model wrote it: the procedure validates it
  const execute = async (input: unknown): Promise<TFormattedOutput> => {
    // a tool without input may be called with nothing
    const fields = typeof input === 'object' && input !== null ? input : {};
    const body = 'body' in fields ? fields.body : undefined;
    const query = 'query' in fields ? fields.query : undefined;
    const params = 'params' in fields ? fields.params : undefined;

    const callerInput: CallerInput<TOutput, TFormattedOutput> = {
      schema,
      handler,
      body,
      query,
      params,
      meta,
      serverMeta,
      handlerName,
      moduleName,
      toModelOutput,
    };

    const [result, req, error] = await caller(callerInput, tool);
    if (error) {
      onError(error, tool, req);
      if (result instanceof Error) throw result;
    } else {
      onExecute(result, tool, req);
    }

    return result;
  };
  const tool: VovkDerivedTool<TOutput, TFormattedOutput> = {
    execute,
    name,
    inputSchema,
    outputSchema: outputSchema as StandardToolV0<unknown, TOutput, TFormattedOutput>['outputSchema'],
    title: schema?.operationObject?.['x-tool']?.title ?? schema?.operationObject?.summary,
    // static tool data from @operation.tool({ meta }), not the runtime `meta` handed to handlers
    meta: schema?.operationObject?.['x-tool']?.meta,
    // from the serverMeta of createDecorator, never in the schema
    serverMeta,
    description:
      schema?.operationObject?.['x-tool']?.description ??
      ([schema?.operationObject?.summary ?? '', schema?.operationObject?.description ?? '']
        .filter(Boolean)
        .join('\n') ||
        handlerName),
  };
  if (!handler.isRPC) markControllerTool(tool);

  return tool;
};

type DeriveToolsBaseOptions<TOutput = unknown, TFormattedOutput = unknown> = {
  modules: Record<string, object>;
  meta?: Record<string, unknown>;
  onExecute?: (
    result: unknown,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
  onError?: (
    error: Error,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
};

/**
 * Derives AI tools from controllers and RPC modules.
 * @see https://vovk.dev/tools
 * @example
 * ```ts
 * import { deriveTools, ToModelOutput } from 'vovk';
 * import { UserRPC } from '@/client';
 *
 * const tools = deriveTools({
 *   modules: { UserRPC },
 *   toModelOutput: ToModelOutput.MCP,
 *   onExecute: (result, tool) => {
 *     console.log(`Tool ${tool.name} executed successfully.`);
 *   },
 *   onError: (error, tool) => {
 *     console.error(`Tool ${tool.name} execution failed:`, error);
 *   },
 * });
 * ```
 */
export function deriveTools<TOutput = unknown, TFormattedOutput = DefaultModelOutput<TOutput>>(
  options: DeriveToolsBaseOptions & {
    toModelOutput?: never;
  }
): VovkDerivedTool<TOutput, TFormattedOutput>[];

export function deriveTools<TOutput = unknown, TFormattedOutput = unknown>(
  options: DeriveToolsBaseOptions & {
    toModelOutput: ToModelOutputFn<unknown, TOutput, TFormattedOutput>;
  }
): VovkDerivedTool<TOutput, TFormattedOutput>[];

export function deriveTools<TOutput = unknown, TFormattedOutput = unknown>(options: {
  modules: Record<string, object>;
  meta?: Record<string, unknown>;
  toModelOutput?: ToModelOutputFn<unknown, TOutput, TFormattedOutput>;
  onExecute?: (
    result: unknown,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
  onError?: (
    error: Error,
    tool: StandardToolV0<unknown, TOutput, TFormattedOutput>,
    req: Pick<VovkRequest, 'vovk'> | null
  ) => void;
}): VovkDerivedTool<TOutput, TFormattedOutput>[] {
  const {
    modules,
    meta,
    toModelOutput = ToModelOutput.DEFAULT as ToModelOutputFn<unknown, TOutput, TFormattedOutput>,
    onExecute = (result) => result,
    onError = () => {},
  } = options;

  // tool name to the module and handler it came from
  const sources = new Map<string, string>();

  return Object.entries(
    (modules as Record<string, Record<string, Handler & { schema?: VovkHandlerSchema }>>) ?? {}
  ).flatMap(([moduleName, module]) => {
    return Object.entries(module ?? {})
      .filter(([handlerName, handler]) => {
        if (!isCallable(handler)) return false;
        const operationObject = getHandlerSchema(module, handlerName, handler)?.operationObject;
        return !!operationObject && !operationObject['x-tool']?.hidden;
      })
      .map(([handlerName]) => {
        const tool = makeTool<TOutput, TFormattedOutput>({
          moduleName,
          handlerName,
          module,
          meta,
          toModelOutput,
          onExecute,
          onError,
        });
        const source = `${moduleName}.${handlerName}`;
        const taken = sources.get(tool.name);
        if (taken) {
          throw new Error(
            `Tool name "${tool.name}" is derived for both ${taken} and ${source}. Set another one with x-tool.name.`
          );
        }
        sources.set(tool.name, source);
        return tool;
      });
  });
}
