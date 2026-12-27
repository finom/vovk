import type { OpenAPIObject } from 'openapi3-ts/oas31';
import type { HttpException } from '../core/http-exception.js';
import type { Responder } from '../core/json-lines-responder.js';
import type { VovkPackageJson, VovkStrictConfig } from './config.js';
import type { HttpStatus, VovkSchemaIdEnum } from './enums.js';
import type { VovkJSONSchemaBase } from './json-schema.js';
import type { VovkOperationObject } from './operation.js';
import type { VovkRequest } from './request.js';
import type { KnownAny, RequireFields, StaticClass } from './utils.js';

/**
 * Schema for an individual handler, available as MyRPC.myHandler.schema and MyController.myHandler.schema
 */
export type VovkHandlerSchema = {
  path: string;
  httpMethod: string; // HttpMethod type makes JSON incompatible with VovkHandlerSchema type
  validation?: {
    query?: VovkJSONSchemaBase;
    body?: VovkJSONSchemaBase;
    params?: VovkJSONSchemaBase;
    output?: VovkJSONSchemaBase;
    iteration?: VovkJSONSchemaBase;
  };
  operationObject?: VovkOperationObject;
  // the status option of the HTTP decorator, when it is set
  status?: number;
  misc?: Record<string, unknown>;
};

/**
 * Represents the schema of a controller
 */
export type VovkControllerSchema = {
  rpcModuleName: string;
  originalControllerName?: string;
  prefix?: string;
  forceApiRoot?: string;
  handlers: { [key: string]: VovkHandlerSchema };
};

/**
 * Represents the schema of a segment
 */
export type VovkSegmentSchema = {
  $schema: typeof VovkSchemaIdEnum.SEGMENT | (string & {});
  emitSchema: boolean;
  segmentName: string;
  segmentType: 'segment' | 'mixin' | (string & {});
  forceApiRoot?: string;
  controllers: { [key: string]: VovkControllerSchema };
  meta?: {
    openAPIObject?: Partial<Omit<OpenAPIObject, 'paths'>>;
    package?: VovkPackageJson;
  };
};

/**
 * Represents the meta schema
 */
export type VovkMetaSchema = {
  $schema: typeof VovkSchemaIdEnum.META | (string & {});
  config: RequireFields<Partial<VovkStrictConfig>, '$schema'>;
  openAPIObject?: Partial<OpenAPIObject>;
};

/**
 * Represents the full schema of composed client or a segment in segmented client.
 * @see https://vovk.dev/schema
 */
export type VovkSchema = {
  $schema: typeof VovkSchemaIdEnum.SCHEMA | (string & {});
  segments: { [key: string]: VovkSegmentSchema };
  meta?: VovkMetaSchema;
};

/**
 * The shape of error responses
 */
export type VovkErrorResponse = {
  // sent only by an error format that adds it
  cause?: unknown;
  statusCode: HttpStatus;
  message: string;
  isError: true;
};

/**
 * Another shape for error responses, given to initSegment and, through the `errorFormat` import of the config, to the
 * client: `format` writes an error on the server, `parse` reads it back on the client.
 * @see https://vovk.dev/response#error-format
 */
export type VovkErrorFormat<TBody = KnownAny> = {
  /** Server: the body of the response for an error, sent with the error's status, or a whole Response */
  format: (error: HttpException, req: VovkRequest) => TBody | Response | Promise<TBody | Response>;
  /** Client: the error to throw for a response that is not ok; the body is the parsed JSON, or the text if it's none */
  parse: (body: TBody, response: Response) => unknown;
  /** JSON Schema of the body, for the error responses in OpenAPI */
  schema?: VovkJSONSchemaBase;
};

export type StreamAbortMessage = {
  isError: true;
  reason: KnownAny;
  // set when the stream ends with an HttpException
  statusCode?: HttpStatus;
};

export type VovkControllerInternal = {
  _segmentName: string;
  _rpcModuleName?: VovkControllerSchema['rpcModuleName'];
  _prefix?: string;
  _handlers: VovkControllerSchema['handlers'];
  // server only, never a part of the schema
  _handlersMetadata?: Record<string, { staticParams?: Record<string, string>[]; serverMeta?: Record<string, unknown> }>;
  _onError?: (err: Error, req: VovkRequest) => void | Promise<void>;
  _onSuccess?: (resp: unknown, req: VovkRequest) => void | Promise<void>;
  _onBefore?: (req: VovkRequest) => void | Promise<void>;
};

export type VovkController = StaticClass &
  VovkControllerInternal & {
    [key: string]: unknown;
  };

export type DecoratorOptions = {
  /**
   * The status of the response when the handler returns data. 201 for POST and 200 for the other methods by default.
   * A returned Response keeps its own status.
   */
  status?: number;
  cors?: boolean;
  headers?: Record<string, string>;
  staticParams?: Record<string, string>[];
  before?: (this: VovkController, req: VovkRequest) => unknown;
};

export type RouteHandler = ((
  req: VovkRequest,
  params: Record<string, string>
) => Response | Promise<Response> | Responder | Promise<Responder> | Iterable<unknown> | AsyncIterable<unknown>) & {
  _options?: DecoratorOptions;
  // the maxBodySize option of the procedure
  _maxBodySize?: number;
  // the content types the procedure declares
  _contentType?: string[];
  // the class whose HTTP decorator made the route, and its member
  _controller?: VovkController;
  _propertyKey?: string;
};

export type ControllerStaticMethod<
  REQ extends VovkRequest = VovkRequest,
  TParams extends { [key: string]: string } = KnownAny,
> = ((req: REQ, params: TParams) => unknown) & {
  _controller?: VovkController;
};

export type VovkValidationType = 'body' | 'query' | 'params' | 'output' | 'iteration' | 'tool-input';
