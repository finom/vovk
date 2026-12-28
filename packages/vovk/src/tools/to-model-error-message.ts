import { isHttpException, isNetworkFailure } from '../core/http-exception.js';
import { HttpStatus } from '../types/enums.js';

const controllerTools = new WeakSet<object>();

/** Marks a tool that runs a procedure of a controller, not a call of an RPC module */
export const markControllerTool = (tool: object) => controllerTools.add(tool);

// status 0 is a call the client made that got no response. In a controller it is a nested call, internal as on the
// HTTP path; the tool of an RPC module tells the model what the client found wrong with the input
const isInternal = (error: Error, tool: object) =>
  !isHttpException(error) ||
  isNetworkFailure(error) ||
  (error.statusCode === HttpStatus.NULL && controllerTools.has(tool));

// as on the HTTP path, an error other than an HttpException is internal: in production the model gets a generic one
export function toModelErrorMessage(error: Error, tool: object): string {
  // tools also run in the browser, where `process` can be missing
  if (isInternal(error, tool) && typeof process !== 'undefined' && process.env.NODE_ENV === 'production') {
    console.error('[[v]] Unhandled error in a Vovk tool:', error);
    return 'Internal server error';
  }
  return error.message;
}

const parseJSON = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// a JSON body's message, detail or title, else the body text
export async function responseErrorMessage(response: Response): Promise<string> {
  const text = await response.text();
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    const body = parseJSON(text) as { message?: unknown; detail?: unknown; title?: unknown } | null;
    const message = body?.message ?? body?.detail ?? body?.title;
    if (typeof message === 'string') return message;
  }
  return text || `Request failed with status ${response.status}`;
}
