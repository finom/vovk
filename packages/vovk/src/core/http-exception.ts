import type { VovkErrorResponse } from '../types/core.js';
import { HttpStatus } from '../types/enums.js';

// Symbol.for, so an exception from another copy of the package carries the same brand
const HTTP_EXCEPTION_BRAND = Symbol.for('vovk.HttpException');
// an error format gets it in place of the error's cause, as a validation error's trimmed issues
const RESPONSE_CAUSE = Symbol.for('vovk.responseCause');
// the client marks the error of a request that got no response, whose message holds the URL
const NETWORK_FAILURE = Symbol.for('vovk.networkFailure');

export function asNetworkFailure<T extends Error>(error: T): T {
  Object.defineProperty(error, NETWORK_FAILURE, { value: true });
  return error;
}

export const isNetworkFailure = (error: Error) => NETWORK_FAILURE in error;

export function withResponseCause<T extends Error>(error: T, cause: unknown): T {
  Object.defineProperty(error, RESPONSE_CAUSE, { value: cause });
  return error;
}

export function getResponseCause(error: unknown): unknown {
  if (typeof error === 'object' && error !== null && RESPONSE_CAUSE in error) {
    return (error as Record<symbol, unknown>)[RESPONSE_CAUSE];
  }
  return (error as { cause?: unknown } | null | undefined)?.cause;
}

/**
 * HTTP exception with a status code and message.
 * @example
 * ```ts
 * throw new HttpException(HttpStatus.BAD_REQUEST, 'Invalid request data');
 * ```
 */
export class HttpException extends Error {
  statusCode: HttpStatus;

  message: string;

  /** For the server: `onError`, logs and `errorFormat.format`. A response carries it only if the error format adds it */
  cause?: unknown;

  constructor(statusCode: HttpStatus, message: string, cause?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.message = message;
    this.cause = cause;
  }

  toJSON(): VovkErrorResponse {
    return {
      isError: true,
      statusCode: this.statusCode,
      message: this.message,
    };
  }
}

Object.defineProperty(HttpException.prototype, HTTP_EXCEPTION_BRAND, { value: true });

// any other error is internal, even one with a numeric statusCode, such as a third-party SDK error
export function isHttpException(error: unknown): error is HttpException {
  return (
    error instanceof HttpException ||
    (typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[HTTP_EXCEPTION_BRAND] === true)
  );
}

// Response takes an integer status from 200 to 599; an error with any other status, as "400" or 999, answers 500
export function toResponseStatus(statusCode: unknown): HttpStatus {
  return Number.isInteger(statusCode) && (statusCode as number) >= 200 && (statusCode as number) <= 599
    ? (statusCode as HttpStatus)
    : HttpStatus.INTERNAL_SERVER_ERROR;
}
