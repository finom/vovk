import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import type { OpenAPIObject } from 'openapi3-ts/oas31';
import { HttpException, initSegment, operation, post, procedure, type VovkSchema } from 'vovk';
import { createRPC } from 'vovk/create-rpc';
import {
  createCodeSamples,
  openAPIToVovkSchema,
  resolveGeneratorConfigValues,
  type VovkStrictConfig,
  vovkSchemaToOpenAPI,
} from 'vovk/internal';
import { z } from 'zod';

type Method = (input?: object) => Promise<unknown>;

const readMixin = (document: object) =>
  openAPIToVovkSchema({
    source: {
      object: {
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        servers: [{ url: 'https://api.example.com' }],
        ...document,
      } as OpenAPIObject,
    },
    getModuleName: () => 'TestAPI',
    getMethodName: ({ operationObject }) => operationObject.operationId ?? 'op',
    segmentName: 'test',
  });

const handlerOf = (document: object, name = 'op') =>
  readMixin(document).segments.test.controllers.TestAPI.handlers[name];

// the request a call sends, and the answer it gets
const callMixin = async (document: object, input: object, answer: () => Response = () => Response.json({})) => {
  const API = createRPC(readMixin(document), 'test', 'TestAPI') as unknown as Record<string, Method>;
  const { fetch } = globalThis;
  let request: Request | undefined;
  globalThis.fetch = async (url, init) => {
    request = new Request(url as string, init);
    return answer();
  };
  try {
    const error = await API.op(input).then(
      () => null,
      (e: HttpException) => e
    );
    return { request: request as Request, error };
  } finally {
    globalThis.fetch = fetch;
  }
};

const jsonBody = (schema: object, mediaType = 'application/json') => ({
  requestBody: { required: true, content: { [mediaType]: { schema } } },
  responses: { 200: { description: 'ok' } },
});

describe('OpenAPI mixin — refs', () => {
  const user = { type: 'object', properties: { tag: { type: 'string' } } };
  const node = {
    type: 'object',
    properties: { children: { type: 'array', items: { $ref: '#/components/schemas/Node/properties/children' } } },
  };

  it('Reads a percent-encoded name of a generic type', () => {
    for (const [name, token] of [
      ['Page«User»', 'Page%C2%ABUser%C2%BB'],
      ['PagedResult[User]', 'PagedResult%5BUser%5D'],
      ['a/b', 'a~1b'],
    ]) {
      const { validation } = handlerOf({
        paths: { '/a': { post: jsonBody({ $ref: `#/components/schemas/${token}` }) } },
        components: { schemas: { [name]: user } },
      });
      strictEqual(validation?.body?.$ref, `#/$defs/${token}`);
      deepStrictEqual(validation?.body?.$defs?.[name], user);
      match(validation?.body?.['x-tsType'] ?? '', /^Mixins\.Test\.\w+$/);
    }
  });

  it('Puts the schema a ref into a component points to in its place, a loop of them too', () => {
    const body = (ref: string) =>
      handlerOf({
        paths: { '/a': { post: jsonBody({ type: 'object', properties: { x: { $ref: ref } } }) } },
        components: { schemas: { User: user, Node: node } },
      }).validation?.body?.properties?.x;
    deepStrictEqual(body('#/components/schemas/User/properties/tag'), { type: 'string' });
    deepStrictEqual(body('#/components/schemas/Node/properties/children'), { type: 'array', items: {} });
  });
});

describe('OpenAPI mixin — form body types', () => {
  const typeOf = (schema: object) =>
    handlerOf({
      paths: { '/a': { post: jsonBody(schema, 'multipart/form-data') } },
      components: { schemas: { Base: { type: 'object', properties: { name: { type: 'string' } } } } },
    }).validation?.body?.['x-tsType'];

  it('Puts a union in an array in brackets', () => {
    const schema = { type: 'object', properties: { units: { type: 'array', items: { enum: ['word', 'segment'] } } } };
    strictEqual(typeOf(schema), 'FormData | { units?: ("word" | "segment")[] }');
  });

  it('Keeps the fields next to allOf', () => {
    const type = typeOf({
      allOf: [{ $ref: '#/components/schemas/Base' }],
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    });
    strictEqual(type, 'FormData | ((Mixins.Test.Base) & { file: Blob })');
  });
});

