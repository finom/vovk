import { deepStrictEqual, match, ok, rejects, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import {
  deriveTools,
  get,
  HttpException,
  HttpStatus,
  initSegment,
  post,
  procedure,
  ToModelOutput,
  type VovkErrorFormat,
} from 'vovk';
import { createRPC } from 'vovk/create-rpc';
import { z } from 'zod';
import { validateOnClient } from '../../../vovk-ajv/index.js';
import { vovkApp } from '../../dist/core/vovk-app.js';
import type { VovkErrorResponse } from '../../dist/types/core.js';

// the schema a generated client carries for another API: GET customers/{id}, with a params schema
const billingSchema = {
  segments: {
    '': {
      segmentName: '',
      emitSchema: true,
      controllers: {
        BillingRPC: {
          rpcModuleName: 'BillingRPC',
          prefix: 'customers',
          handlers: {
            get: {
              path: '{id}',
              httpMethod: 'GET',
              validation: {
                params: { type: 'object', properties: { id: { type: 'string', pattern: '^cus_' } }, required: ['id'] },
              },
            },
          },
        },
      },
    },
  },
};
const BillingRPC = createRPC(billingSchema, '', 'BillingRPC', undefined, { validateOnClient }) as unknown as {
  get: (input: { params: { id: string }; apiRoot: string }) => Promise<unknown>;
};
// a credential in the API root, as a bot API takes it
const billingApiRoot = 'https://billing.example/bot123456:SECRET-TOKEN';

// drives the dispatcher directly so NODE_ENV can be toggled per case
class ErrorResponseController {
  static internal = () => {
    throw new Error('connect ECONNREFUSED 10.0.3.14:5432', { cause: { host: 'internal-db.local' } });
  };

  static expected = () => {
    throw new HttpException(HttpStatus.PAYMENT_REQUIRED, 'Not enough credits', { need: 10 });
  };

  static streamInternal = async function* () {
    yield { n: 1 };
    throw new Error('connect ECONNREFUSED 10.0.3.14:5432');
  };

  static streamExpected = async function* () {
    yield { n: 1 };
    throw new HttpException(HttpStatus.PAYMENT_REQUIRED, 'Not enough credits');
  };

  // a handler that answers with what another API sent, through that API's vovk client
  static clientNetworkFailure = async () =>
    Response.json(await BillingRPC.get({ params: { id: 'cus_1' }, apiRoot: billingApiRoot }));

  static clientValidationFailure = async () =>
    Response.json(await BillingRPC.get({ params: { id: 'not-a-customer-7f3a' }, apiRoot: billingApiRoot }));

  static streamClientNetworkFailure = async function* () {
    yield { n: 1 };
    yield await BillingRPC.get({ params: { id: 'cus_1' }, apiRoot: billingApiRoot });
  };
}

const onErrorCalls: string[] = [];

type ControllerKey = Parameters<(typeof vovkApp.routes.GET)['set']>[0];

vovkApp.setSegment('error-response-test', {
  controllers: new Set([ErrorResponseController as unknown as ControllerKey]),
  onError: (e: Error) => {
    onErrorCalls.push(e.message);
  },
});

vovkApp.routes.GET.set(ErrorResponseController as unknown as ControllerKey, {
  internal: ErrorResponseController.internal,
  expected: ErrorResponseController.expected,
  'stream-internal': ErrorResponseController.streamInternal,
  'stream-expected': ErrorResponseController.streamExpected,
  'client-network-failure': ErrorResponseController.clientNetworkFailure,
  'client-validation-failure': ErrorResponseController.clientValidationFailure,
  'stream-client-network-failure': ErrorResponseController.streamClientNetworkFailure,
});

const call = async (route: string) => {
  const req = new Request(`http://localhost/api/${route}`);
  const response = await vovkApp.GET(req, { params: Promise.resolve({ vovk: [route] }) }, 'error-response-test');
  return { status: response.status, body: (await response.json()) as VovkErrorResponse };
};

const callStream = async (route: string) => {
  const req = new Request(`http://localhost/api/${route}`);
  const response = await vovkApp.GET(req, { params: Promise.resolve({ vovk: [route] }) }, 'error-response-test');
  const lines = (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { status: response.status, lines };
};

const withNodeEnv = async (value: string, fn: () => Promise<void>) => {
  // NODE_ENV is typed read-only by the next types, override it for the duration of the case
  const env = process.env as Record<string, string | undefined>;
  const original = env.NODE_ENV;
  env.NODE_ENV = value;
  try {
    await fn();
  } finally {
    env.NODE_ENV = original;
  }
};

// fetch() as it fails when the host can't be reached
const withUnreachableHost = async (fn: () => Promise<void>) => {
  const original = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'));
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
};

describe('Error response details', () => {
  it('Hides the message and cause of an internal error in production', async () => {
    await withNodeEnv('production', async () => {
      const { status, body } = await call('internal');

      strictEqual(status, 500);
      deepStrictEqual(body, {
        statusCode: 500,
        message: 'Internal server error',
        isError: true,
      } satisfies VovkErrorResponse);
    });
  });

  it('Keeps the status and message of an HttpException in production, and its cause on the server', async () => {
    await withNodeEnv('production', async () => {
      const { status, body } = await call('expected');

      strictEqual(status, 402);
      deepStrictEqual(body, {
        statusCode: 402,
        message: 'Not enough credits',
        isError: true,
      } satisfies VovkErrorResponse);
    });
  });

  it('Keeps the message of an internal error outside production, and its cause on the server', async () => {
    await withNodeEnv('development', async () => {
      const { status, body } = await call('internal');

      strictEqual(status, 500);
      deepStrictEqual(body, {
        statusCode: 500,
        message: 'connect ECONNREFUSED 10.0.3.14:5432',
        isError: true,
      } satisfies VovkErrorResponse);
    });
  });

  it('Hides the reason of an internal error thrown mid stream in production', async () => {
    await withNodeEnv('production', async () => {
      const { status, lines } = await callStream('stream-internal');

      // headers are already sent when a generator throws, so the status stays 200
      strictEqual(status, 200);
      deepStrictEqual(lines, [{ n: 1 }, { isError: true, reason: 'Internal server error' }]);
    });
  });

  it('Keeps an HttpException reason thrown mid stream', async () => {
    await withNodeEnv('production', async () => {
      const { lines } = await callStream('stream-expected');

      deepStrictEqual(lines, [{ n: 1 }, { isError: true, reason: 'Not enough credits', statusCode: 402 }]);
    });
  });

  it('Keeps a mid stream reason outside production', async () => {
    await withNodeEnv('development', async () => {
      const { lines } = await callStream('stream-internal');

      deepStrictEqual(lines, [{ n: 1 }, { isError: true, reason: 'connect ECONNREFUSED 10.0.3.14:5432' }]);
    });
  });

  it('Calls the controller onError hook when a generator throws', async () => {
    onErrorCalls.length = 0;
    await withNodeEnv('production', async () => {
      await callStream('stream-internal');
    });

    deepStrictEqual(onErrorCalls, ['connect ECONNREFUSED 10.0.3.14:5432']);
  });

  it('Hides the URL and the credential of a vovk client call that failed to connect in production', async () => {
    await withUnreachableHost(() =>
      withNodeEnv('production', async () => {
        const { status, body } = await call('client-network-failure');
        const text = JSON.stringify(body);

        strictEqual(status, 500);
        ok(!text.includes('SECRET-TOKEN') && !text.includes('billing.example'), text);
      })
    );
  });

  it('Hides the URL and the credential of a vovk client call that failed to connect mid stream in production', async () => {
    await withUnreachableHost(() =>
      withNodeEnv('production', async () => {
        const { lines } = await callStream('stream-client-network-failure');
        const text = JSON.stringify(lines);

        deepStrictEqual(lines[0], { n: 1 });
        strictEqual(lines[1]?.isError, true);
        ok(!text.includes('SECRET-TOKEN') && !text.includes('billing.example'), text);
      })
    );
  });

  it('Hides the input and the URL of a failed client-side validation in production', async () => {
    await withUnreachableHost(() =>
      withNodeEnv('production', async () => {
        const { status, body } = await call('client-validation-failure');
        const text = JSON.stringify(body);

        strictEqual(status, 500);
        ok(!text.includes('not-a-customer-7f3a'), text);
        ok(!text.includes('SECRET-TOKEN') && !text.includes('billing.example'), text);
      })
    );
  });
});

describe('The cause of an error', () => {
  const cause = { need: 10 };
  const error = new HttpException(HttpStatus.PAYMENT_REQUIRED, 'Not enough credits', cause);
  const body = { statusCode: 402, message: 'Not enough credits', isError: true };
  class CreditController {
    static spend = () => {
      throw error;
    };
    static stream = async function* () {
      yield { n: 1 };
      throw error;
    };
    static save = procedure({ body: z.object({ tags: z.array(z.string()) }) }).handle(() => 'ok');
    static tool = procedure({ operationObject: { summary: 'Spend' } }).handle(() => {
      throw error;
    });
  }
  get('spend')(CreditController, 'spend');
  get('stream')(CreditController, 'stream');
  post('save')(CreditController, 'save');
  const controllers = { CreditRPC: CreditController };
  const request = async (segmentName: string, path: string, options: object, init?: RequestInit) => {
    const handlers = initSegment({ segmentName, controllers, ...options });
    const method = init ? 'POST' : 'GET';
    const req = new Request(`http://localhost/api/${path}`, { method, ...init });
    return (await handlers[method](req, { params: Promise.resolve({ vovk: [path] }) })).text();
  };
  const invalid = {
    body: JSON.stringify({ tags: Array(30).fill(1) }),
    headers: { 'content-type': 'application/json' },
  };

  it('Stays on the server, where onError gets it', async () => {
    const seen: unknown[] = [];
    const options = { onError: (e: Error) => void seen.push(e.cause) };
    deepStrictEqual(error.toJSON(), body);
    deepStrictEqual(JSON.parse(await request('cause-default', 'spend', options)), body);
    strictEqual(seen[0], cause);
    strictEqual(
      await request('cause-default', 'stream', options),
      '{"n":1}\n{"isError":true,"reason":"Not enough credits","statusCode":402}\n'
    );
    const { message, ...rest } = JSON.parse(await request('cause-default', 'save', options, invalid));
    deepStrictEqual(rest, { statusCode: 400, isError: true });
    match(message, /^Validation failed\. Invalid body: .* at tags\.0, .*, and 10 more$/);
    strictEqual((seen[2] as { issues: unknown[] }).issues.length, 30);
  });

  it('Stays out of the output of a derived tool', async () => {
    const run = (toModelOutput?: never) =>
      deriveTools({ modules: { C: { tool: CreditController.tool } }, toModelOutput })[0].execute({});
    deepStrictEqual(await run(), { error: 'Not enough credits' });
    deepStrictEqual(await run(ToModelOutput.MCP as never), {
      content: [{ type: 'text', text: 'Not enough credits' }],
      isError: true,
    });
    await rejects(
      async () => run(ToModelOutput.RAW as never),
      (e: HttpException) => {
        deepStrictEqual(JSON.parse(JSON.stringify(e)), body);
        return true;
      }
    );
  });

  it('Goes to the client when the error format adds it, a validation error with its first 20 issues', async () => {
    // no parse: the client reads the default shape, a cause included
    const errorFormat: Parameters<typeof initSegment>[0]['errorFormat'] = {
      format: (e) => ({ ...e.toJSON(), cause: e.cause }),
    };
    deepStrictEqual(JSON.parse(await request('cause-format', 'spend', { errorFormat })), { ...body, cause });
    const { issues } = JSON.parse(await request('cause-format', 'save', { errorFormat }, invalid)).cause;
    strictEqual(issues.length, 20);
    deepStrictEqual(issues[0].path, ['tags', 0]);
  });
});

describe('Error response headers', () => {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'content-length': '13',
    'content-encoding': 'identity',
    'content-language': 'en',
    'content-disposition': 'inline',
    'content-range': 'bytes 0-12/13',
    'content-location': '/page',
    'content-md5': 'Q2hlY2sgSW50ZWdyaXR5IQ==',
    'Cache-Control': 'public, s-maxage=3600',
    'cdn-cache-control': 'max-age=60',
    'Vercel-CDN-Cache-Control': 'max-age=60',
    'surrogate-control': 'max-age=60',
    age: '10',
    ETag: '"1"',
    'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
    expires: 'Thu, 01 Jan 2099 00:00:00 GMT',
    'x-custom': 'kept',
    'Content-Security-Policy': "default-src 'none'",
    'content-security-policy-report-only': "script-src 'none'",
    'X-Content-Type-Options': 'nosniff',
  };
  class PageController {
    static fail = () => {
      throw new HttpException(HttpStatus.NOT_FOUND, 'No page <img src=x>');
    };
    static page = () => new Response('<h1>Page</h1>');
  }
  get('fail', { cors: true, headers })(PageController, 'fail');
  get('page', { cors: true, headers })(PageController, 'page');

  const request = async (segmentName: string, path: string, format?: VovkErrorFormat['format']) => {
    const errorFormat = format && { format, parse: () => null };
    const { GET } = initSegment({ segmentName, controllers: { PageRPC: PageController }, errorFormat });
    return GET(new Request(`http://localhost/api/${path}`), { params: Promise.resolve({ vovk: [path] }) });
  };
  // the CORS header of the route stays, as a browser hides the error from the client without it, and so does its CSP
  const kept = {
    'content-security-policy': "default-src 'none'",
    'content-security-policy-report-only': "script-src 'none'",
    'access-control-allow-headers': 'content-type, content-disposition, authorization, x-meta',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    'x-custom': 'kept',
  };

  it('Are JSON ones, with no content or cache header of the route', async () => {
    const response = await request('error-headers', 'fail');
    strictEqual(response.status, 404);
    deepStrictEqual(Object.fromEntries(response.headers), { ...kept, 'content-type': 'application/json' });
    // a route that is not found has them too
    deepStrictEqual(Object.fromEntries((await request('error-headers', 'nothing')).headers), {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
    });
  });

  it('Are the same for a body of the error format', async () => {
    const response = await request('error-headers-format', 'fail', ({ message }) => ({ message }));
    deepStrictEqual(Object.fromEntries(response.headers), { ...kept, 'content-type': 'application/json' });
  });

  it('Keep the ones of a Response the error format returns', async () => {
    const own = { 'content-type': 'application/problem+json', 'cache-control': 'no-store' };
    const problem = await request('error-headers-response', 'fail', () => new Response('{}', { headers: own }));
    deepStrictEqual(Object.fromEntries(problem.headers), { ...kept, ...own });

    const bytes = new TextEncoder().encode('{}');
    const untyped = await request('error-headers-untyped', 'fail', () => new Response(bytes));
    deepStrictEqual(Object.fromEntries(untyped.headers), { ...kept, 'content-type': 'application/json' });
  });

  it('Leave a successful answer its headers', async () => {
    const response = await request('error-headers-success', 'page');
    strictEqual(response.headers.get('cache-control'), 'public, s-maxage=3600');
    strictEqual(response.headers.get('etag'), '"1"');
  });
});

describe('Headers of a route', () => {
  class HeaderController {
    static csv = () => 'a,b';
    static stream = async function* () {
      yield { n: 1 };
    };
  }
  const headers = { 'Content-Type': 'text/csv', 'Access-Control-Allow-Origin': 'https://app.example' };
  get('csv', { cors: true, headers })(HeaderController, 'csv');
  get('stream', { cors: true, headers })(HeaderController, 'stream');
  const { GET, OPTIONS } = initSegment({ segmentName: 'header-case', controllers: { HeaderRPC: HeaderController } });
  const params = (path: string) => ({ params: Promise.resolve({ vovk: [path] }) });

  it('Replace the built-in ones whatever their case', async () => {
    const response = await GET(new Request('http://localhost/api/csv'), params('csv'));
    strictEqual(response.headers.get('content-type'), 'text/csv');
    strictEqual(response.headers.get('access-control-allow-origin'), 'https://app.example');

    const preflight = await OPTIONS(
      new Request('http://localhost/api/csv', {
        method: 'OPTIONS',
        headers: { 'access-control-request-method': 'GET' },
      }),
      params('csv')
    );
    strictEqual(preflight.headers.get('access-control-allow-origin'), 'https://app.example');

    const stream = await GET(new Request('http://localhost/api/stream'), params('stream'));
    strictEqual(stream.headers.get('access-control-allow-origin'), 'https://app.example');
    ok(!stream.headers.get('content-type')?.includes('text/csv'), stream.headers.get('content-type') ?? '');
    await stream.text();
  });
});

describe('Cache headers of a route', () => {
  class CachedController {
    static ok = () => new Response('ok');
    static unavailable = () => new Response('down', { status: 503 });
    static ownCache = () => new Response('gone', { status: 410, headers: { 'cache-control': 'max-age=5' } });
    static thrown = () => {
      throw new HttpException(HttpStatus.SERVICE_UNAVAILABLE, 'down');
    };
    static stream = async function* () {
      yield 1;
    };
  }
  const headers = {
    'cache-control': 'public, max-age=60',
    'cloudflare-cdn-cache-control': 'max-age=60',
    'x-custom': 'kept',
    vary: 'Cookie',
  };
  for (const name of ['ok', 'unavailable', 'ownCache', 'thrown', 'stream'] as const) {
    get(name, { headers })(CachedController, name);
  }
  const { GET } = initSegment({ segmentName: 'cached', controllers: { CachedRPC: CachedController } });
  const request = (path: string) =>
    GET(new Request(`http://localhost/api/${path}`), { params: Promise.resolve({ vovk: [path] }) });

  it('Stay off an error answer, returned or thrown', async () => {
    strictEqual((await request('ok')).headers.get('cache-control'), 'public, max-age=60');
    for (const path of ['unavailable', 'thrown']) {
      const response = await request(path);
      strictEqual(response.headers.get('cache-control'), null, path);
      strictEqual(response.headers.get('cloudflare-cdn-cache-control'), null, path);
      strictEqual(response.headers.get('x-custom'), 'kept', path);
    }
    strictEqual((await request('ownCache')).headers.get('cache-control'), 'max-age=5');
  });

  it('Keep no-store on an error, and Vary once on a Response sent twice', async () => {
    const reused = new Response(null, { status: 404, headers: { vary: 'Accept' } });
    class PrivateController {
      static missing = () => reused;
      static thrown = () => {
        throw new HttpException(HttpStatus.NOT_FOUND, 'gone');
      };
    }
    for (const name of ['missing', 'thrown'] as const) {
      get(name, { headers: { 'cache-control': 'private, no-store', vary: 'Origin, accept' } })(PrivateController, name);
    }
    const handlers = initSegment({ segmentName: 'private', controllers: { PrivateRPC: PrivateController } });
    const send = (path: string) =>
      handlers.GET(new Request('http://localhost/api'), { params: Promise.resolve({ vovk: [path] }) });
    await send('missing');
    const response = await send('missing');
    strictEqual(response.headers.get('vary'), 'Accept, Origin');
    strictEqual(response.headers.get('cache-control'), 'private, no-store');
    strictEqual((await send('thrown')).headers.get('cache-control'), 'private, no-store');
  });

  it('Come with a Vary: Accept on a stream, next to what the route varies on', async () => {
    const response = await request('stream');
    strictEqual(response.headers.get('vary'), 'Accept, Cookie');
    strictEqual(response.headers.get('cache-control'), 'public, max-age=60');
    await response.text();
  });
});
