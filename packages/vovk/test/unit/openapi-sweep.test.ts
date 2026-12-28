import { deepStrictEqual, match, ok, strictEqual, throws } from 'node:assert';
import { describe, it } from 'node:test';
import type { OpenAPIObject } from 'openapi3-ts/oas31';
import { deriveTools, HttpException, initSegment, operation, post, procedure, type VovkSchema } from 'vovk';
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

  it('Makes a component of the schema a ref into a component points to', () => {
    const document = (ref: string) => ({
      paths: { '/a': { post: jsonBody({ type: 'object', properties: { x: { $ref: ref } } }) } },
      components: { schemas: { User: user, Node: node, User_tag: { type: 'number' } } },
    });
    const { segments } = readMixin(document('#/components/schemas/User/properties/tag'));
    const { body } = segments.test.controllers.TestAPI.handlers.op.validation ?? {};
    deepStrictEqual(body?.properties?.x, { $ref: '#/$defs/User_tag_2', 'x-tsType': 'Mixins.Test.UserTag2' });
    deepStrictEqual(body?.$defs, { User_tag_2: { type: 'string' } });
    deepStrictEqual(segments.test.meta?.openAPIObject?.components?.schemas?.User_tag_2, { type: 'string' });

    const looped = handlerOf(document('#/components/schemas/Node/properties/children')).validation?.body;
    deepStrictEqual(looped?.$defs?.Node_children, {
      type: 'array',
      items: { $ref: '#/$defs/Node_children', 'x-tsType': 'Mixins.Test.NodeChildren' },
    });
    // a ref to nothing takes anything
    strictEqual(
      'x-tsType' in
        (handlerOf(document('#/components/schemas/User/properties/no')).validation?.body?.properties?.x ?? {}),
      false
    );
  });

  it('Keeps entities that refer to each other small', () => {
    // as a bundler joins them when only one of them is a component
    const names = Array.from({ length: 30 }, (_, i) => `e${i}`);
    const link = (name: string) => ({ $ref: `#/components/schemas/Root/properties/${name}` });
    const entity = { type: 'object', properties: Object.fromEntries(names.map((name) => [name, link(name)])) };
    const Root = { type: 'object', properties: Object.fromEntries(names.map((name) => [name, entity])) };
    const schema = readMixin({
      paths: { '/a': { post: jsonBody({ $ref: '#/components/schemas/Root' }) } },
      components: { schemas: { Root } },
    });
    ok(JSON.stringify(schema).length < 500_000);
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

  it('Types a */* response, after a JSON one, unless it is text or a file', () => {
    const outputOf = (content: object) =>
      handlerOf({ paths: { '/a': { get: { responses: { 200: { description: 'ok', content } } } } } }).validation
        ?.output;
    deepStrictEqual(outputOf({ '*/*': { schema: { type: 'number' } } }), { type: 'number' });
    strictEqual(outputOf({ '*/*': { schema: { type: 'string' } } }), undefined);
    strictEqual(outputOf({ '*/*': { schema: { type: 'string', format: 'binary' } } }), undefined);
    deepStrictEqual(
      outputOf({ '*/*': { schema: { type: 'string' } }, 'application/json': { schema: { type: 'number' } } }),
      { type: 'number' }
    );
  });
});

