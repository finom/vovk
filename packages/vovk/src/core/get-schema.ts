import type {
  VovkController,
  VovkControllerSchema,
  VovkErrorFormat,
  VovkHandlerSchema,
  VovkSegmentSchema,
} from '../types/core.js';
import { VovkSchemaIdEnum } from '../types/enums.js';
import type { VovkJSONSchemaBase } from '../types/json-schema.js';
import type { StaticClass } from '../types/utils.js';
import { toSegmentLayers } from './create-decorator.js';
import { getServedHandlers } from './get-served-handlers.js';

// the body's JSON Schema is built here only for its content types, and one that can't be built gives none
const getBodyContentType = (validation: VovkHandlerSchema['validation']) => {
  try {
    return validation?.body?.['x-contentType'];
  } catch {
    return undefined;
  }
};

export async function getControllerSchema(
  controller: VovkController,
  rpcModuleName: string,
  exposeValidation: boolean,
  servedHandlers: VovkControllerSchema['handlers']
) {
  // hidden validation keeps the declared content types, the clients encode a body by them
  const handlers = exposeValidation
    ? servedHandlers
    : Object.fromEntries(
        Object.entries(servedHandlers).map(([key, { validation, ...value }]) => {
          const contentType = getBodyContentType(validation);
          return [key, contentType ? { ...value, validation: { body: { 'x-contentType': contentType } } } : value];
        })
      );

  return {
    rpcModuleName,
    originalControllerName: controller.name,
    prefix: controller._prefix ?? '',
    handlers,
  };
}

const VOVK_ERROR_REF = '#/components/schemas/VovkErrorResponse';

// the error responses that @operation.error documents in the default shape take the body schema of the error format
function withErrorSchema(handlers: VovkControllerSchema['handlers'], errorSchema: VovkJSONSchemaBase) {
  return Object.fromEntries(
    Object.entries(handlers).map(([key, handler]) => {
      const responses = handler.operationObject?.responses as
        | Record<string, { content?: Record<string, { schema?: { allOf?: { $ref?: string }[] } }> }>
        | undefined;
      if (!responses) return [key, handler];
      let isChanged = false;
      const described = Object.fromEntries(
        Object.entries(responses).map(([status, response]) => {
          const json = response?.content?.['application/json'];
          if (json?.schema?.allOf?.[0]?.$ref !== VOVK_ERROR_REF) return [status, response];
          isChanged = true;
          return [
            status,
            { ...response, content: { ...response.content, 'application/json': { ...json, schema: errorSchema } } },
          ];
        })
      );
      return [
        key,
        isChanged ? { ...handler, operationObject: { ...handler.operationObject, responses: described } } : handler,
      ];
    })
  ) as VovkControllerSchema['handlers'];
}

export async function getSchema(options: {
  emitSchema?: boolean;
  segmentName?: string;
  controllers: Record<string, StaticClass>;
  exposeValidation?: boolean;
  decorators?: unknown[];
  errorFormat?: Pick<VovkErrorFormat, 'schema'>;
}) {
  const exposeValidation = options?.exposeValidation ?? true;
  const emitSchema = options.emitSchema ?? true;
  const schema: VovkSegmentSchema = {
    $schema: VovkSchemaIdEnum.SEGMENT,
    emitSchema,
    segmentName: options.segmentName ?? '',
    segmentType: 'segment',
    controllers: {},
  };

  if (!emitSchema) return schema;

  const controllerEntries = Object.entries(options.controllers ?? {}) as [string, VovkController][];
  const controllers = new Set(controllerEntries.map(([, controller]) => controller));
  const segmentLayers = toSegmentLayers(options.decorators);
  for (const [rpcModuleName, controller] of controllerEntries) {
    const { handlers } = getServedHandlers(controller, controllers, segmentLayers);
    const errorSchema = options.errorFormat?.schema;
    schema.controllers[rpcModuleName] = await getControllerSchema(
      controller,
      rpcModuleName,
      exposeValidation,
      errorSchema ? withErrorSchema(handlers, errorSchema) : handlers
    );
  }

  return schema;
}
