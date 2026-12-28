import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert';
import { describe, it } from 'node:test';
import {
  cloneControllerMetadata,
  createDecorator,
  deriveTools,
  get,
  initSegment,
  operation,
  prefix,
  procedure,
  type VovkRequest,
} from 'vovk';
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

type Meta = Record<string, unknown>;
type Fn = { fn: (input?: { meta?: Meta }) => Promise<Meta> };
// fn() keeps its own flag in the meta
const withoutInternals = ({ __disableClientValidation, ...meta }: Meta) => meta;
const metaHandler = () => procedure().handle(({ vovk }) => withoutInternals(vovk.meta<Meta>()));
const serve = (
  segmentName: string,
  controllers: Record<string, Function>,
  decorators?: unknown[],
  onBefore?: (req: VovkRequest) => void
) => {
  const { GET } = initSegment({ segmentName, controllers, decorators, onBefore } as never);
  return async (path: string, init?: RequestInit) => {
    const req = new Request(`http://localhost/api/${segmentName}/${path}`, init);
    const response = (await GET(req, { params: Promise.resolve({ vovk: path.split('/') }) })) as Response;
    return (await response.json()) as Meta;
  };
};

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

  it('Takes a function of the server meta collected so far, so a guard can join its permissions', async () => {
    const calls: unknown[] = [];
    const joining = createDecorator((_req, next, ..._permissions: string[]) => next(), {
      serverMeta:
        (...permissions) =>
        (existing, { handlerName }) => {
          calls.push([handlerName, existing]);
          return { permissions: [...(existing?.permissions ?? []), ...permissions] };
        },
    });
    const nothing = createDecorator(null, { serverMeta: () => () => null });
    class JoinController {
      static read = metaHandler();
      static tool = procedure({ operationObject: { summary: 'Tool' } }).handle(({ vovk }) =>
        withoutInternals(vovk.meta<Meta>())
      );
    }
    decorateMember(JoinController, 'read', doc(), get('read'), nothing(), joining('B'), audit('low'), joining('A'));
    deepStrictEqual(calls, [
      ['read', null],
      ['read', { permissions: ['A'], audit: 'low' }],
    ]);
    decorateClass(JoinController, joining('D', 'E'), joining('C'));
    const read = { permissions: ['A', 'B', 'C', 'D', 'E'], audit: 'low' };
    const tool = { permissions: ['C', 'D', 'E'] };
    deepStrictEqual(serverMetaOf({ J: JoinController }), { J_read: read, J_tool: tool });
    deepStrictEqual(await serve('sm-join', { JoinController })('read'), read);
    deepStrictEqual(withoutInternals(await (JoinController as unknown as Record<string, Fn>).tool.fn()), tool);

    // once per layer in a class that inherits the member, with a clone or without
    class ClonedController extends JoinController {}
    decorateClass(ClonedController, prefix('cloned'), joining('F'), cloneControllerMetadata());
    class PlainController extends JoinController {}
    decorateClass(PlainController, prefix('plain'), joining('F'));
    const request = serve('sm-join-child', { JoinController, ClonedController, PlainController });
    const child = { ...read, permissions: [...read.permissions, 'F'] };
    deepStrictEqual(await request('cloned/read'), child);
    deepStrictEqual(await request('plain/read'), child);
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

  it('Has what the decorators of a segment add in the meta of a request, and not in tools or fn()', async () => {
    class SegmentController {
      static read = metaHandler();
      static open = metaHandler();
    }
    decorateMember(SegmentController, 'read', doc(), get('read'), guard('READ'), audit('member'));
    decorateMember(SegmentController, 'open', get('open'), audit.skip());
    const seen: Meta[] = [];
    const look = createDecorator((req, next) => {
      seen.push(req.vovk.meta<Meta>());
      return next();
    });
    const joined = createDecorator(null, { serverMeta: () => (existing) => ({ joined: Object.keys(existing ?? {}) }) });
    const decorators = [look(), joined(), audit('segment'), guard('SEGMENT')];
    const request = serve('server-meta-segment', { S: SegmentController }, decorators);
    const own = { permissions: ['READ'], guard_READ: true, audit: 'member' };
    // over the server meta of the member, as a decorator above the class
    const read = {
      permissions: ['SEGMENT'],
      guard_READ: true,
      guard_SEGMENT: true,
      audit: 'segment',
      joined: ['audit', 'permissions', 'guard_READ', 'guard_SEGMENT'],
    };
    deepStrictEqual(await request('read'), read);
    deepStrictEqual(seen, [read]);
    deepStrictEqual(await request('open'), {
      permissions: ['SEGMENT'],
      guard_SEGMENT: true,
      joined: ['permissions', 'guard_SEGMENT'],
    });

    const [tool] = deriveTools({ modules: { S: SegmentController } });
    deepStrictEqual(tool.serverMeta, own);
    deepStrictEqual(withoutInternals((await tool.execute({})) as Meta), own);
    deepStrictEqual(withoutInternals(await (SegmentController.read as unknown as Fn).fn()), own);
    // another segment with the same controller has its own decorators
    deepStrictEqual(await serve('server-meta-no-segment', { S: SegmentController })('read'), own);
  });
});