describe('OpenAPI mixin — bodies', () => {
  const requestFor = async (content: object, body: unknown) => {
    const { request } = await callMixin(
      { paths: { '/a': { put: { requestBody: { content }, responses: {} } } } },
      { body }
    );
    return [request.headers.get('content-type'), await request.text()];
  };
  const bodyOf = (requestBody: object) =>
    handlerOf({ paths: { '/a': { put: { requestBody, responses: {} } } } }).validation?.body;

  it('Go out under the type the document declares, with or without a schema', async () => {
    const order = { schema: { type: 'object', properties: { id: { type: 'number' } } } };
    deepStrictEqual(await requestFor({ 'application/xml': order }, '<a/>'), ['application/xml', '<a/>']);
    deepStrictEqual(await requestFor({ 'text/csv': {} }, 'a,b'), ['text/csv', 'a,b']);
    deepStrictEqual(await requestFor({ 'image/png': {} }, new Uint8Array([65])), ['image/png', 'A']);
    deepStrictEqual(await requestFor({ 'application/octet-stream': {} }, new Uint8Array([65])), [
      'application/octet-stream',
      'A',
    ]);
    deepStrictEqual(await requestFor({ '*/*': order }, { id: 1 }), ['application/json', '{"id":1}']);
    strictEqual(bodyOf({ content: { 'application/xml': order } })?.['x-tsType'], 'string');
    strictEqual(bodyOf({ content: { 'application/json': {} } })?.['x-tsType'], '{} | null');
    // a type nobody needs next to JSON adds nothing
    deepStrictEqual(bodyOf({ content: { 'application/json': order, 'text/json': order } })?.['x-contentType'], [
      'application/json',
    ]);
  });

  it('Have a file for a string with a binary contentMediaType', () => {
    const file = { type: 'string', contentMediaType: 'application/octet-stream' };
    const schema = {
      type: 'object',
      properties: { file, encoded: { ...file, contentEncoding: 'base64' }, more: { type: 'array', items: file } },
    };
    strictEqual(
      bodyOf({ content: { 'multipart/form-data': { schema } } })?.['x-tsType'],
      'FormData | { file?: Blob; encoded?: string; more?: Blob[] }'
    );
  });
});

describe('OpenAPI mixin — servers', () => {
  const get = { operationId: 'op', responses: {} };
  const urlOf = async (document: object) => (await callMixin(document, {})).request.url;

  it('Calls the server a path or an operation has of its own', async () => {
    const uploads = [{ url: 'https://uploads.example.com' }];
    strictEqual(
      await urlOf({ paths: { '/a': { get: { ...get, servers: uploads } } } }),
      'https://uploads.example.com/a'
    );
    strictEqual(await urlOf({ paths: { '/a': { get, servers: uploads } } }), 'https://uploads.example.com/a');
    strictEqual(await urlOf({ paths: { '/a': { get, servers: [{ url: '/v2' }] } } }), 'https://api.example.com/v2/a');
    strictEqual(
      await urlOf({ servers: undefined, paths: { '/a': { get, servers: uploads } } }),
      'https://uploads.example.com/a'
    );
    throws(() => readMixin({ servers: undefined, paths: { '/a': { get } } }), /API root URL is required/);
  });

  it('Calls the apiRoot of the config whatever server the operation has', () => {
    const schema = openAPIToVovkSchema({
      apiRoot: 'https://proxy.example.com',
      source: {
        object: {
          openapi: '3.1.0',
          info: { title: 'Test', version: '1' },
          paths: { '/a': { get, servers: [{ url: 'https://uploads.example.com' }] } },
        } as OpenAPIObject,
      },
      getModuleName: () => 'TestAPI',
      getMethodName: () => 'op',
      segmentName: 'test',
    });
    strictEqual(schema.segments.test.controllers.TestAPI.handlers.op.misc?.apiRoot, undefined);
  });
});

describe('OpenAPI mixin — tools', () => {
  it('Have an output schema whose refs lead somewhere', () => {
    const Item = { type: 'object', properties: { name: { type: 'string' } } };
    const content = { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } };
    const schema = readMixin({
      paths: { '/a': { get: { summary: 'Get', responses: { 200: { description: 'ok', content } } } } },
      components: { schemas: { Item } },
    });
    const TestAPI = createRPC(schema, 'test', 'TestAPI');
    const [tool] = deriveTools({ modules: { TestAPI } as never });
    const output = tool.outputSchema?.['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
    deepStrictEqual([output?.$ref, output?.$defs], ['#/$defs/Item', { Item }]);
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
    strictEqual(await messageFor({ message: ['a', 'b'], error: 'Bad Request' }), 'a, b');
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

  it('Follow a percent-encoded $ref', () => {
    const { ts } = createCodeSamples({
      handlerName: 'save',
      handlerSchema: {
        path: '',
        httpMethod: 'POST',
        validation: {
          body: {
            $ref: '#/$defs/Page%5BUser%5D',
            $defs: { 'Page[User]': { type: 'object', properties: { total: { type: 'number' } } } },
          } as never,
        },
      },
      controllerSchema: { rpcModuleName: 'PageRPC', prefix: '', handlers: {} } as never,
      package: { name: 'app' },
      config: {},
    });
    ok(ts.includes('total: 0'), ts);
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