describe('OpenAPI mixin — media types', () => {
  it('Sends a parameter with a JSON media type as JSON', async () => {
    const parameters = [
      {
        name: 'filter',
        in: 'query',
        required: true,
        content: { 'application/json': { schema: { type: 'object' } } },
      },
    ];
    const document = { paths: { '/a': { get: { parameters, responses: {} } } } };
    deepStrictEqual(handlerOf(document).validation?.query?.properties, { filter: { type: 'object' } });
    const { request } = await callMixin(document, { query: { filter: { a: 'x', b: [1] } } });
    strictEqual(new URL(request.url).searchParams.get('filter'), '{"a":"x","b":[1]}');
  });

  it('Sends a JSON body under the +json type the document declares', async () => {
    const document = { paths: { '/a': { patch: jsonBody({ type: 'object' }, 'application/merge-patch+json') } } };
    const { request } = await callMixin(document, { body: { title: 'a' } });
    strictEqual(request.headers.get('content-type'), 'application/merge-patch+json');
    strictEqual(await request.text(), '{"title":"a"}');
  });

  it('Types a */* response, after a JSON one', () => {
    const outputOf = (content: object) =>
      handlerOf({ paths: { '/a': { get: { responses: { 200: { description: 'ok', content } } } } } }).validation
        ?.output;
    deepStrictEqual(outputOf({ '*/*': { schema: { type: 'string' } } }), { type: 'string' });
    deepStrictEqual(
      outputOf({ '*/*': { schema: { type: 'string' } }, 'application/json': { schema: { type: 'number' } } }),
      { type: 'number' }
    );
  });
});

describe('OpenAPI mixin — error message', () => {
  const messageFor = async (body: object) => {
    const answer = () => Response.json(body, { status: 422 });
    const { error } = await callMixin({ paths: { '/a': { get: { responses: {} } } } }, {}, answer);
    ok(error instanceof HttpException);
    return error.message;
  };

  it('Is a string when the API sends a list', async () => {
    strictEqual(await messageFor({ detail: [{ msg: 'not a number' }] }), '[{"msg":"not a number"}]');
    strictEqual(await messageFor({ message: ['a', 'b'], error: 'Bad Request' }), '["a","b"]');
    strictEqual(await messageFor({ detail: 'Item not found' }), 'Item not found');
    match(await messageFor({}), /^Unknown error/);
  });
});

describe('Generated OpenAPI — query', () => {
  const parametersOf = (query: z.ZodType) => {
    class ListController {
      static list = procedure({ query }).handle(() => null);
    }
    operation({ summary: 'List' })(ListController, 'list');
    post('list')(ListController, 'list');
    const { list } = ListController;
    const schema = {
      segments: {
        '': {
          segmentName: '',
          segmentType: 'segment',
          emitSchema: true,
          controllers: {
            ListRPC: {
              rpcModuleName: 'ListRPC',
              prefix: '',
              handlers: {
                list: {
                  path: 'list',
                  httpMethod: 'POST',
                  validation: { query: list.schema.validation?.query },
                  operationObject: { summary: 'List' },
                },
              },
            },
          },
        },
      },
    } as unknown as VovkSchema;
    const { openAPIObject } = vovkSchemaToOpenAPI({
      config: undefined,
      schema,
      outputConfigs: [],
      isBundle: false,
      segmentName: '',
      projectPackageJson: undefined,
    });
    return Object.fromEntries(
      ((openAPIObject.paths?.['/api/list']?.post?.parameters ?? []) as { name: string; required: boolean }[]).map(
        ({ name, required }) => [name, required]
      )
    );
  };

  it('Lists the parameters of a union and an intersection', () => {
    const by = z.discriminatedUnion('by', [
      z.object({ by: z.literal('email'), email: z.string() }),
      z.object({ by: z.literal('name'), name: z.string() }),
    ]);
    deepStrictEqual(parametersOf(by), { by: true, email: false, name: false });
    deepStrictEqual(parametersOf(z.intersection(by, z.object({ page: z.string() }))), {
      by: true,
      email: false,
      name: false,
      page: true,
    });
  });
});

