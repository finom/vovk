import { headers } from 'next/headers.js';
import { NextResponse } from 'next/server.js';
import {
  get,
  HttpException,
  HttpStatus,
  type JSONLinesResponder,
  post,
  prefix,
  procedure,
  type VovkRequest,
} from 'vovk';
import type { NESTED_QUERY_EXAMPLE } from '../lib.ts';

@prefix('common')
export default class CommonController {
  @get.auto()
  static getHelloWorldResponseObject() {
    return NextResponse.json({ hello: 'world' });
  }

  @get.auto()
  static getHelloWorldProcedureNextResponse = procedure().handle(async () =>
    NextResponse.json({ hello: 'world' }, { headers: { 'x-procedure': '1' } })
  );

  @get.auto()
  static getHelloWorldObjectLiteral() {
    return { hello: 'world' };
  }

  @get.auto()
  static async getHelloWorldNextResponseObjectPromise() {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return NextResponse.json({ hello: 'world' });
  }

  @get.auto()
  static async getHelloWorldRawResponseObjectPromise() {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return Response.json({ hello: 'world' });
  }

  @get.auto()
  static async getHelloWorldObjectLiteralPromise() {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { hello: 'world' };
  }

  @get.auto()
  static async getHelloWorldHeaders() {
    const headerList = await headers();
    return Object.fromEntries(
      headerList
        .entries()
        .filter(([key]) => key.startsWith('x-vovk-'))
        .map(([key, value]) => {
          return [key, value];
        })
    );
  }

  @get.auto()
  static getHelloWorldArray() {
    return [{ hello: 'world' }];
  }

  @get.auto()
  static getHelloWorldAndEmptyGeneric(_req: VovkRequest) {
    return { hello: 'world' };
  }

  @get('with-params/{hello}')
  static getWithParams(_req: VovkRequest, { hello }: { hello: 'world' }) {
    return { hello };
  }

  // same concrete path as postSameShape below but a different param name, guards the route match cache
  @get('same-shape/{getParam}')
  static getSameShape(_req: VovkRequest, params: { getParam: string }) {
    return { method: 'GET', params };
  }

  @post('same-shape/{postParam}')
  static postSameShape(_req: VovkRequest, params: { postParam: string }) {
    return { method: 'POST', params };
  }

  // deeper static route that an encoded slash in the param position must not reach
  @get('slashy/{name}')
  static getSlashyParam(_req: VovkRequest, params: { name: string }) {
    return { handler: 'param', params };
  }

  @get('slashy/deep/route')
  static getSlashyDeep() {
    return { handler: 'deep' };
  }

  @post('with-all/{hello}')
  static async postWithAll(
    req: VovkRequest<{ isBody: true }, { simpleQueryParam: 'queryValue' }, { hello: 'world' }>,
    params: { hello: 'world' }
  ) {
    const body = await req.json();
    const simpleQueryParam = req.nextUrl.searchParams.get('simpleQueryParam');
    simpleQueryParam satisfies 'queryValue';

    // the URL's own keys and values: a nested field goes as key[0]=…
    req.nextUrl.searchParams.forEach((value, key) => {
      key satisfies string;
      value satisfies string;
    });
    req.nextUrl.searchParams.keys() satisfies IterableIterator<string>;
    req.nextUrl.searchParams.values() satisfies IterableIterator<string>;

    return { params, body, query: { simpleQueryParam } };
  }

  @post('with-all-using-req-vovk')
  static async postWithBodyAndQueryUsingReqVovk(
    req: VovkRequest<
      { isBody: true },
      { simpleQueryParam: 'queryValue'; array1: readonly ['foo']; array2: readonly ['bar', 'baz'] }
    >
  ) {
    req.vovk.meta({ isMeta1: true });
    req.vovk.meta({ isMeta2: true });

    const body = await req.vovk.body();
    const query = req.vovk.query();
    const meta = req.vovk.meta<{ isMeta1: true; isMeta2: true; xMetaHeader: { clientMeta: true } }>();

    req.vovk.meta(null);

    const metaNulled = req.vovk.meta();

    return { body, query, meta, metaNulled };
  }

  @get('nested-query')
  static getNestedQuery(req: VovkRequest<undefined, typeof NESTED_QUERY_EXAMPLE>) {
    return { query: req.vovk.query(), search: decodeURIComponent(req.nextUrl.search) };
  }

  @get('error')
  static getErrorResponse() {
    throw new HttpException(HttpStatus.BAD_REQUEST, 'This is an error', { theCause: 'This is the cause' });
  }

  @get('json-text')
  static getJsonTextResponse() {
    return new Response('{"hello": "world"}', {
      headers: {
        'Content-Type': 'text/plain',
      },
    });
  }

  @get('jsonl')
  static getJsonlResponse() {
    return new Response('{"hello": "world1"}\n{"hello": "world2"}', {
      headers: {
        'Content-Type': 'application/jsonl',
      },
    }) as unknown as JSONLinesResponder<{
      hello: string;
    }>;
  }

  @get('jsonl-text')
  static getJsonlTextResponse() {
    return new Response('{"hello": "world1"}\n{"hello": "world2"}', {
      headers: {
        'Content-Type': 'text/plain',
      },
    }) as unknown as JSONLinesResponder<{
      hello: string;
    }>;
  }
}
