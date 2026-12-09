import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import {
  get,
  HttpException,
  HttpStatus,
  initSegment,
  operation,
  post,
  procedure,
  type VovkErrorFormat,
  type VovkSchema,
} from 'vovk';
import { createRPC } from 'vovk/create-rpc';
import { z } from 'zod';
import { getSchema } from '../../dist/core/get-schema.js';

type Handlers = ReturnType<typeof initSegment>;

class ApiError extends HttpException {
  code: string;
  constructor(statusCode: HttpStatus, code: string, message: string) {
    super(statusCode, message);
    this.code = code;
  }
}

type ErrorBody = { error: { code: string; message: string; details?: unknown } };

const errorFormat = {
  format: (error) => ({
    error: {
      code: error instanceof ApiError ? error.code : `HTTP_${error.statusCode}`,
      message: error.message,
      ...(error.cause === undefined ? {} : { details: error.cause }),
    },
  }),
  parse: ({ error }, response) => Object.assign(new ApiError(response.status, error.code, error.message), error),
  schema: {
    type: 'object',
    properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } },
  },
} satisfies VovkErrorFormat<ErrorBody>;

class ItemController {
  static taken = () => {
    throw new ApiError(HttpStatus.CONFLICT, 'NAME_TAKEN', 'Name taken');
  };
  static plain = () => {
    throw new HttpException(HttpStatus.FORBIDDEN, 'No access', { reason: 'role' });
  };
  static broken = () => {
    throw new Error('secret detail');
  };
  static create = procedure({ body: z.object({ name: z.string() }) }).handle(async (req) => req.vovk.body());
  static documented = procedure().handle(() => ({ ok: true }));
  static ok = () => ({ ok: true });
}
get('taken')(ItemController, 'taken');
get('plain')(ItemController, 'plain');
get('broken')(ItemController, 'broken');
post('create')(ItemController, 'create');
operation.error(HttpStatus.CONFLICT, 'Name taken')(ItemController, 'documented');
get('documented')(ItemController, 'documented');
get('ok')(ItemController, 'ok');

const controllers = { ItemRPC: ItemController };
const options = { segmentName: 'formatted', controllers, errorFormat };
const handlers = initSegment(options);
// the same controllers in a segment without a format
const plainHandlers = initSegment({ segmentName: 'plain', controllers });

const call = (target: Handlers, method: keyof Handlers, url: string, init?: RequestInit) => {
  const req = new Request(`http://localhost/api/formatted/${url}`, { method, ...init });
  Object.defineProperty(req, 'nextUrl', { value: new URL(req.url) });
  const vovk = new URL(req.url).pathname.split('/').slice(3).filter(Boolean);
  return target[method](req, { params: Promise.resolve({ vovk }) });
};
const body = async (target: Handlers, method: keyof Handlers, url: string, init?: RequestInit) => {
  const response = await call(target, method, url, init);
  return { status: response.status, body: await response.json() };
};

