import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { HttpException } from 'vovk';
import { GuardedOpenRPC, GuardedRPC, schema } from '../generated-client/index.ts';
import { ApiError } from '../lib/error-format.ts';

const apiRoot = `http://localhost:${process.env.PORT}/api`;
const authorized = { init: { headers: { authorization: 'Bearer test' } } };
const request = (path: string, init?: RequestInit) => fetch(`${apiRoot}/guarded/${path}`, init);
const auth = { authorization: 'Bearer test' };

describe('Decorators above a class and in initSegment', () => {
  it('Runs the segment decorator, then the class ones, then the member ones', async () => {
    const guard = 'SERVER_ONLY';
    deepStrictEqual(await GuardedRPC.list(authorized), { guard, steps: ['segment', 'class'], user: 'ann' });
    deepStrictEqual(await GuardedRPC.create({ body: { name: 'a' }, ...authorized }), {
      name: 'a',
      guard,
      steps: ['segment', 'class', 'member'],
      user: 'ann',
    });
  });

  it('Guards every route of the class but the one marked with skip()', async () => {
    for (const [method, path] of [
      ['GET', 'items'],
      ['POST', 'items'],
      ['POST', 'items/search'],
      ['POST', 'items/read-all'],
      ['DELETE', 'items/1'],
      ['GET', 'items/1'],
      ['HEAD', 'items'],
    ]) {
      strictEqual((await request(path, { method })).status, 401, `${method} ${path}`);
    }
    deepStrictEqual(await GuardedRPC.health(), { ok: true });
    deepStrictEqual(await GuardedOpenRPC.ping(), { pong: true });
  });

  it('Runs the class decorators in fn(), and not the segment ones', async () => {
    deepStrictEqual(await GuardedOpenRPC.viaFn(), {
      list: { guard: 'SERVER_ONLY', steps: ['class'], user: 'ann' },
      health: { ok: true },
    });
  });

  it('Describes every route of the class in the schema', () => {
    const { handlers } = schema.segments.guarded.controllers.GuardedRPC;
    for (const name of ['list', 'create', 'search', 'readAll', 'remove', 'getOne', 'health'] as const) {
      const { responses } = handlers[name].operationObject as { responses: Record<string, { description: string }> };
      strictEqual(responses[401].description, '401 Unauthorized', name);
    }
  });

  it('Keeps the server meta of the decorators out of the _schema_ answer and of the client', async () => {
    const response = await request('_schema_');
    strictEqual(response.status, 200);
    const text = await response.text();
    ok(text.includes('GuardedRPC'));
    for (const emitted of [text, JSON.stringify(schema)]) {
      strictEqual(/SERVER_ONLY|serverMeta/.test(emitted), false);
    }
  });
});

describe('Response status', () => {
  it('Answers 201 for POST, the status of the decorator, and 200 for the rest', async () => {
    const json = { ...auth, 'content-type': 'application/json' };
    const created = await request('items', { method: 'POST', headers: json, body: '{"name":"a"}' });
    strictEqual(created.status, 201);
    strictEqual((await created.json()).name, 'a');
    const search = await request('items/search', { method: 'POST', headers: json, body: '{"text":"a"}' });
    deepStrictEqual([search.status, await search.json()], [200, { found: ['a'] }]);
    strictEqual((await request('items/read-all', { method: 'POST', headers: auth })).status, 202);
    const removed = await request('items/1', { method: 'DELETE', headers: auth });
    deepStrictEqual([removed.status, await removed.text()], [204, '']);
    strictEqual((await request('items', { headers: auth })).status, 200);
    strictEqual((await request('items/1', { headers: auth })).status, 200);
  });

  it('Gives the client the data of any of these answers', async () => {
    deepStrictEqual(await GuardedRPC.search({ body: { text: 'q' }, ...authorized }), { found: ['q'] });
    deepStrictEqual(await GuardedRPC.readAll(authorized), { queued: true });
    strictEqual(await GuardedRPC.remove({ params: { id: '1' }, ...authorized }), null);
    strictEqual(schema.segments.guarded.controllers.GuardedRPC.handlers.search.status, 200);
    strictEqual(schema.segments.guarded.controllers.GuardedRPC.handlers.remove.status, 204);
    strictEqual('status' in schema.segments.guarded.controllers.GuardedRPC.handlers.create, false);
  });

  it('Answers 405 for a literal path whose method has no route, where a route with a param could take it', async () => {
    const response = await request('items/read-all', { method: 'DELETE', headers: auth });
    strictEqual(response.status, 405);
    strictEqual(response.headers.get('allow'), 'POST');
    deepStrictEqual(await response.json(), {
      error: {
        code: 'HTTP_405',
        message: "Method DELETE is not allowed for route 'items/read-all' at segment 'guarded'",
      },
    });
    strictEqual((await request('items/read-all', { headers: auth })).status, 405);
  });
});

describe('QUERY method', () => {
  it('Has its route in the schema and its URL in the client', () => {
    const { find } = schema.segments.guarded.controllers.GuardedRPC.handlers;
    deepStrictEqual([find.httpMethod, find.path], ['QUERY', 'find']);
    strictEqual(GuardedRPC.find.getURL(), `${apiRoot}/guarded/items/find`);
  });
});

describe('Error format', () => {
  it('Writes every error of the segment in the shape of the format', async () => {
    const unauthorized = await request('items');
    deepStrictEqual(
      [unauthorized.status, await unauthorized.json()],
      [401, { error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }]
    );
    const missing = await request('nothing/here');
    strictEqual(missing.status, 404);
    strictEqual((await missing.json()).error.code, 'HTTP_404');
    const invalid = await request('items', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{"name":""}',
    });
    const invalidBody = await invalid.json();
    deepStrictEqual([invalid.status, invalidBody.error.code], [400, 'HTTP_400']);
    ok(Array.isArray(invalidBody.error.details.issues), JSON.stringify(invalidBody));
  });

  it('Throws on the client the error the server threw', async () => {
    await rejects(GuardedRPC.create({ body: { name: 'taken' }, ...authorized }), (error: unknown) => {
      ok(error instanceof ApiError, `Expected ApiError, got ${error}`);
      ok(error instanceof HttpException);
      deepStrictEqual(
        [error.statusCode, error.code, error.message, error.cause],
        [409, 'NAME_TAKEN', 'Name taken', { name: 'taken' }]
      );
      return true;
    });
    await rejects(GuardedRPC.list(), (error: unknown) => {
      ok(error instanceof ApiError);
      deepStrictEqual([error.statusCode, error.code, error.message], [401, 'UNAUTHORIZED', 'Unauthorized']);
      return true;
    });
    await rejects(
      GuardedRPC.create({ body: { name: '' }, disableClientValidation: true, ...authorized }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400 && error.code === 'HTTP_400'
    );
  });

  it('Documents the error responses with the schema of the format', () => {
    const { responses } = schema.segments.guarded.controllers.GuardedRPC.handlers.list.operationObject as {
      responses: Record<string, { content: Record<string, { schema: { required?: string[] } }> }>;
    };
    deepStrictEqual(responses[401].content['application/json'].schema.required, ['error']);
  });
});
