import { HttpException } from '../core/http-exception.js';
import { HttpStatus } from '../types/enums.js';

const buffered = new WeakMap<Request, Promise<Request>>();

// the maxBodySize of a request, in bytes
const bodyLimits = new WeakMap<Request, number>();

const bodyTooLarge = (maxBodySize: number) =>
  new HttpException(HttpStatus.PAYLOAD_TOO_LARGE, `The request body is larger than ${maxBodySize} bytes`);

/** Sets the limit bufferBody() reads the body with, and refuses at once a body whose Content-Length is over it */
export function limitBody(req: Request, maxBodySize: number, contentLength: string | null | undefined) {
  if (Number(contentLength) > maxBodySize) throw bodyTooLarge(maxBodySize);
  bodyLimits.set(req, maxBodySize);
}

// req.blob() that stops reading once the body is over the limit: a chunked body has no Content-Length
async function readLimitedBody(req: Request, maxBodySize: number): Promise<Blob> {
  // no body to count, or one read before, which blob() refuses
  if (!req.body || req.bodyUsed) return req.blob();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = req.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBodySize) {
      // not cancel(): undici goes on adding the chunks of a FormData to its stream, which throws once it is cancelled
      reader.releaseLock();
      throw bodyTooLarge(maxBodySize);
    }
    chunks.push(value);
  }
  return new Blob(chunks, { type: req.headers?.get('content-type') ?? '' });
}

// reads the body once and makes every body method replay it, so each reader gets it; req.clone() works after,
// new Request(req) doesn't: it takes the request's own body, which is read
export function bufferBody<T extends Request>(req: T): Promise<T> {
  let promise = buffered.get(req);
  if (!promise) {
    promise = replayBody(req);
    buffered.set(req, promise);
  }
  return promise as Promise<T>;
}

async function replayBody<T extends Request>(req: T): Promise<T> {
  const hasBody = req.body !== null;
  const maxBodySize = bodyLimits.get(req);
  const blob = await (maxBodySize === undefined ? req.blob() : readLimitedBody(req, maxBodySize));
  const contentType = req.headers?.get('content-type');
  // a Response parses the copy as the request would, form boundary and charset included
  const replay = () => new Response(blob, contentType ? { headers: { 'content-type': contentType } } : undefined);

  Object.defineProperty(req, 'bodyUsed', {
    get: () => false,
    configurable: true,
  });

  Object.defineProperty(req, 'body', {
    get: () => (hasBody ? replay().body : null),
    configurable: true,
  });

  req.json = () => replay().json();
  req.text = () => replay().text();
  req.blob = async () => blob;
  req.arrayBuffer = () => blob.arrayBuffer();
  req.bytes = () => replay().bytes();
  req.formData = () => replay().formData();
  // built from the fields, as Next.js passes a route a Proxy of the request, which new Request(req) refuses
  if (hasBody) {
    req.clone = () =>
      new Request(req.url, { method: req.method, headers: req.headers, body: blob, signal: req.signal });
  }

  return req;
}
