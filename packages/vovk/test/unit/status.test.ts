import { deepStrictEqual, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { del, get, initSegment, patch, post, put, type VovkSchema } from 'vovk';
import { vovkSchemaToOpenAPI } from 'vovk/internal';

type Handlers = ReturnType<typeof initSegment>;

const call = (handlers: Handlers, method: keyof Handlers, url: string) => {
  const req = new Request(`http://localhost/api/${url}`, { method });
  Object.defineProperty(req, 'nextUrl', { value: new URL(req.url) });
  const vovk = new URL(req.url).pathname.split('/').slice(2).filter(Boolean);
  return handlers[method](req, { params: Promise.resolve({ vovk }) });
};

class StatusController {
  static created = () => ({ id: 1 });
  static createdNothing = () => {};
  static action = () => ({ ok: true });
  static accepted = () => ({ queued: true });
  static removed = () => ({ never: 'sent' });
  static ownResponse = () => Response.json({ own: true }, { status: 202 });
  static listed = () => [1];
  static replaced = () => ({ ok: true });
  static changed = () => ({ ok: true });
  static dropped = () => ({ ok: true });
  static *lines() {
    yield { n: 1 };
  }
  static *createdLines() {
    yield { n: 1 };
  }
  static failed = () => {
    throw new Error('no');
  };
}
post('created')(StatusController, 'created');
post('created-nothing')(StatusController, 'createdNothing');
post('action', { status: 200 })(StatusController, 'action');
get('accepted', { status: 202 })(StatusController, 'accepted');
del('removed', { status: 204 })(StatusController, 'removed');
post('own-response')(StatusController, 'ownResponse');
get('listed')(StatusController, 'listed');
put('replaced')(StatusController, 'replaced');
patch('changed')(StatusController, 'changed');
del('dropped')(StatusController, 'dropped');
post('lines')(StatusController, 'lines');
post('created-lines', { status: 201 })(StatusController, 'createdLines');
post('failed')(StatusController, 'failed');

const handlers = initSegment({ segmentName: 'status', controllers: { StatusRPC: StatusController } });

await describe('Response status', async () => {
  await it('Answers 201 for POST and 200 for the other methods', async () => {
    const created = await call(handlers, 'POST', 'created');
    strictEqual(created.status, 201);
    deepStrictEqual(await created.json(), { id: 1 });
    const nothing = await call(handlers, 'POST', 'created-nothing');
    strictEqual(nothing.status, 201);
    strictEqual(await nothing.json(), null);
    strictEqual((await call(handlers, 'GET', 'listed')).status, 200);
    strictEqual((await call(handlers, 'HEAD', 'listed')).status, 200);
    strictEqual((await call(handlers, 'PUT', 'replaced')).status, 200);
    strictEqual((await call(handlers, 'PATCH', 'changed')).status, 200);
    strictEqual((await call(handlers, 'DELETE', 'dropped')).status, 200);
  });

  await it('Answers with the status of the HTTP decorator', async () => {
    strictEqual((await call(handlers, 'POST', 'action')).status, 200);
    const accepted = await call(handlers, 'GET', 'accepted');
    strictEqual(accepted.status, 202);
    deepStrictEqual(await accepted.json(), { queued: true });
    const removed = await call(handlers, 'DELETE', 'removed');
    strictEqual(removed.status, 204);
    strictEqual(await removed.text(), '');
  });

  await it('Leaves the status of a returned Response and of an error', async () => {
    strictEqual((await call(handlers, 'POST', 'own-response')).status, 202);
    strictEqual((await call(handlers, 'POST', 'failed')).status, 500);
    strictEqual((await call(handlers, 'POST', 'missing')).status, 404);
  });

  await it('Answers 200 for a stream unless the decorator sets the status', async () => {
    const lines = await call(handlers, 'POST', 'lines');
    strictEqual(lines.status, 200);
    strictEqual((await lines.text()).trim(), '{"n":1}');
    strictEqual((await call(handlers, 'POST', 'created-lines')).status, 201);
  });

  await it('Keeps the status of the decorator in the schema, and no default', () => {
    const schemaHandlers = (StatusController as unknown as { _handlers: Record<string, { status?: number }> })
      ._handlers;
    strictEqual(schemaHandlers.action.status, 200);
    strictEqual(schemaHandlers.removed.status, 204);
    strictEqual('status' in schemaHandlers.created, false);
    strictEqual('status' in schemaHandlers.listed, false);
  });

  await it('Describes the response under its status in OpenAPI', () => {
    const output = { type: 'object' } as const;
    const handler = (httpMethod: string, path: string, status?: number) => ({
      httpMethod,
      path,
      operationObject: {},
      validation: { output },
      ...(status === undefined ? {} : { status }),
    });
    const schema = {
      $schema: 'https://vovk.dev/api/schema/v4/schema.json',
      segments: {
        '': {
          $schema: 'https://vovk.dev/api/schema/v4/segment.json',
          emitSchema: true,
          segmentName: '',
          segmentType: 'segment',
          controllers: {
            StatusRPC: {
              rpcModuleName: 'StatusRPC',
              handlers: {
                created: handler('POST', 'created'),
                action: handler('POST', 'action', 200),
                listed: handler('GET', 'listed'),
                accepted: handler('GET', 'accepted', 202),
                lines: { httpMethod: 'POST', path: 'lines', operationObject: {}, validation: { iteration: output } },
              },
            },
          },
        },
      },
    } as unknown as VovkSchema;
    const { paths } = vovkSchemaToOpenAPI({
      config: undefined,
      schema,
      outputConfigs: [],
      isBundle: false,
      segmentName: '',
      projectPackageJson: undefined,
    }).openAPIObject;
    deepStrictEqual(Object.keys(paths?.['/api/created']?.post?.responses ?? {}), ['201']);
    deepStrictEqual(Object.keys(paths?.['/api/action']?.post?.responses ?? {}), ['200']);
    deepStrictEqual(Object.keys(paths?.['/api/listed']?.get?.responses ?? {}), ['200']);
    deepStrictEqual(Object.keys(paths?.['/api/accepted']?.get?.responses ?? {}), ['202']);
    deepStrictEqual(Object.keys(paths?.['/api/lines']?.post?.responses ?? {}), ['200']);
  });
});
