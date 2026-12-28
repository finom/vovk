import { HttpException } from '../core/http-exception.js';
import { HttpStatus } from '../types/enums.js';
import { isTextMediaType } from '../utils/media-types.js';
import { bufferBody } from './buffer-body.js';
import { getMediaType } from './get-media-type.js';
import { parseForm } from './parse-form.js';

const formTypes = ['multipart/form-data', 'application/x-www-form-urlencoded'];

// the name in a Content-Disposition header: filename* (RFC 8187) holds it in UTF-8, filename an ASCII fallback,
// which is what fileNameToDisposition() writes
function getFileName(disposition: string): string | undefined {
  const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*utf-8'[^';]*'([^;\s]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // a malformed escape, the fallback follows
    }
  }
  const [, quoted, token] = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i) ?? [];
  return quoted?.replace(/\\(.)/g, '$1') ?? token;
}

// a procedure that takes image/* gets a File for every image, image/svg+xml included, unless it names that type itself
function isDeclaredAsFile(mediaType: string, declared: string[] | undefined): boolean {
  const family = mediaType.split('/')[0];
  if (!declared || ['text', 'application', 'multipart'].includes(family)) return false;
  const types = declared.map((type) => type.toLowerCase());
  return types.includes(`${family}/*`) && !types.includes(mediaType);
}

// JSON gives any JSON value, a form a record of its fields, text a string, any other type a File
export async function parseBody(req: Request, declaredContentTypes?: string[]): Promise<unknown> {
  const contentType = req.headers?.get('content-type');
  const mediaType = contentType ? getMediaType(contentType) : null;

  if (contentType && !mediaType) {
    throw new HttpException(HttpStatus.UNSUPPORTED_MEDIA_TYPE, `Unsupported media type: ${contentType}`);
  }

  // every reader shares one copy: a decorator or onBefore may read the body before a procedure validates it
  await bufferBody(req);

  const isFile = !!mediaType && isDeclaredAsFile(mediaType, declaredContentTypes);

  if (!isFile && (!mediaType || mediaType === 'application/json' || mediaType.endsWith('+json'))) {
    let body: unknown;
    try {
      body = await req.json();
    } catch (e) {
      if (e instanceof SyntaxError) throw new HttpException(HttpStatus.BAD_REQUEST, `Invalid JSON body: ${e.message}`);
      throw e;
    }
    req.json = () => Promise.resolve(body);
    return body;
  }

  if (mediaType && formTypes.includes(mediaType)) {
    let body: FormData;
    try {
      body = await req.formData();
    } catch (e) {
      // a body that doesn't match its form type, e.g. a multipart body without its boundary
      if (e instanceof TypeError) throw new HttpException(HttpStatus.BAD_REQUEST, `Invalid form body: ${e.message}`);
      throw e;
    }
    req.formData = () => Promise.resolve(body);
    return parseForm(body);
  }

  if (mediaType && !isFile && isTextMediaType(mediaType)) {
    const body = await req.text();
    req.text = () => Promise.resolve(body);
    return body;
  }

  const fileName = getFileName(req.headers?.get('content-disposition') ?? '') || 'file';
  const body = await req.blob();
  req.blob = () => Promise.resolve(body);
  return new File([body], fileName, { type: contentType ?? undefined });
}
