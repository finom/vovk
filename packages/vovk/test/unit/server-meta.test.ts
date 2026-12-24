import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { describe, it } from 'node:test';
import { cloneControllerMetadata, createDecorator, deriveTools, get, initSegment, operation, procedure } from 'vovk';
import { createRPC } from 'vovk/create-rpc';
import { vovkSchemaToOpenAPI } from 'vovk/internal';
import { getSchema } from '../../dist/core/get-schema.js';

const guard = createDecorator((_req, next, _permission: string) => next(), {
  serverMeta: (permission) => ({ permissions: [permission], [`guard_${permission}`]: true }),
});
const audit = createDecorator(null, { serverMeta: (level: string) => ({ audit: level }) });
const maybe = createDecorator(null, {
  serverMeta: (piece: Record<string, unknown> | null | undefined) => piece,
});

type AnyDecorator = (...args: never[]) => unknown;
type AppliedDecorator = (target: unknown, key?: unknown) => unknown;
// experimental decorators: the members first, bottom-up, then the class, bottom-up
const decorateMember = (controller: Function, key: string, ...decorators: AnyDecorator[]) =>
  decorators.reverse().forEach((decorator) => {
    (decorator as AppliedDecorator)(controller, key);
  });
const decorateClass = (controller: Function, ...decorators: AnyDecorator[]) =>
  decorators.reverse().forEach((decorator) => {
    (decorator as AppliedDecorator)(controller);
  });

const doc = () => operation({ summary: 'Documented' });
const serverMetaOf = (modules: Record<string, object>) =>
  Object.fromEntries(deriveTools({ modules }).map(({ name, serverMeta }) => [name, serverMeta]));
const make = () => procedure().handle(() => 'ok');

describe('The second argument of createDecorator', () => {
  it('Describes the schema with { schema } as with a function', () => {
    const init = function (this: { name: string }, hello: string) {
      const { name } = this;
      return (handlerSchema: { misc?: Record<string, unknown> } | null, { handlerName }: { handlerName: string }) => ({
        ...handlerSchema,
        misc: { ...handlerSchema?.misc, hello, name, handlerName },
      });
    };
    const asFunction = createDecorator(null, init);
    const asObject = createDecorator(null, { schema: init });
    const [first, second] = [asFunction, asObject].map((custom) => {
      class InitController {
        static read = make();
        static list = make();
      }
      decorateMember(InitController, 'read', get('read'), custom('member'));
      decorateMember(InitController, 'list', custom('above'), get('list'));
      decorateClass(InitController, custom('class'));
      return (InitController as unknown as { _handlers: Record<string, { misc: unknown }> })._handlers;
    });
    deepStrictEqual(first, second);
    deepStrictEqual(second.read.misc, { hello: 'class', name: 'InitController', handlerName: 'read' });
  });

  it('Takes a plain object as schema, both keys, an empty object or nothing', () => {
    const both = createDecorator(null, {
      schema: (value: string) => ({ misc: { value } }),
      serverMeta: (value: string) => ({ secret: value }),
    });
    class BothController {
      static read = make();
    }
    const nothing = createDecorator((_req, next) => next());
    const empty = createDecorator((_req, next) => next(), {});
    decorateMember(BothController, 'read', nothing(), empty(), doc(), get('read'), both('a'));
    const { read } = (BothController as unknown as { _handlers: Record<string, { misc: unknown }> })._handlers;
    deepStrictEqual(read.misc, { value: 'a' });
    deepStrictEqual(serverMetaOf({ BothController }), { BothController_read: { secret: 'a' } });
  });
});

