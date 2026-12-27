import { HttpException } from '../core/http-exception.js';
import type { VovkHandlerSchema } from '../types/core.js';
import type { KnownAny } from '../types/utils.js';

export const DEFAULT_ERROR_MESSAGE = 'Unknown error at defaultHandler';

const getNestedValue = (obj: Record<string, KnownAny>, path: string): unknown => {
  return path.split('.').reduce((o, key) => (o && typeof o === 'object' ? o[key] : undefined), obj);
};

export type ParseError = (body: KnownAny, response: Response) => unknown;

export const defaultHandler = async ({
  response,
  schema,
  parseError,
}: {
  response: Response;
  schema: VovkHandlerSchema;
  // the parse function of an error format, it makes the error of a response that is not ok
  parseError?: ParseError;
}) => {
  let result: unknown;
  let text = '';

  try {
    // HEAD answers, 204, 205 and 304 have no body, and one sent chunked may have no bytes and no length either
    text = response.body === null ? '' : await response.text();
    result = text === '' ? null : JSON.parse(text);
  } catch (e) {
    // an error format reads a body that is no JSON as text
    if (!response.ok && parseError) throw toParsedError(parseError(text, response), response);
    throw new HttpException(response.status, (e as Error)?.message ?? DEFAULT_ERROR_MESSAGE);
  }

  if (!response.ok) {
    if (parseError) throw toParsedError(parseError(result, response), response);
    const errorKey =
      schema.operationObject && 'x-errorMessageKey' in schema.operationObject
        ? (schema.operationObject['x-errorMessageKey'] as string)
        : 'message';
    const errorResponse = (result ?? {}) as Record<string, unknown>;
    // a problem details document (RFC 9457) has no message, its detail or title says what went wrong
    const messages = [getNestedValue(errorResponse, errorKey), errorResponse.detail, errorResponse.title];
    // another API may hold a list there: strings, as NestJS's ValidationPipe, or objects, as FastAPI's detail
    const found =
      messages.find((value) => typeof value === 'string') ??
      messages.find((value) => value !== undefined && value !== null);
    const isText =
      typeof found === 'string' ||
      (Array.isArray(found) && found.length > 0 && found.every((item) => typeof item === 'string'));
    const message = isText ? [found].flat().join(', ') : JSON.stringify(found);
    throw new HttpException(
      response.status,
      (message as string | undefined) ?? DEFAULT_ERROR_MESSAGE,
      errorResponse.cause ?? JSON.stringify(result)
    );
  }

  return result;
};

// a parse function that returns nothing to throw still fails the call
export const toParsedError = (parsed: unknown, response: Response) =>
  parsed ?? new HttpException(response.status, DEFAULT_ERROR_MESSAGE);