describe('Server meta in req.vovk.meta()', () => {
  // what a handler sees over HTTP, in fn() and in a derived tool
  const readAll = async (segmentName: string, controller: Function, key: string, options: { meta?: Meta } = {}) => {
    const request = serve(segmentName, { C: controller });
    const [tool] = deriveTools({ modules: { C: { [key]: (controller as never)[key] } }, ...options });
    return {
      http: await request(key),
      fn: withoutInternals(await (controller as unknown as Record<string, Fn>)[key].fn(options)),
      tool: withoutInternals((await tool.execute({})) as Meta),
      serverMeta: tool.serverMeta,
    };
  };
  const same = (meta: Meta | undefined) => ({ http: meta, fn: meta, tool: meta, serverMeta: meta });

  it('Is there for every decorator, the outermost one too, and for the handler', async () => {
    const seen: Meta[] = [];
    const look = createDecorator((req, next) => {
      seen.push(withoutInternals(req.vovk.meta<Meta>()));
      return next();
    });
    class SeenController {
      static read = metaHandler();
    }
    decorateMember(SeenController, 'read', look(), doc(), get('read'), guard('A'), audit('low'), look());
    decorateClass(SeenController, look());
    const expected = { permissions: ['A'], guard_A: true, audit: 'low' };
    deepStrictEqual(await readAll('sm-seen', SeenController, 'read'), same(expected));
    deepStrictEqual(seen, Array(9).fill(expected));
  });

  it('Is there for the hooks that run before the decorators', async () => {
    const seen: unknown[] = [];
    class HookController {
      static read = metaHandler();
    }
    const before = (req: VovkRequest) => {
      seen.push(req.vovk.meta());
    };
    decorateMember(HookController, 'read', get('read', { before }), audit('low'));
    await serve('sm-hooks', { HookController }, undefined, before)('read');
    deepStrictEqual(seen, [{ audit: 'low' }, { audit: 'low' }]);
  });

  it('Equals tool.serverMeta for stacked decorators and for one above the class', async () => {
    class PairController {
      static read = metaHandler();
      static open = metaHandler();
    }
    decorateMember(PairController, 'read', doc(), guard('A'), get('read'), guard('B'));
    decorateMember(PairController, 'open', doc(), get('open'), guard.skip(), audit('low'));
    decorateClass(PairController, guard('CLASS'));
    deepStrictEqual(
      await readAll('sm-pair-read', PairController, 'read'),
      same({ permissions: ['CLASS'], guard_CLASS: true, guard_A: true, guard_B: true })
    );
    deepStrictEqual(await readAll('sm-pair-open', PairController, 'open'), same({ audit: 'low' }));
  });

  it('Follows an inherited, a cloned and an overridden member', async () => {
    class ParentController {
      static read = metaHandler();
      static own = metaHandler();
    }
    decorateMember(ParentController, 'read', doc(), get('read'), guard('PARENT'));
    decorateMember(ParentController, 'own', doc(), get('own'), guard('PARENT'));
    const inherited = { permissions: ['PARENT'], guard_PARENT: true, audit: 'child' };

    class ChildController extends ParentController {
      static override read = ParentController.read;
      static override own = metaHandler();
    }
    decorateMember(ChildController, 'own', doc(), get('own'), guard('CHILD'));
    decorateClass(ChildController, prefix('child'), audit('child'), cloneControllerMetadata());
    deepStrictEqual(serverMetaOf({ C: ChildController }).C_read, inherited);
    const request = serve('sm-clone', { ChildController });
    deepStrictEqual(await request('child/read'), inherited);
    const [read, own] = deriveTools({ modules: { ChildController } });
    deepStrictEqual(withoutInternals((await read.execute({})) as Meta), inherited);
    const overridden = { permissions: ['CHILD'], guard_CHILD: true, audit: 'child' };
    deepStrictEqual(await request('child/own'), overridden);
    deepStrictEqual(own.serverMeta, overridden);
    deepStrictEqual(withoutInternals((await own.execute({})) as Meta), overridden);
    deepStrictEqual(withoutInternals(await (ChildController.own as unknown as Fn).fn()), overridden);

    // no clone: the class serves its parent's route, through its own decorators
    class PlainController extends ParentController {}
    decorateClass(PlainController, prefix('plain'), audit('child'));
    const requestPlain = serve('sm-plain', { ParentController, PlainController });
    deepStrictEqual(await requestPlain('plain/read'), inherited);
    deepStrictEqual(await requestPlain('read'), { permissions: ['PARENT'], guard_PARENT: true });
  });

  it('Starts empty without serverMeta', async () => {
    class EmptyController {
      static read = metaHandler();
    }
    decorateMember(EmptyController, 'read', doc(), get('read'));
    deepStrictEqual(await readAll('sm-empty', EmptyController, 'read'), {
      ...same({}),
      serverMeta: undefined,
    });
  });

  it('Gets request-time keys on top for the rest of the request, tool.serverMeta stays', async () => {
    const write = createDecorator((req, next) => {
      req.vovk.meta({ audit: 'written', added: true });
      return next();
    });
    class WriteController {
      static read = metaHandler();
    }
    decorateMember(WriteController, 'read', doc(), get('read'), write(), audit('low'), guard('A'));
    const serverMeta = { permissions: ['A'], guard_A: true, audit: 'low' };
    const written = { ...serverMeta, audit: 'written', added: true };
    for (const segmentName of ['sm-write-1', 'sm-write-2']) {
      deepStrictEqual(await readAll(segmentName, WriteController, 'read'), { ...same(written), serverMeta });
    }
  });

  it('Keeps its keys when fn() or deriveTools gets a meta option, which adds its other keys', async () => {
    class OptionController {
      static read = metaHandler();
    }
    decorateMember(OptionController, 'read', doc(), get('read'), audit('low'), guard('A'));
    const serverMeta = { permissions: ['A'], guard_A: true, audit: 'low' };
    const withOption = { ...serverMeta, user: 'ann' };
    const meta = { audit: 'option', permissions: [], user: 'ann' };
    deepStrictEqual(await readAll('sm-option', OptionController, 'read', { meta }), {
      http: serverMeta,
      fn: withOption,
      tool: withOption,
      serverMeta,
    });
  });

  it('Is cleared by meta(null) for the request only', async () => {
    class ClearController {
      static read = procedure().handle(({ vovk }) => {
        const { audit: before } = vovk.meta<Meta>();
        vovk.meta(null);
        return { before, after: vovk.meta<Meta>() };
      });
    }
    decorateMember(ClearController, 'read', doc(), get('read'), audit('low'));
    const cleared = { before: 'low', after: {} };
    for (const segmentName of ['sm-clear-1', 'sm-clear-2']) {
      deepStrictEqual(await readAll(segmentName, ClearController, 'read'), {
        ...same(cleared),
        serverMeta: { audit: 'low' },
      });
    }
  });

  it('Is frozen, nested objects and arrays too, while vovk.meta() writes to the request', async () => {
    class Db {
      open = true;
    }
    const db = new Db();
    const nested = createDecorator(null, {
      serverMeta: () => ({
        permissions: ['A'],
        limits: Object.freeze({ perDay: { count: 1 } }),
        db,
        check: () => true,
      }),
    });
    class FrozenController {
      static read = procedure().handle(({ vovk }) => {
        type Frozen = { permissions: string[]; limits: { perDay: { count: number } }; db: Db };
        const { permissions, limits, db } = vovk.meta<Frozen>();
        const attempts = [
          () => permissions.push('NESTED'),
          () => {
            limits.perDay.count = 2;
          },
        ].map((attempt) => {
          try {
            attempt();
            return 'changed';
          } catch (error) {
            return (error as Error).name;
          }
        });
        // a class instance stays as it is
        db.open = !db.open;
        vovk.meta({ limits: 'request' });
        const after = vovk.meta<Meta>();
        return { attempts, permissions, limits, after: [after.permissions, after.limits] };
      });
    }
    decorateMember(FrozenController, 'read', doc(), get('read'), nested());
    const expected = {
      attempts: ['TypeError', 'TypeError'],
      permissions: ['A'],
      limits: { perDay: { count: 1 } },
      after: [['A'], 'request'],
    };
    const { serverMeta, ...results } = await readAll('sm-frozen', FrozenController, 'read');
    deepStrictEqual(results, { http: expected, fn: expected, tool: expected });
    strictEqual(serverMeta?.db, db);
    throws(() => {
      (serverMeta as Meta).permissions = [];
    }, TypeError);
  });

  it('Is out of reach for the x-meta header', async () => {
    class ClientController {
      static read = metaHandler();
    }
    const fake = createDecorator(null, { serverMeta: () => ({ xMetaHeader: 'server' }) });
    decorateMember(ClientController, 'read', get('read'), audit('low'));
    const headers = { 'x-meta': JSON.stringify({ audit: 'client', xMetaHeader: 1 }) };
    const request = serve('sm-client', { ClientController });
    deepStrictEqual(await request('read', { headers }), {
      audit: 'low',
      xMetaHeader: { audit: 'client', xMetaHeader: 1 },
    });

    class FakeController {
      static read = metaHandler();
    }
    decorateMember(FakeController, 'read', get('read'), fake());
    deepStrictEqual(await serve('sm-fake', { FakeController })('read', { headers }), { xMetaHeader: 'server' });
  });
});