await describe('Error format on the server', async () => {
  await it('Writes a thrown HttpException, its subclass with its own fields', async () => {
    deepStrictEqual(await body(handlers, 'GET', 'taken'), {
      status: 409,
      body: { error: { code: 'NAME_TAKEN', message: 'Name taken' } },
    });
    deepStrictEqual(await body(handlers, 'GET', 'plain'), {
      status: 403,
      body: { error: { code: 'HTTP_403', message: 'No access', details: { reason: 'role' } } },
    });
  });

  await it('Writes failed validation, a missing route, a wrong method and a bad x-meta header', async () => {
    const invalid = await body(handlers, 'POST', 'create', {
      body: JSON.stringify({ name: 1 }),
      headers: { 'content-type': 'application/json' },
    });
    strictEqual(invalid.status, 400);
    strictEqual(invalid.body.error.code, 'HTTP_400');
    ok(Array.isArray(invalid.body.error.details?.issues), JSON.stringify(invalid.body));

    const missing = await body(handlers, 'GET', 'nothing');
    strictEqual(missing.status, 404);
    deepStrictEqual(Object.keys(missing.body), ['error']);
    strictEqual(missing.body.error.code, 'HTTP_404');

    const wrongMethod = await call(handlers, 'DELETE', 'taken');
    strictEqual(wrongMethod.status, 405);
    strictEqual(wrongMethod.headers.get('allow'), 'GET, HEAD');
    strictEqual((await wrongMethod.json()).error.code, 'HTTP_405');

    const badMeta = await body(handlers, 'GET', 'ok', { headers: { 'x-meta': '{' } });
    deepStrictEqual([badMeta.status, badMeta.body.error.code], [400, 'HTTP_400']);
  });

  await it('Writes an internal error as 500, with the message the default shape would send', async () => {
    const broken = await body(handlers, 'GET', 'broken');
    deepStrictEqual(
      [broken.status, broken.body.error.code, broken.body.error.message],
      [500, 'HTTP_500', 'secret detail']
    );
    const env = process.env as Record<string, string | undefined>;
    const previous = env.NODE_ENV;
    env.NODE_ENV = 'production';
    const error = console.error;
    console.error = () => {};
    try {
      const masked = await body(handlers, 'GET', 'broken');
      deepStrictEqual(masked.body, { error: { code: 'HTTP_500', message: 'Internal server error' } });
    } finally {
      env.NODE_ENV = previous;
      console.error = error;
    }
  });

  await it('Leaves successful answers, and the errors of a segment without a format', async () => {
    deepStrictEqual(await body(handlers, 'GET', 'ok'), { status: 200, body: { ok: true } });
    deepStrictEqual(await body(plainHandlers, 'GET', 'taken'), {
      status: 409,
      body: { statusCode: 409, message: 'Name taken', isError: true },
    });
  });

  await it('Sends a Response the format returns, with the headers the answer needs', async () => {
    class ProblemController {
      static fail = () => {
        throw new HttpException(HttpStatus.I_AM_A_TEAPOT, 'Teapot');
      };
    }
    get('fail', { cors: true })(ProblemController, 'fail');
    const problem = initSegment({
      segmentName: 'problem',
      controllers: { ProblemRPC: ProblemController },
      errorFormat: {
        format: (error) =>
          new Response(JSON.stringify({ title: error.message, status: error.statusCode }), {
            status: error.statusCode === 405 ? 404 : error.statusCode,
            headers: { 'content-type': 'application/problem+json' },
          }),
        parse: () => new Error('unused'),
      },
    });
    const failed = await call(problem, 'GET', 'fail');
    strictEqual(failed.status, 418);
    strictEqual(failed.headers.get('content-type'), 'application/problem+json');
    strictEqual(failed.headers.get('access-control-allow-origin'), '*');
    deepStrictEqual(await failed.json(), { title: 'Teapot', status: 418 });
    // the format may change the status too
    const wrongMethod = await call(problem, 'POST', 'fail');
    strictEqual(wrongMethod.status, 404);
    strictEqual(wrongMethod.headers.get('allow'), 'GET, HEAD, OPTIONS');
  });

  await it('Falls back to the default shape when the format throws, and tells onError', async () => {
    const seen: unknown[] = [];
    class FailController {
      static fail = () => {
        throw new HttpException(HttpStatus.BAD_REQUEST, 'Bad');
      };
    }
    get('fail')(FailController, 'fail');
    const failing = initSegment({
      segmentName: 'failing-format',
      controllers: { FailRPC: FailController },
      onError: (error) => void seen.push(error.message),
      errorFormat: {
        format: () => {
          throw new Error('format failed');
        },
        parse: () => new Error('unused'),
      },
    });
    deepStrictEqual(await body(failing, 'GET', 'fail'), {
      status: 400,
      body: { statusCode: 400, message: 'Bad', isError: true },
    });
    deepStrictEqual(seen, ['Bad', 'format failed']);
  });

  await it('Puts its schema under the error responses @operation.error documents', async () => {
    const formatted = await getSchema(options);
    const plain = await getSchema({ segmentName: 'plain', controllers });
    type Documented = Record<string, { description: string; content: Record<string, { schema: unknown }> }>;
    const schemaOf = (schema: Awaited<ReturnType<typeof getSchema>>) => {
      const { operationObject } = schema.controllers.ItemRPC.handlers.documented;
      return (operationObject as { responses: Documented }).responses[409];
    };
    deepStrictEqual(schemaOf(formatted).content['application/json'].schema, errorFormat.schema);
    strictEqual(schemaOf(formatted).description, '409 Conflict');
    ok('allOf' in (schemaOf(plain).content['application/json'].schema as object));
  });
});

