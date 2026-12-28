import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { createDecorator, get, initSegment, post, procedure, type VovkRequest } from 'vovk';
import { z } from 'zod';

type Handlers = ReturnType<typeof initSegment>;

let segmentCount = 0;
const call = async (handlers: Handlers, url: string, init: RequestInit & { duplex?: 'half' }) => {
  const req = new Request(`http://localhost/api/${url}`, { method: 'POST', ...init });
  const response = await handlers.POST(req, { params: Promise.resolve({ vovk: [url] }) });
  return { status: response.status, body: await response.json() };
};
const json = (body: string) => ({
  body,
  headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
});

// a chunked body, which has no Content-Length, of 10 byte chunks: '"', then a's
const chunked = (chunkCount: number) => {
  const state = { pulled: 0 };
  const body = new ReadableStream(
    {
      pull(controller) {
        state.pulled++;
        const isFirst = state.pulled === 1;
        const isLast = state.pulled === chunkCount;
        controller.enqueue(new TextEncoder().encode(`${isFirst ? '"' : 'a'}aaaaaaaa${isLast ? '"' : 'a'}`));
        if (isLast) controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  return { state, init: { body, duplex: 'half' as const, headers: { 'content-type': 'application/json' } } };
};

const tooLarge = (maxBodySize: number) => ({
  status: 413,
  body: { statusCode: 413, message: `The request body is larger than ${maxBodySize} bytes`, isError: true },
});

let calls: string[] = [];
const trace = createDecorator((_req, next) => {
  calls.push('decorator');
  return next();
});
const readBody = createDecorator(async (req: VovkRequest, next) => {
  await req.vovk.body();
  return next();
});

class BodyController {
  static save = procedure({ body: z.string() }).handle(async ({ vovk }) => (await vovk.body()).length);
  static large = procedure({ body: z.string(), maxBodySize: 200 }).handle(
    async ({ vovk }) => (await vovk.body()).length
  );
  static small = procedure({ body: z.string(), maxBodySize: 20 }).handle(
    async ({ vovk }) => (await vovk.body()).length
  );
  static early = procedure({ body: z.string() }).handle(async (req) => (await req.text()).length);
  static plain = async (req: VovkRequest<string>) => (await req.vovk.body()).length;
  static upload = procedure({ contentType: 'multipart/form-data' }).handle(async ({ vovk }) => {
    const { file } = (await vovk.body()) as unknown as { file: File };
    return { name: file.name, text: await file.text() };
  });
  static read = () => 'ok';
}
trace()(BodyController, 'save');
post('save')(BodyController, 'save');
readBody()(BodyController, 'large');
post('large')(BodyController, 'large');
post('small')(BodyController, 'small');
readBody()(BodyController, 'early');
post('early')(BodyController, 'early');
post('plain')(BodyController, 'plain');
post('upload')(BodyController, 'upload');
get('read')(BodyController, 'read');

const segment = (options: Partial<Parameters<typeof initSegment>[0]> = {}) =>
  initSegment({ segmentName: `max-body-size-${segmentCount++}`, controllers: { BodyRPC: BodyController }, ...options });

describe('maxBodySize', () => {
  it('Answers 413 at once when Content-Length is over the limit', async () => {
    calls = [];
    const errors: string[] = [];
    const handlers = segment({
      maxBodySize: 100,
      onError: ({ message }, req) => void errors.push(message, typeof req.vovk.meta()),
    });
    const { state, init } = chunked(50);
    deepStrictEqual(
      await call(handlers, 'save', { ...init, headers: { ...init.headers, 'content-length': '500' } }),
      tooLarge(100)
    );
    deepStrictEqual([state.pulled, calls], [0, []]);
    deepStrictEqual(errors, [tooLarge(100).body.message, 'object']);
  });

  it('Stops reading a body with no Content-Length once it passes the limit', async () => {
    const handlers = segment({ maxBodySize: 100 });
    for (const url of ['save', 'early', 'plain']) {
      const { state, init } = chunked(50);
      deepStrictEqual(await call(handlers, url, init), tooLarge(100), url);
      deepStrictEqual(state, { pulled: 11 }, url);
    }
  });

  it('Leaves no unhandled rejection behind a form that is not read to its end', async () => {
    // the body stream undici makes of a FormData goes on adding chunks, and throws if it was cancelled
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => void rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      for (const fileCount of [1, 5]) {
        const form = new FormData();
        for (let i = 0; i < fileCount; i++) form.append(`file${i}`, new File(['a'.repeat(200_000)], 'a.txt'));
        deepStrictEqual(await call(segment({ maxBodySize: 100 }), 'upload', { body: form }), tooLarge(100));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    deepStrictEqual(rejections, []);
  });

  it('Takes a body of exactly the limit', async () => {
    const handlers = segment({ maxBodySize: 100 });
    deepStrictEqual(await call(handlers, 'save', json(`"${'a'.repeat(98)}"`)), { status: 201, body: 98 });
    deepStrictEqual(await call(handlers, 'save', chunked(10).init), { status: 201, body: 98 });
    // the body can be read again after
    deepStrictEqual(await call(handlers, 'early', chunked(10).init), { status: 201, body: 100 });
  });

  it('Is the one of the procedure over the one of the segment', async () => {
    const handlers = segment({ maxBodySize: 100 });
    deepStrictEqual(await call(handlers, 'large', chunked(20).init), { status: 201, body: 198 });
    deepStrictEqual(await call(handlers, 'large', chunked(21).init), tooLarge(200));
    deepStrictEqual(await call(handlers, 'small', json(`"${'a'.repeat(19)}"`)), tooLarge(20));
  });

  it('Is off unless it is set', async () => {
    const handlers = segment();
    deepStrictEqual(await call(handlers, 'save', chunked(1000).init), { status: 201, body: 9998 });
    deepStrictEqual(await call(handlers, 'small', chunked(3).init), tooLarge(20));
  });

  it('Reads a form under the limit as it does with no limit', async () => {
    const file = new File(['a'.repeat(5000)], 'Ünï.txt', { type: 'text/plain' });
    const form = new FormData();
    form.append('file', file);
    // as bytes, the way a request comes over HTTP
    const encoded = new Response(form);
    const headers = { 'content-type': encoded.headers.get('content-type') as string };
    const body = await encoded.arrayBuffer();
    for (const maxBodySize of [undefined, 10_000]) {
      deepStrictEqual(await call(segment({ maxBodySize }), 'upload', { body, headers }), {
        status: 201,
        body: { name: 'Ünï.txt', text: 'a'.repeat(5000) },
      });
    }
    deepStrictEqual(await call(segment({ maxBodySize: 5000 }), 'upload', { body, headers }), tooLarge(5000));
  });

  it('Reports a body that a hook read before, as with no limit', async () => {
    const answers = [];
    for (const maxBodySize of [undefined, 100]) {
      const handlers = segment({ maxBodySize, onBefore: async (req) => void (await req.text()) });
      answers.push(await call(handlers, 'save', chunked(5).init));
    }
    strictEqual(answers[0].status, 500);
    deepStrictEqual(answers[1], answers[0]);
  });

  it('Takes a request without a body', async () => {
    const handlers = segment({ maxBodySize: 0 });
    const response = await handlers.GET(new Request('http://localhost/api/read'), {
      params: Promise.resolve({ vovk: ['read'] }),
    });
    strictEqual(response.status, 200);
    ok(response.ok);
  });
});