describe('Code samples', () => {
  const sampleOf = (body: z.ZodType, contentType?: string) =>
    createCodeSamples({
      handlerName: 'create',
      handlerSchema: {
        path: '',
        httpMethod: 'POST',
        validation: {
          body: { ...z.toJSONSchema(body), ...(contentType && { 'x-contentType': [contentType] }) } as never,
        },
      },
      controllerSchema: { rpcModuleName: 'OrderRPC', prefix: '', handlers: {} } as never,
      package: { name: 'app' },
      config: {},
    });

  it('Show a number the schema takes', async () => {
    const numbers = {
      id: z.number().int().positive(),
      price: z.number().positive(),
      ratio: z.number().gt(0).lt(1),
      temperature: z.number().lt(0),
      page: z.number().int().min(3),
      any: z.number().int(),
      cents: z.number().gt(0).multipleOf(0.5),
    };
    const { ts } = sampleOf(z.object(numbers));
    for (const [name, schema] of Object.entries(numbers)) {
      const value = Number(new RegExp(`${name}: (-?[\\d.]+)`).exec(ts)?.[1]);
      ok(schema.safeParse(value).success, `${name}: ${value}`);
    }
  });

  it('Fill the form of a body that is a $ref', () => {
    const body = z.object({ title: z.string(), file: z.file() }).meta({ id: 'SweepUpload' });
    const { ts, rs } = sampleOf(
      z.lazy(() => body),
      'multipart/form-data'
    );
    ok(ts.includes('formData.append("title"') && ts.includes('formData.append("file"'), ts);
    ok(rs.includes('.text("title"') && rs.includes('.part("file"'), rs);
  });
});

describe('reExports of a composed client', () => {
  it('Leave out the ones of a segment the client leaves out', () => {
    const config = {
      outputConfig: { segments: { admin: { reExports: { ADMIN: './admin' } }, web: { reExports: { WEB: './web' } } } },
    } as unknown as VovkStrictConfig;
    const options = { config, outputConfigs: [], segmentName: null, isBundle: false, projectPackageJson: undefined };
    deepStrictEqual(resolveGeneratorConfigValues({ ...options, segmentNames: ['', 'web'] }).reExports, {
      WEB: './web',
    });
  });
});

describe('A procedure that takes only a +json type', () => {
  it('Is called with that type', async () => {
    class NoteController {
      static merge = procedure({
        contentType: 'application/merge-patch+json',
        body: z.object({ title: z.string() }),
      }).handle(({ vovk }) => vovk.body());
    }
    post('merge')(NoteController, 'merge');
    const { POST } = initSegment({ segmentName: 'plus-json', controllers: { NoteRPC: NoteController } });
    const schema = {
      segments: {
        'plus-json': {
          segmentName: 'plus-json',
          emitSchema: true,
          controllers: {
            NoteRPC: {
              rpcModuleName: 'NoteRPC',
              prefix: '',
              handlers: {
                merge: { path: 'merge', httpMethod: 'POST', validation: NoteController.merge.schema.validation },
              },
            },
          },
        },
      },
    } as unknown as VovkSchema;
    const NoteRPC = createRPC(schema, 'plus-json', 'NoteRPC') as unknown as Record<string, Method>;
    const { fetch } = globalThis;
    globalThis.fetch = (url, init) =>
      POST(new Request(url as string, init), { params: Promise.resolve({ vovk: ['merge'] }) });
    try {
      deepStrictEqual(await NoteRPC.merge({ body: { title: 'a' }, apiRoot: 'http://localhost/api' }), { title: 'a' });
    } finally {
      globalThis.fetch = fetch;
    }
  });
});
