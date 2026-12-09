import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import noop from 'lodash/noop.js';
import omit from 'lodash/omit.js';
import { HttpStatus, type VovkBody, type VovkInput, type VovkParams, type VovkQuery, type VovkReturnType } from 'vovk';
import type { VovkHandlerSchema } from 'vovk/create-rpc';
import type { VovkErrorResponse } from '../../../packages/vovk/dist/types/core.js';
import { CommonControllerRPC as BundleClientCommonControllerRPC } from '../../other-compiled-test-sources/bundle/index.mjs';
import { CommonControllerRPC as SegmentClientCommonControllerRPC } from '../../other-compiled-test-sources/segmented-client/foo/client/index.ts';
import { CommonControllerDifferentFetcherRPC, CommonControllerRPC } from '../generated-client/index.ts';
import { fetcher } from '../lib/fetcher.ts';
import { NESTED_QUERY_EXAMPLE } from '../lib.ts';
import type CommonController from './common-controller.ts';

const apiRoot = `http://localhost:${process.env.PORT}/api`;

describe('Client with composed RPC client', () => {
  it(`Should handle object literals`, async () => {
    const result = await CommonControllerRPC.getHelloWorldObjectLiteral({
      apiRoot,
    });
    // @ts-expect-error Expect error
    noop(null as typeof result);
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should use segment client RPC`, async () => {
    const result = await SegmentClientCommonControllerRPC.getHelloWorldObjectLiteral({
      apiRoot,
    });
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should use bundled RPC`, async () => {
    const result = await BundleClientCommonControllerRPC.getHelloWorldObjectLiteral({
      apiRoot,
    });
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should handle a procedure that returns NextResponse.json, bundled`, async () => {
    const result = await BundleClientCommonControllerRPC.getHelloWorldProcedureNextResponse({
      apiRoot,
    });
    // @ts-expect-error Expect error
    noop(null as typeof result);
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should handle requests that return NextResponse.json`, async () => {
    const result = await CommonControllerRPC.getHelloWorldResponseObject();
    // @ts-expect-error Expect error
    noop(null as typeof result);
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should handle requests that return NextResponse.json and are async`, async () => {
    const result = await CommonControllerRPC.getHelloWorldNextResponseObjectPromise();
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it(`Should handle requests that return raw Response.json and response is recognised as unknown`, async () => {
    const result = await CommonControllerRPC.getHelloWorldRawResponseObjectPromise();
    deepStrictEqual(result satisfies unknown, { hello: 'world' });
  });

  it(`Should handle object literals and are async`, async () => {
    const result = await CommonControllerRPC.getHelloWorldObjectLiteralPromise();
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it('Should transform response using "transform" option with requests that return NextResponse.json', async () => {
    const result = await CommonControllerRPC.getHelloWorldResponseObject({
      transform: (response) => ({ ...response, transform: true }),
    });
    deepStrictEqual(result satisfies { hello: string; transform: boolean }, { hello: 'world', transform: true });
  });

  it('Should transform response using "transform" option with requests that return object literals', async () => {
    const result = await CommonControllerRPC.getHelloWorldObjectLiteral({
      transform: (response) => ({ ...response, transform: true }),
    });
    deepStrictEqual(result satisfies { hello: string; transform: boolean }, { hello: 'world', transform: true });
  });

  it('Should override type with client method generic', async () => {
    const result = await CommonControllerRPC.getHelloWorldResponseObject<{ override: true }>();
    deepStrictEqual(result satisfies { override: true }, { hello: 'world' });
  });

  it('Should rethrow exceptions', async () => {
    try {
      await CommonControllerRPC.getErrorResponse();
    } catch (e) {
      const err = e as VovkErrorResponse;

      deepStrictEqual(err.statusCode, HttpStatus.BAD_REQUEST);
      deepStrictEqual(err.message, 'This is an error');
      deepStrictEqual(err.cause, { theCause: 'This is the cause' });
    }
  });

  it('Should transform response using "transform" option and override type with client method generic', async () => {
    const result = await CommonControllerRPC.getHelloWorldResponseObject<{ hello: string; transform: boolean }>({
      transform: (response) => ({ ...response, transform: true }),
    });
    deepStrictEqual(result satisfies { hello: string; transform: boolean }, { hello: 'world', transform: true });
  });

  it(`Should handle headers`, async () => {
    const result = await CommonControllerRPC.getHelloWorldHeaders({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
    });
    deepStrictEqual(result, { 'x-vovk-test': 'world' });
  });

  it('Works correctly with a cloned controller and extra method', async () => {
    const result = await CommonControllerDifferentFetcherRPC.extraClonedControllerMethod({
      apiRoot,
    });
    strictEqual(
      CommonControllerDifferentFetcherRPC.extraClonedControllerMethod.getURL({ apiRoot }),
      `${apiRoot}/client2/common2/extra-cloned-controller-method`
    );
    strictEqual(result.hello satisfies string, 'world from client2');
  });

  it(`Should handle headers, response transform and extra options at a different fetcher in a cloned controller`, async () => {
    const result = await CommonControllerDifferentFetcherRPC.getHelloWorldHeaders<
      VovkBody<typeof CommonController.getHelloWorldHeaders> & {
        successMessage: string;
        response: Response;
        init: RequestInit;
        schema: VovkHandlerSchema;
      }
    >({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
      successMessage: 'Success',
    });
    deepStrictEqual(omit(result, ['response', 'init', 'schema']), {
      'x-vovk-test': 'world',
      'x-vovk-fetcher-header': 'my-header-value',
      successMessage: 'Success',
    });

    ok(result.response instanceof Response, 'Response is instance of Response');
    deepStrictEqual(result.init.headers, {
      accept: 'application/jsonl, application/jsonlines, application/x-ndjson, application/json',
      'x-vovk-test': 'world',
      'x-vovk-fetcher-header': 'my-header-value',
      'x-success-message': 'Success',
    });
    strictEqual(
      CommonControllerDifferentFetcherRPC.getHelloWorldHeaders.getURL({ apiRoot }),
      `${apiRoot}/client2/common2/get-hello-world-headers`
    );
    deepStrictEqual(result.schema, CommonControllerDifferentFetcherRPC.getHelloWorldHeaders.schema);
  });

  it(`Should handle simple requests and return a normal array`, async () => {
    const result = await CommonControllerRPC.getHelloWorldArray({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
    });
    deepStrictEqual(result satisfies { hello: string }[], [{ hello: 'world' }]);
  });

  it('should instantiate RPC with default options', async () => {
    const rpcWithDefaults = CommonControllerRPC.withDefaults({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
    });

    const result = await rpcWithDefaults.getHelloWorldHeaders({
      init: { headers: { 'x-vovk-another-header': 'another-value' } },
    });

    deepStrictEqual(result, {
      'x-vovk-test': 'world',
      'x-vovk-another-header': 'another-value',
    });
  });

  it('should deep-merge options of chained withDefaults calls', async () => {
    const rpcWithDefaults = CommonControllerRPC.withDefaults({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
    }).withDefaults({
      init: { headers: { 'x-vovk-another-header': 'another-value' } },
    });

    const result = await rpcWithDefaults.getHelloWorldHeaders();

    deepStrictEqual(result, {
      'x-vovk-test': 'world',
      'x-vovk-another-header': 'another-value',
    });
  });

  it('Keeps Headers instances passed via init.headers', async () => {
    const perCall = await CommonControllerRPC.getHelloWorldHeaders({
      apiRoot,
      init: { headers: new Headers({ 'x-vovk-test': 'world' }) },
    });

    deepStrictEqual(perCall, { 'x-vovk-test': 'world' });

    const viaDefaults = await CommonControllerRPC.withDefaults({
      apiRoot,
      init: { headers: new Headers({ 'x-vovk-test': 'world' }) },
    }).getHelloWorldHeaders();

    deepStrictEqual(viaDefaults, { 'x-vovk-test': 'world' });
  });

  it('Aborts the request when init.signal is aborted', async () => {
    const abortController = new AbortController();
    abortController.abort();

    let error: Error | null = null;

    try {
      await CommonControllerRPC.getHelloWorldObjectLiteralPromise({
        apiRoot,
        init: { signal: abortController.signal },
      });
    } catch (e) {
      error = e as Error;
    }

    ok(error, 'Expected the request to be aborted');
    ok(/abort/i.test(error.message));
  });

  it(`Should handle simple requests and use empty generic`, async () => {
    const result = await CommonControllerRPC.getHelloWorldAndEmptyGeneric();
    deepStrictEqual(result satisfies { hello: string | null }, { hello: 'world' });
  });

  it(`Should handle simple requests with default options`, async () => {
    const result = await CommonControllerRPC.getHelloWorldObjectLiteralPromise();
    deepStrictEqual(result satisfies { hello: string }, { hello: 'world' });
  });

  it('Encodes path params so a value cannot escape its segment', () => {
    const getURL = CommonControllerRPC.getWithParams.getURL as (options: {
      apiRoot: string;
      params: Record<string, string>;
    }) => string;

    strictEqual(
      getURL({ apiRoot, params: { hello: '../../internal/admin?x=1#y' } }),
      `${apiRoot}/foo/client/common/with-params/..%2F..%2Finternal%2Fadmin%3Fx%3D1%23y`
    );

    // "$&" must stay literal instead of acting as a replacement pattern
    strictEqual(getURL({ apiRoot, params: { hello: '$&' } }), `${apiRoot}/foo/client/common/with-params/%24%26`);
  });

  it('Does not reuse a route match across http methods', async () => {
    // GET runs first and used to poison the shared route match cache for the same concrete path
    const getResult = await CommonControllerRPC.getSameShape({ params: { getParam: 'x' } });
    deepStrictEqual(getResult, { method: 'GET', params: { getParam: 'x' } });

    const postResult = await CommonControllerRPC.postSameShape({ params: { postParam: 'x' } });
    deepStrictEqual(postResult, { method: 'POST', params: { postParam: 'x' } });
  });

  it('Returns 404 for prototype member paths instead of crashing', async () => {
    for (const path of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
      const response = await fetch(`${apiRoot}/foo/client/${path}`);
      strictEqual(response.status, 404, path);
      const { isError } = (await response.json()) as VovkErrorResponse;
      strictEqual(isError, true, path);
    }
  });

  it('Responds with 400 when the x-meta header is not valid JSON', async () => {
    const response = await fetch(`${apiRoot}/foo/client/common/get-hello-world-object-literal`, {
      headers: { 'x-meta': 'not-json' },
    });

    strictEqual(response.status, 400);
    const { isError, message } = (await response.json()) as VovkErrorResponse;
    strictEqual(isError, true);
    strictEqual(message, 'Invalid x-meta request header');
  });

  it('Treats an encoded slash as part of the param, not as a separator', async () => {
    // %2F must not let a 2 segment URL reach the 3 segment route
    const result = await CommonControllerRPC.getSlashyParam({ params: { name: 'deep/route' } });
    deepStrictEqual(result, { handler: 'param', params: { name: 'deep/route' } });

    const deep = await CommonControllerRPC.getSlashyDeep();
    deepStrictEqual(deep, { handler: 'deep' });
  });

  it('Should handle requests with params', async () => {
    const result = await CommonControllerRPC.getWithParams({
      params: { hello: 'world' },
    });

    // @ts-expect-error Expect error
    null as unknown as VovkBody<typeof CommonControllerRPC.getWithParams> satisfies { hello: 'world' };
    null as unknown as VovkBody<typeof CommonControllerRPC.getWithParams> satisfies undefined;
    // @ts-expect-error Expect error
    null as unknown as VovkBody<typeof CommonController.getWithParams> satisfies { hello: 'world' };
    null as unknown as VovkBody<typeof CommonController.getWithParams> satisfies unknown;

    // @ts-expect-error Expect error
    null as unknown as VovkQuery<typeof CommonControllerRPC.getWithParams> satisfies { hello: 'world' };
    null as unknown as VovkQuery<typeof CommonControllerRPC.getWithParams> satisfies undefined;

    // @ts-expect-error Expect error
    null as unknown as VovkQuery<typeof CommonController.getWithParams> satisfies { hello: 'world' };
    null as unknown as VovkQuery<typeof CommonController.getWithParams> satisfies unknown;

    null as unknown as VovkParams<typeof CommonControllerRPC.getWithParams> satisfies { hello: 'world' };
    // @ts-expect-error Expect error
    null as unknown as VovkParams<typeof CommonControllerRPC.getWithParams> satisfies { hello: 'foo' };
    null as unknown as VovkParams<typeof CommonControllerRPC.getWithParams> satisfies { hello: 'world' };

    null as unknown as VovkParams<typeof CommonController.getWithParams> satisfies { hello: 'world' };
    // @ts-expect-error Expect error
    null as unknown as VovkParams<typeof CommonController.getWithParams> satisfies { hello: 'foo' };

    // VovkInput should only contain params (no body or query)
    null as unknown as VovkInput<typeof CommonControllerRPC.getWithParams> satisfies { params: { hello: 'world' } };
    // @ts-expect-error body should not exist on VovkInput when not defined
    null as unknown as VovkInput<typeof CommonControllerRPC.getWithParams> satisfies { body: unknown };
    // @ts-expect-error query should not exist on VovkInput when not defined
    null as unknown as VovkInput<typeof CommonControllerRPC.getWithParams> satisfies { query: unknown };

    null as unknown as VovkInput<typeof CommonController.getWithParams> satisfies { params: { hello: 'world' } };
    // @ts-expect-error body should not exist on VovkInput when not defined
    null as unknown as VovkInput<typeof CommonController.getWithParams> satisfies { body: unknown };
    // @ts-expect-error query should not exist on VovkInput when not defined
    null as unknown as VovkInput<typeof CommonController.getWithParams> satisfies { query: unknown };

    deepStrictEqual(result satisfies { hello: 'world' }, { hello: 'world' });
  });

  it('Should handle requests with params, body and query', async () => {
    const result = await CommonControllerRPC.postWithAll({
      params: { hello: 'world' },
      body: { isBody: true },
      query: { simpleQueryParam: 'queryValue' },
    });

    // @ts-expect-error Expect error
    null as unknown as VovkBody<typeof CommonControllerRPC.postWithAll> satisfies { hello: 'foo' };

    // @ts-expect-error Expect error
    null as unknown as VovkQuery<typeof CommonControllerRPC.postWithAll> satisfies { query: 'bar' };

    // @ts-expect-error Expect error
    null as unknown as VovkBody<typeof CommonControllerRPC.postWithAll> satisfies { hello: 'baz' };

    // VovkInput should contain all three when all are defined
    null as unknown as VovkInput<typeof CommonControllerRPC.postWithAll> satisfies {
      params: { hello: 'world' };
      body: { isBody: true };
      query: { simpleQueryParam: 'queryValue' };
    };

    deepStrictEqual(result satisfies VovkReturnType<typeof CommonControllerRPC.postWithAll>, {
      params: { hello: 'world' },
      body: { isBody: true },
      query: { simpleQueryParam: 'queryValue' },
    });
  });

  it('Should store handler schema at handler.schema', async () => {
    deepStrictEqual(CommonControllerRPC.postWithAll.schema satisfies VovkHandlerSchema, {
      httpMethod: 'POST',
      path: 'with-all/{hello}',
    });
  });

  it('Should store controller schema at handler.controllerSchema', async () => {
    ok(CommonControllerRPC.postWithAll.controllerSchema.handlers);
  });

  it('Should store segment schema at handler.segmentSchema', async () => {
    ok(CommonControllerRPC.postWithAll.segmentSchema.segmentName);
  });

  it('Should store full schema at handler.fullSchema', async () => {
    ok(CommonControllerRPC.postWithAll.fullSchema.segments);
  });

  it('Should handle requests body, query and meta using of req.vovk object', async () => {
    const body = { isBody: true } as const;
    const query = { simpleQueryParam: 'queryValue', array1: ['foo'], array2: ['bar', 'baz'] } as const;
    const result = await CommonControllerRPC.postWithBodyAndQueryUsingReqVovk({
      body,
      query,
      meta: { clientMeta: true },
    });

    null as unknown as VovkBody<typeof CommonControllerRPC.postWithBodyAndQueryUsingReqVovk> satisfies typeof body;

    null as unknown as VovkQuery<typeof CommonControllerRPC.postWithBodyAndQueryUsingReqVovk> satisfies typeof query;

    deepStrictEqual(result satisfies VovkReturnType<typeof CommonControllerRPC.postWithBodyAndQueryUsingReqVovk>, {
      body: { isBody: true },
      query: { simpleQueryParam: 'queryValue', array1: ['foo'], array2: ['bar', 'baz'] },
      meta: { isMeta1: true, isMeta2: true, xMetaHeader: { clientMeta: true } },
      metaNulled: {},
    });
  });

  it('Sends non-Latin1 meta values without crashing', async () => {
    const body = { isBody: true } as const;
    const query = { simpleQueryParam: 'queryValue', array1: ['foo'], array2: ['bar', 'baz'] } as const;
    const result = await CommonControllerRPC.postWithBodyAndQueryUsingReqVovk({
      body,
      query,
      meta: { clientMeta: true, note: 'привіт 🐺' },
    });

    deepStrictEqual(result.meta.xMetaHeader, { clientMeta: true, note: 'привіт 🐺' });
  });

  it('Should handle nested queries', async () => {
    const { query, search } = await CommonControllerRPC.getNestedQuery({ query: NESTED_QUERY_EXAMPLE });

    deepStrictEqual(
      query satisfies VovkReturnType<typeof CommonControllerRPC.getNestedQuery>['query'],
      NESTED_QUERY_EXAMPLE
    );

    deepStrictEqual(
      search,
      '?x=xx&y[0]=yy&y[1]=uu&z[f]=x&z[u][0]=uu&z[u][1]=xx&z[d][x]=ee&z[d][arrOfObjects][0][foo]=bar&z[d][arrOfObjects][0][nestedArr][0]=one&z[d][arrOfObjects][0][nestedArr][1]=two&z[d][arrOfObjects][0][nestedArr][2]=three&z[d][arrOfObjects][1][foo]=baz&z[d][arrOfObjects][1][nestedObj][deepKey]=deepValue'
    );
  });

  it('Parses query values that contain unencoded "="', async () => {
    // raw fetch like curl or an HTML form, the RPC client percent-encodes "=" so it cannot reproduce this
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    const response = await fetch(`${endpoint}?x=YWJjZA==&y[0]=a=b=c&z[f]=eyJhbGciOiJIUzI1NiJ9.payload.sig==`);

    strictEqual(response.status, 200);

    const { query } = (await response.json()) as { query: unknown };

    deepStrictEqual(query, {
      x: 'YWJjZA==',
      y: ['a=b=c'],
      z: { f: 'eyJhbGciOiJIUzI1NiJ9.payload.sig==' },
    });
  });

  it('Drops query keys that would reach Object.prototype', async () => {
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    const response = await fetch(`${endpoint}?__proto__[polluted]=yes&constructor[prototype][polluted]=yes&safe=ok`);

    strictEqual(response.status, 200);

    const { query } = (await response.json()) as { query: Record<string, unknown> };

    deepStrictEqual(query, { safe: 'ok' });
  });

  it('Keeps inherited keys such as valueOf and toString on the parsed object', async () => {
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    // these used to write onto the shared Object.prototype methods and break every later request
    const response = await fetch(`${endpoint}?valueOf[polluted]=yes&toString[call]=x&hasOwnProperty[call]=x&safe=ok`);

    strictEqual(response.status, 200);
    const { query } = (await response.json()) as { query: Record<string, unknown> };
    deepStrictEqual(query, {
      valueOf: { polluted: 'yes' },
      toString: { call: 'x' },
      hasOwnProperty: { call: 'x' },
      safe: 'ok',
    });

    const next = await fetch(`${endpoint}?safe=ok`);
    strictEqual(next.status, 200);
    deepStrictEqual(((await next.json()) as { query: Record<string, unknown> }).query, { safe: 'ok' });
  });

  it('Turns a scalar into a container that keeps it when a later key nests under it', async () => {
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    const response = await fetch(`${endpoint}?a=1&a[b]=2`);

    strictEqual(response.status, 200);
    deepStrictEqual(((await response.json()) as { query: Record<string, unknown> }).query, { a: { 0: '1', b: '2' } });
  });

  it('Does not let a query index size a huge array', async () => {
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    // a bare index and an index appended to an existing array both used to allocate millions of holes
    const response = await fetch(`${endpoint}?big[10000000]=1&mixed[0]=x&mixed[10000000]=y`);

    strictEqual(response.status, 200);

    const { query } = (await response.json()) as { query: Record<string, unknown> };

    deepStrictEqual(query, {
      big: { '10000000': '1' },
      mixed: { '0': 'x', '10000000': 'y' },
    });
  });

  it('Reads an array of any length and keeps a record with numeric keys', async () => {
    const getURL = CommonControllerRPC.getNestedQuery.getURL as (options: { apiRoot: string }) => string;
    const endpoint = getURL({ apiRoot });
    const long = Array.from({ length: 150 }, (_, i) => `long[${i}]=${i}`).join('&');
    const response = await fetch(`${endpoint}?${long}&record[7]=on&record[42]=off&reversed[1]=b&reversed[0]=a`);

    strictEqual(response.status, 200);

    const { query } = (await response.json()) as { query: Record<string, unknown> };

    deepStrictEqual(query, {
      long: Array.from({ length: 150 }, (_, i) => String(i)),
      record: { '7': 'on', '42': 'off' },
      reversed: ['a', 'b'],
    });
  });

  it('Handles JSONL response', async () => {
    const result = await CommonControllerRPC.getJsonlResponse({
      apiRoot,
    });
    const expected = [{ hello: 'world1' }, { hello: 'world2' }];
    const received: { hello: string }[] = [];
    for await (const item of result) {
      received.push(item);
    }
    deepStrictEqual(received, expected);
  });

  it('Uses interpretAs=application/jsonl', async () => {
    const result = await CommonControllerRPC.getJsonlTextResponse({
      apiRoot,
      interpretAs: 'application/jsonl',
    });
    const expected = [{ hello: 'world1' }, { hello: 'world2' }];
    const received: { hello: string }[] = [];
    for await (const item of result) {
      received.push(item);
    }
    deepStrictEqual(received, expected);
  });

  it('Uses interpretAs=application/json', async () => {
    const result = await CommonControllerRPC.getJsonTextResponse({
      apiRoot,
      interpretAs: 'application/json',
    });
    const expected = { hello: 'world' };
    deepStrictEqual(result, expected);
  });

  it('Should extract URL using getURL method with apiRoot parameter', async () => {
    const someApiRoot = 'http://example.com/api';
    const url = CommonControllerRPC.postWithAll.getURL({
      apiRoot: someApiRoot,
      params: { hello: 'world' },
      query: { simpleQueryParam: 'queryValue' },
    });
    deepStrictEqual(url, `${someApiRoot}/foo/client/common/with-all/world?simpleQueryParam=queryValue`);
  });

  it('Should extract URL using getURL method without apiRoot parameter', async () => {
    const url = CommonControllerRPC.postWithAll.getURL({
      params: { hello: 'world' },
      query: { simpleQueryParam: 'queryValue' },
    });
    deepStrictEqual(url, `${apiRoot}/foo/client/common/with-all/world?simpleQueryParam=queryValue`);
  });

  it('Should extract URL using getURL method without parameters with apiRoot parameter', async () => {
    const someApiRoot = 'http://example.com/api';
    const url = CommonControllerRPC.getHelloWorldObjectLiteral.getURL({ apiRoot: someApiRoot });
    deepStrictEqual(url, `${someApiRoot}/foo/client/common/get-hello-world-object-literal`);
  });

  it('Should extract URL using getURL method without parameters and without apiRoot parameter', async () => {
    const url = CommonControllerRPC.getHelloWorldObjectLiteral.getURL();
    deepStrictEqual(url, `${apiRoot}/foo/client/common/get-hello-world-object-literal`);
  });

  it(`Should call multiple onSuccess and onError callbacks registered via fetcher.onSuccess/onError methods`, async () => {
    const onSuccessCalls: { source: string; successMessage?: string }[] = [];
    const onErrorCalls: { source: string; message: string; successMessage?: string }[] = [];

    const unsubSuccess1 = fetcher.onSuccess((_respData, { successMessage }) => {
      onSuccessCalls.push({ source: 'callback1', successMessage });
    });

    const unsubSuccess2 = fetcher.onSuccess((_respData, { successMessage }) => {
      onSuccessCalls.push({ source: 'callback2', successMessage });
    });

    const unsubError1 = fetcher.onError((error, { successMessage }) => {
      onErrorCalls.push({ source: 'callback1', message: error.message, successMessage });
    });

    const unsubError2 = fetcher.onError((error, { successMessage }) => {
      onErrorCalls.push({ source: 'callback2', message: error.message, successMessage });
    });

    await CommonControllerDifferentFetcherRPC.getHelloWorldHeaders({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
      successMessage: 'SuccessTest',
    });

    deepStrictEqual(
      onSuccessCalls.map((c) => c.source),
      ['callback1', 'callback2']
    );
    ok(onSuccessCalls.every((c) => c.successMessage === 'SuccessTest'));

    try {
      await CommonControllerDifferentFetcherRPC.getErrorResponse({
        apiRoot,
        successMessage: 'ErrorTest',
      });
    } catch {
      // expected
    }

    deepStrictEqual(
      onErrorCalls.map((c) => c.source),
      ['callback1', 'callback2']
    );
    ok(onErrorCalls.every((c) => c.message === 'This is an error'));
    ok(onErrorCalls.every((c) => c.successMessage === 'ErrorTest'));

    // Test unsubscribe: remove callback1 for both success and error
    unsubSuccess1();
    unsubError1();

    onSuccessCalls.length = 0;
    onErrorCalls.length = 0;

    await CommonControllerDifferentFetcherRPC.getHelloWorldHeaders({
      apiRoot,
      init: { headers: { 'x-vovk-test': 'world' } },
      successMessage: 'AfterUnsub',
    });

    deepStrictEqual(
      onSuccessCalls.map((c) => c.source),
      ['callback2']
    );

    try {
      await CommonControllerDifferentFetcherRPC.getErrorResponse({
        apiRoot,
        successMessage: 'AfterUnsub',
      });
    } catch {
      // expected
    }

    deepStrictEqual(
      onErrorCalls.map((c) => c.source),
      ['callback2']
    );

    // Clean up remaining callbacks
    unsubSuccess2();
    unsubError2();
  });
});
