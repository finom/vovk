import { HttpException, type HttpStatus, type VovkErrorFormat } from 'vovk';

// an error with a code of the app, thrown on the server and caught as the same class on the client
export class ApiError extends HttpException {
  code: string;

  constructor(statusCode: HttpStatus, code: string, message: string, cause?: unknown) {
    super(statusCode, message, cause);
    this.code = code;
  }
}

type ErrorBody = { error: { code: string; message: string; details?: unknown } };

export const errorFormat = {
  format: (error) => ({
    error: {
      code: error instanceof ApiError ? error.code : `HTTP_${error.statusCode}`,
      message: error.message,
      ...(error.cause === undefined ? {} : { details: error.cause }),
    },
  }),
  parse: ({ error }, response) => new ApiError(response.status, error.code, error.message, error.details),
  schema: {
    type: 'object',
    required: ['error'],
    properties: {
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
      },
    },
  },
} satisfies VovkErrorFormat<ErrorBody>;
