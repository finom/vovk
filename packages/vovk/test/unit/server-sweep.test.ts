import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { EventEmitter, on } from 'node:events';
import { describe, it } from 'node:test';
import { createDecorator, get, initSegment, post, procedure, toDownloadResponse, type VovkRequest } from 'vovk';
import { z } from 'zod';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

const describeBody = (body: unknown) =>
  body instanceof File ? { file: body.size, type: body.type } : { [typeof body]: body };

describe('A body of an image/* procedure', () => {
  const guard = createDecorator(async (req: VovkRequest, next) => {
    guardSaw = describeBody(await req.vovk.body());
    return next();
  });
  let guardSaw: unknown;

  class ImageController {
    static any = procedure({ contentType: 'image/*' }).handle(async ({ vovk }) => describeBody(await vovk.body()));
    static schema = procedure({ contentType: ['image/*'], body: z.file().max(10) }).handle(async ({ vovk }) =>
      describeBody(await vovk.body())
    );
    static named = procedure({ contentType: ['image/*', 'image/svg+xml'] }).handle(async ({ vovk }) =>
      describeBody(await vovk.body())
    );
  }
  for (const name of ['any', 'schema', 'named'] as const) {
    guard()(ImageController, name);
    post(name)(ImageController, name);
  }
  const { POST } = initSegment({ segmentName: 'images', controllers: { ImageRPC: ImageController } });
  const send = async (path: string, type: string, body: string) => {
    const req = new Request('http://localhost/api', { method: 'POST', body, headers: { 'content-type': type } });
    const response = await POST(req, { params: Promise.resolve({ vovk: [path] }) });
    return [response.status, await response.json()];
  };

  it('Is a File for an SVG and for a type that ends with +json', async () => {
    deepStrictEqual(await send('any', 'image/svg+xml', '<svg/>'), [201, { file: 6, type: 'image/svg+xml' }]);
    deepStrictEqual(guardSaw, { file: 6, type: 'image/svg+xml' });
    deepStrictEqual(await send('any', 'image/x+json', '{"size":1}'), [201, { file: 10, type: 'image/x+json' }]);
    deepStrictEqual(await send('schema', 'image/svg+xml', '<svg/>'), [201, { file: 6, type: 'image/svg+xml' }]);
    strictEqual((await send('schema', 'image/svg+xml', '<svg>123456</svg>'))[0], 400);
  });

  it('Is a string for an SVG the procedure declares by name', async () => {
    deepStrictEqual(await send('named', 'image/svg+xml', '<svg/>'), [201, { string: '<svg/>' }]);
  });

  it('Is a File for a local call too', async () => {
    const file = new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' });
    deepStrictEqual(await ImageController.any.fn({ body: file }), { file: 6, type: 'image/svg+xml' });
  });
});

describe('A stream whose client goes away', () => {
  const bus = new EventEmitter();
  const errors: unknown[] = [];
  let finished = 0;

  class EventController {
    static direct = () => on(bus, 'msg');
    static signal = async function* (req: VovkRequest) {
      try {
        for await (const [message] of on(bus, 'msg', { signal: req.signal })) yield message;
      } finally {
        finished++;
      }
    };
    static failing = async function* () {
      yield 1;
      throw new DOMException('An upstream call timed out', 'AbortError');
    };
  }
  for (const name of ['direct', 'signal', 'failing'] as const) get(name)(EventController, name);
  const { GET } = initSegment({
    segmentName: 'events',
    controllers: { EventRPC: EventController },
    onError: (error) => void errors.push(error),
  });
  const open = (path: string, signal?: AbortSignal) =>
    GET(new Request('http://localhost/api', { signal }), { params: Promise.resolve({ vovk: [path] }) });

  it('Releases an iterator that waits for its next item', async () => {
    const controller = new AbortController();
    await open('direct', controller.signal);
    const second = await open('direct');
    await tick();
    strictEqual(bus.listenerCount('msg'), 2);
    controller.abort();
    await second.body?.cancel();
    await tick();
    strictEqual(bus.listenerCount('msg'), 0);

    await open('direct', AbortSignal.abort());
    await tick();
    strictEqual(bus.listenerCount('msg'), 0);
  });

  it('Reports no error for a handler that req.signal stops, and any other one', async () => {
    const controller = new AbortController();
    await open('signal', controller.signal);
    await tick();
    controller.abort();
    await tick();
    deepStrictEqual([bus.listenerCount('msg'), finished, errors.length], [0, 1, 0]);

    await (await open('failing')).text();
    strictEqual(errors.length, 1);
  });
});

describe('The file name of a download', () => {
  const dispositionOf = (filename: string) => toDownloadResponse('a', { filename }).headers.get('content-disposition');

  it('Holds any text', () => {
    strictEqual(dispositionOf('ab😀'.slice(0, 3)), 'attachment; filename="ab_"; filename*=UTF-8\'\'ab%EF%BF%BD');
    strictEqual(dispositionOf('C:\\docs\\'), 'attachment; filename="C:_docs_"; filename*=UTF-8\'\'C%3A%5Cdocs%5C');
    ok(dispositionOf('😀.txt')?.endsWith("UTF-8''%F0%9F%98%80.txt"));
  });
});