await describe('Error format on the client', async () => {
  const segmentSchema = await getSchema(options);
  const schema = {
    $schema: 'https://vovk.dev/api/schema/v4/schema.json',
    segments: { formatted: segmentSchema },
  } as unknown as VovkSchema;

  // the client's fetch goes straight to the segment
  const withFetch = async <T>(target: Handlers, run: () => Promise<T>) => {
    const { fetch: realFetch } = globalThis;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET') as keyof Handlers;
      return call(target, method, url.pathname.split('/').slice(3).join('/'), init);
    }) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  type ItemRPC = {
    taken: () => Promise<unknown>;
    plain: () => Promise<unknown>;
    ok: () => Promise<{ ok: boolean }>;
    create: (input: { body: unknown; disableClientValidation?: boolean }) => Promise<unknown>;
  };
  const rpc = (rpcOptions: Record<string, unknown>) =>
    createRPC(schema, 'formatted', 'ItemRPC', undefined, {
      apiRoot: 'http://localhost/api',
      ...rpcOptions,
    }) as unknown as ItemRPC;

  await it('Throws what parse returns, the error the server threw', async () => {
    const ItemRPC = rpc({ errorFormat });
    await withFetch(handlers, async () => {
      await rejects(ItemRPC.taken(), (error: ApiError) => {
        ok(error instanceof ApiError);
        deepStrictEqual([error.statusCode, error.code, error.message], [409, 'NAME_TAKEN', 'Name taken']);
        return true;
      });
      await rejects(ItemRPC.plain(), (error: ApiError & { details?: unknown }) => {
        deepStrictEqual([error.statusCode, error.code, error.details], [403, 'HTTP_403', { reason: 'role' }]);
        return true;
      });
      await rejects(ItemRPC.create({ body: { name: 1 }, disableClientValidation: true }), (error: ApiError) => {
        deepStrictEqual([error.statusCode, error.code], [400, 'HTTP_400']);
        return true;
      });
      deepStrictEqual(await ItemRPC.ok(), { ok: true });
    });
  });

  await it('Takes the module promise the generated client passes, and a format per call', async () => {
    const ItemRPC = rpc({ errorFormat: Promise.resolve({ errorFormat }) });
    await withFetch(handlers, async () => {
      await rejects(ItemRPC.taken(), (error: ApiError) => error instanceof ApiError && error.code === 'NAME_TAKEN');
    });
    const PlainRPC = rpc({}) as unknown as { taken: (input: object) => Promise<unknown> };
    await withFetch(handlers, async () => {
      await rejects(
        PlainRPC.taken({ errorFormat: { parse: () => new Error('per call') } }),
        (error: Error) => error.message === 'per call'
      );
    });
  });

  await it('Without a format, finds no message in a body of another shape', async () => {
    const ItemRPC = rpc({});
    await withFetch(handlers, async () => {
      await rejects(ItemRPC.taken(), (error: HttpException) => {
        strictEqual(error.statusCode, 409);
        strictEqual(error.message, 'Unknown error at defaultHandler');
        return true;
      });
    });
  });

  await it('Hands parse a body that is no JSON as text', async () => {
    const ItemRPC = rpc({
      errorFormat: {
        parse: (text: unknown, response: Response) => new HttpException(response.status, `text: ${String(text)}`),
      },
    });
    const { fetch: realFetch } = globalThis;
    for (const contentType of ['text/plain', 'application/json']) {
      globalThis.fetch = (async () =>
        new Response('gateway down', { status: 502, headers: { 'content-type': contentType } })) as typeof fetch;
      try {
        await rejects(ItemRPC.taken(), (error: HttpException) => {
          deepStrictEqual([error.statusCode, error.message], [502, 'text: gateway down'], contentType);
          return true;
        });
      } finally {
        globalThis.fetch = realFetch;
      }
    }
  });
});
