import { deepStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { get, HttpMethod, initSegment, procedure, query, type VovkSchema } from 'vovk';
import { createRPC } from 'vovk/create-rpc';
import { openAPIToVovkSchema, vovkSchemaToOpenAPI } from 'vovk/internal';
import { z } from 'zod';
import { getSchema } from '../../dist/core/get-schema.js';

type Handlers = ReturnType<typeof initSegment>;

class SearchController {
  static search = procedure({ body: z.object({ text: z.string() }), output: z.object({ found: z.string() }) }).handle(
    async (req) => ({ found: (await req.vovk.body()).text })
  );
  static list = () => [];
}
query('search')(SearchController, 'search');
get('list')(SearchController, 'list');
const controllers = { SearchRPC: SearchController };
const handlers = initSegment({ segmentName: 'q', controllers });

const call = (method: keyof Handlers, path: string, init?: RequestInit) => {
  const req = new Request(`http://localhost/api/q/${path}`, { method, ...init });
  Object.defineProperty(req, 'nextUrl', { value: new URL(req.url) });
  return handlers[method](req, { params: Promise.resolve({ vovk: path.split('/') }) });
};
const json = { 'content-type': 'application/json' };

await describe('QUERY method', async () => {
  await it('Serves a @query() route with its body, validated', async () => {
    strictEqual(HttpMethod.QUERY, 'QUERY');
    const found = await call('QUERY', 'search', { body: '{"text":"cats"}', headers: json });
    deepStrictEqual([found.status, await found.json()], [200, { found: 'cats' }]);
    strictEqual((await call('QUERY', 'search', { body: '{"text":1}', headers: json })).status, 400);
  });

  await it('Lists QUERY in Allow, and answers 405 for QUERY on a route of another method', async () => {
    const wrongMethod = await call('POST', 'search');
    deepStrictEqual([wrongMethod.status, wrongMethod.headers.get('allow')], [405, 'QUERY']);
    const noQuery = await call('QUERY', 'list');
    deepStrictEqual([noQuery.status, noQuery.headers.get('allow')], [405, 'GET, HEAD']);
    strictEqual((await call('QUERY', 'nothing')).status, 404);
  });

  await it('Is sent by the client as QUERY with the body', async () => {
    const schema = {
      $schema: 'https://vovk.dev/api/schema/v4/schema.json',
      segments: { q: await getSchema({ segmentName: 'q', controllers }) },
    } as unknown as VovkSchema;
    const SearchRPC = createRPC(schema, 'q', 'SearchRPC', undefined, {
      apiRoot: 'http://localhost/api',
    }) as unknown as { search: (input: { body: { text: string } }) => Promise<unknown> };
    const { fetch: realFetch } = globalThis;
    let sent: RequestInit | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent = init;
      return call('QUERY', 'search', init);
    }) as typeof fetch;
    try {
      deepStrictEqual(await SearchRPC.search({ body: { text: 'dogs' } }), { found: 'dogs' });
    } finally {
      globalThis.fetch = realFetch;
    }
    deepStrictEqual([sent?.method, sent?.body], ['QUERY', '{"text":"dogs"}']);
  });

  await it('Is the query operation of an OpenAPI 3.2 document, written and read', async () => {
    const segment = await getSchema({ segmentName: '', controllers });
    for (const handler of Object.values(segment.controllers.SearchRPC.handlers)) handler.operationObject ??= {};
    const toOpenAPI = (schema: VovkSchema) =>
      vovkSchemaToOpenAPI({
        config: undefined,
        schema,
        outputConfigs: [],
        isBundle: false,
        segmentName: '',
        projectPackageJson: undefined,
      }).openAPIObject;
    const document = toOpenAPI({
      $schema: 'https://vovk.dev/api/schema/v4/schema.json',
      segments: { '': segment },
    } as unknown as VovkSchema);
    strictEqual(document.openapi, '3.2.0');
    const paths = (document.paths ?? {}) as Record<
      string,
      Record<string, { requestBody?: unknown; responses?: object }>
    >;
    const operation = paths['/api/search'].query;
    strictEqual(typeof operation.requestBody, 'object');
    deepStrictEqual(Object.keys(operation.responses ?? {}), ['200']);

    // a document without a QUERY route keeps its version
    const { search: _search, ...withoutQuery } = segment.controllers.SearchRPC.handlers;
    const plain = toOpenAPI({
      $schema: 'https://vovk.dev/api/schema/v4/schema.json',
      segments: {
        '': { ...segment, controllers: { SearchRPC: { ...segment.controllers.SearchRPC, handlers: withoutQuery } } },
      },
    } as unknown as VovkSchema);
    strictEqual(plain.openapi, '3.1.0');

    const mixin = openAPIToVovkSchema({
      apiRoot: 'https://example.com',
      segmentName: 'search',
      getModuleName: () => 'SearchAPI',
      getMethodName: ({ operationObject }: { operationObject: { operationId?: string } }) =>
        String(operationObject.operationId),
      source: {
        object: {
          openapi: '3.2.0',
          info: { title: 'Search', version: '1.0.0' },
          paths: { '/search': { query: { operationId: 'searchItems', responses: { 200: { description: 'OK' } } } } },
        },
      },
    } as never);
    const [handler] = Object.values(Object.values(mixin.segments.search.controllers)[0].handlers);
    deepStrictEqual([handler.httpMethod, handler.path], ['QUERY', '/search']);
  });
});