describe('Server meta', () => {
  it('Comes from one decorator, next to the public meta', () => {
    class OneController {
      static read = make();
      static open = make();
    }
    decorateMember(OneController, 'read', operation.tool({ meta: { public: true } }), get('read'), guard('READ'));
    decorateMember(OneController, 'open', doc(), get('open'));
    const [read, open] = deriveTools({ modules: { OneController } });
    deepStrictEqual(read.meta, { public: true });
    deepStrictEqual(read.serverMeta, { permissions: ['READ'], guard_READ: true });
    strictEqual(open.serverMeta, undefined);
  });

  it('Calls serverMeta with the controller as this', () => {
    const named = createDecorator(null, {
      serverMeta() {
        return { controller: this.name };
      },
    });
    class ThisController {
      static read = make();
    }
    decorateMember(ThisController, 'read', doc(), get('read'), named());
    deepStrictEqual(serverMetaOf({ ThisController }), { ThisController_read: { controller: 'ThisController' } });
  });

  it('Merges stacked decorators, the higher one wins on a shared key', () => {
    class StackedController {
      static read = make();
      static above = make();
    }
    decorateMember(StackedController, 'read', doc(), get('read'), guard('A'), audit('high'), guard('B'));
    decorateMember(StackedController, 'above', doc(), guard('A'), get('above'), guard('B'));
    deepStrictEqual(serverMetaOf({ StackedController }), {
      StackedController_read: { permissions: ['A'], guard_A: true, guard_B: true, audit: 'high' },
      StackedController_above: { permissions: ['A'], guard_A: true, guard_B: true },
    });
  });

  it('Merges a decorator above the class over those of the members, a skipped member aside', () => {
    class ClassController {
      static read = make();
      static open = make();
      static plain = make();
    }
    decorateMember(ClassController, 'read', doc(), get('read'), guard('MEMBER'), audit('low'));
    decorateMember(ClassController, 'open', doc(), get('open'), guard.skip(), audit('low'));
    decorateMember(ClassController, 'plain', doc(), get('plain'));
    decorateClass(ClassController, guard('CLASS'));
    const expected = {
      read: { permissions: ['CLASS'], guard_CLASS: true, guard_MEMBER: true, audit: 'low' },
      open: { audit: 'low' },
      plain: { permissions: ['CLASS'], guard_CLASS: true },
    };
    deepStrictEqual(serverMetaOf({ C: ClassController }), {
      C_read: expected.read,
      C_open: expected.open,
      C_plain: expected.plain,
    });
    // a part of a controller, as lodash's pick gives it
    const { read, open } = ClassController;
    deepStrictEqual(serverMetaOf({ C: { read, open } }), { C_read: expected.read, C_open: expected.open });
  });

  it('Follows a member another controller reuses and the ones a class clones', () => {
    class ParentController {
      static read = make();
      static own = make();
    }
    decorateMember(ParentController, 'read', doc(), get('read'), guard('PARENT'));
    decorateMember(ParentController, 'own', doc(), get('own'), guard('PARENT'));

    class ReusingController {
      static read = ParentController.read;
      static undecorated = ParentController.read;
    }
    decorateMember(ReusingController, 'read', audit('reuse'), get('read'));
    deepStrictEqual(serverMetaOf({ R: ReusingController }), {
      R_read: { permissions: ['PARENT'], guard_PARENT: true, audit: 'reuse' },
      R_undecorated: { permissions: ['PARENT'], guard_PARENT: true },
    });

    for (const isAbove of [true, false]) {
      class ChildController extends ParentController {
        static override read = ParentController.read;
        // declared again, without the parent's decorators
        static override own = make();
      }
      decorateMember(ChildController, 'own', doc());
      const decorators = [audit('child'), cloneControllerMetadata()];
      decorateClass(ChildController, ...(isAbove ? decorators : decorators.reverse()));
      deepStrictEqual(
        serverMetaOf({ C: ChildController }),
        {
          C_read: { permissions: ['PARENT'], guard_PARENT: true, audit: 'child' },
          C_own: { audit: 'child' },
        },
        `above: ${isAbove}`
      );
    }
    // the parent keeps its own
    deepStrictEqual(serverMetaOf({ P: ParentController }).P_read, { permissions: ['PARENT'], guard_PARENT: true });
  });

  it('Takes null and undefined for nothing', () => {
    class NothingController {
      static read = make();
      static kept = make();
    }
    decorateMember(NothingController, 'read', doc(), get('read'), maybe(null), maybe(undefined));
    decorateMember(NothingController, 'kept', doc(), get('kept'), maybe(null), audit('low'), maybe(undefined));
    deepStrictEqual(serverMetaOf({ N: NothingController }), { N_read: undefined, N_kept: { audit: 'low' } });
  });

  it('Is not in the schema, the _schema_ answer, the OpenAPI document or the tools of an RPC module', async () => {
    const SECRET = 'TOP_SECRET';
    class SecretController {
      static read = make();
      static list = make();
    }
    decorateMember(SecretController, 'read', operation.tool({ meta: { shown: 1 } }), get('read'), guard(SECRET));
    decorateMember(SecretController, 'list', doc(), guard(SECRET), get('list'));
    decorateClass(SecretController, guard(SECRET));
    const controllers = { SecretRPC: SecretController };
    const decorators = [guard(SECRET)];
    const schema = await getSchema({ segmentName: 'secret', controllers, decorators });

    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    let answer: string;
    try {
      const { GET } = initSegment({ segmentName: 'secret', controllers, decorators });
      const req = new Request('http://localhost/api/secret/_schema_');
      const response = (await GET(req, { params: Promise.resolve({ vovk: ['_schema_'] }) })) as Response;
      answer = await response.text();
    } finally {
      process.env.NODE_ENV = env;
    }
    ok(answer.includes('SecretRPC'));

    const fullSchema = { $schema: 'https://vovk.dev/api/schema/v3/schema.json', segments: { secret: schema } };
    const emitted = {
      schema: JSON.stringify(schema),
      answer,
      openapi: JSON.stringify(vovkSchemaToOpenAPI({ schema: fullSchema, rootEntry: 'api' } as never)),
      handlers: JSON.stringify((SecretController as unknown as { _handlers: object })._handlers),
      member: JSON.stringify(SecretController.read.schema),
    };
    for (const [name, text] of Object.entries(emitted)) {
      strictEqual(/TOP_SECRET|serverMeta|permissions/.test(text), false, name);
      ok(text.includes('shown'), `${name} has the public meta`);
    }

    const SecretRPC = createRPC(fullSchema as never, 'secret', 'SecretRPC') as object;
    const tools = deriveTools({ modules: { SecretRPC } });
    strictEqual(tools.length, 2);
    deepStrictEqual(
      tools.map(({ meta, serverMeta }) => [meta, serverMeta]),
      [
        [{ shown: 1 }, undefined],
        [undefined, undefined],
      ]
    );
  });

  it('Is not what req.vovk.meta() starts from, and has nothing of the decorators of a segment', async () => {
    class MetaController {
      static read = procedure().handle((req) => req.vovk.meta<object>());
    }
    decorateMember(MetaController, 'read', doc(), get('read'), guard('READ'));
    initSegment({
      segmentName: 'server-meta-segment',
      controllers: { MetaController },
      decorators: [audit('segment')],
    });
    strictEqual('permissions' in (await MetaController.read.fn()), false);
    deepStrictEqual(serverMetaOf({ M: MetaController }), { M_read: { permissions: ['READ'], guard_READ: true } });
  });
});
