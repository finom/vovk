import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { describe, it } from 'node:test';
import {
  cloneControllerMetadata,
  controllersToStaticParams,
  createDecorator,
  deriveTools,
  get,
  HttpException,
  HttpStatus,
  initSegment,
  operation,
  post,
  prefix,
  procedure,
  type VovkRequest,
} from 'vovk';
import { vovkSchemaToOpenAPI } from 'vovk/internal';
import { getSchema } from '../../dist/core/get-schema.js';

type Handlers = ReturnType<typeof initSegment>;

const call = (handlers: Handlers, method: keyof Handlers, url: string, headers?: Record<string, string>) => {
  const req = new Request(`http://localhost/api/${url}`, { method, headers });
  Object.defineProperty(req, 'nextUrl', { value: new URL(req.url) });
  const vovk = new URL(req.url).pathname.split('/').slice(2).filter(Boolean);
  return handlers[method](req, { params: Promise.resolve({ vovk }) });
};

let log: string[] = [];
const trace = createDecorator((_req, next, name: string) => {
  log.push(name);
  return next();
});
const other = createDecorator((_req, next) => {
  log.push('other');
  return next();
});
const authGuard = createDecorator((req: VovkRequest, next) => {
  if (req.headers?.get('authorization') !== 'Bearer ok') {
    throw new HttpException(HttpStatus.UNAUTHORIZED, 'Unauthorized');
  }
  return next();
});

const logged = async (handlers: Handlers, method: keyof Handlers, url: string) => {
  log = [];
  const response = await call(handlers, method, url);
  return { status: response.status, log };
};

let segmentCount = 0;
const segmentName = () => `class-decorators-${segmentCount++}`;

// experimental decorators: the members first, bottom-up, then the class, bottom-up
type AnyDecorator = (...args: never[]) => unknown;
type AppliedDecorator = (target: unknown, key?: unknown) => unknown;
const decorateMember = (controller: Function, key: string, ...decorators: AnyDecorator[]) =>
  decorators.reverse().forEach((decorator) => {
    (decorator as AppliedDecorator)(controller, key);
  });
const decorateClass = (controller: Function, ...decorators: AnyDecorator[]) =>
  decorators.reverse().forEach((decorator) => {
    (decorator as AppliedDecorator)(controller);
  });

await describe('A decorator above a class', async () => {
  await it('Wraps every route of the class, the higher decorator first, before the decorators of a member', async () => {
    class CatController {
      static list = () => {
        log.push('list');
        return [];
      };
      static create = procedure().handle(() => {
        log.push('create');
        return {};
      });
    }
    decorateMember(CatController, 'list', get());
    decorateMember(CatController, 'create', post(), trace('member'));
    decorateClass(CatController, trace('top'), trace('second'), prefix('cats'));
    const handlers = initSegment({ segmentName: segmentName(), controllers: { CatRPC: CatController } });

    deepStrictEqual(await logged(handlers, 'GET', 'cats'), { status: 200, log: ['top', 'second', 'list'] });
    deepStrictEqual(await logged(handlers, 'POST', 'cats'), {
      status: 201,
      log: ['top', 'second', 'member', 'create'],
    });
    deepStrictEqual(await logged(handlers, 'HEAD', 'cats'), { status: 200, log: ['top', 'second', 'list'] });
  });

  await it('Answers for the route when it does not call next()', async () => {
    class SecretController {
      static read = () => ({ secret: 1 });
      static write = procedure().handle(() => ({ written: 1 }));
    }
    decorateMember(SecretController, 'read', get('read'));
    decorateMember(SecretController, 'write', post('write'));
    decorateClass(SecretController, authGuard());
    const handlers = initSegment({ segmentName: segmentName(), controllers: { SecretRPC: SecretController } });

    strictEqual((await call(handlers, 'GET', 'read')).status, 401);
    strictEqual((await call(handlers, 'POST', 'write')).status, 401);
    const allowed = await call(handlers, 'GET', 'read', { authorization: 'Bearer ok' });
    deepStrictEqual([allowed.status, await allowed.json()], [200, { secret: 1 }]);
    // no route, no decorator
    strictEqual((await call(handlers, 'GET', 'missing')).status, 404);
  });

  await it('Leaves out a member marked with skip(), and only for that decorator', async () => {
    class MixedController {
      static guarded = () => {
        log.push('guarded');
        return 1;
      };
      static open = () => {
        log.push('open');
        return 1;
      };
    }
    decorateMember(MixedController, 'guarded', get('guarded'));
    decorateMember(MixedController, 'open', get('open'), trace.skip());
    decorateClass(MixedController, trace('class'), other());
    const handlers = initSegment({ segmentName: segmentName(), controllers: { MixedRPC: MixedController } });

    deepStrictEqual((await logged(handlers, 'GET', 'guarded')).log, ['class', 'other', 'guarded']);
    deepStrictEqual((await logged(handlers, 'GET', 'open')).log, ['other', 'open']);
  });

  await it('Runs in fn() of a member, and not in fn() of the procedure', async () => {
    const hello = procedure().handle(() => {
      log.push('hello');
      return 'hello';
    });
    class FnController {
      static hello = hello;
      static decorated = hello;
    }
    decorateMember(FnController, 'hello', get('hello'));
    decorateMember(FnController, 'decorated', get('decorated'), trace('member'));
    decorateClass(FnController, trace('class'));

    log = [];
    strictEqual(await FnController.hello.fn(), 'hello');
    deepStrictEqual(log, ['class', 'hello']);
    log = [];
    await FnController.decorated.fn();
    deepStrictEqual(log, ['class', 'member', 'hello']);
    log = [];
    await hello.fn();
    deepStrictEqual(log, ['hello']);
  });

  await it('Describes every member with its init handler, a skipped member aside', async () => {
    class DocController {
      static list = procedure().handle(() => []);
      static open = procedure().handle(() => []);
    }
    decorateMember(DocController, 'list', get('list'), operation({ summary: 'List' }));
    decorateMember(DocController, 'open', get('open'), operation.error.skip());
    decorateClass(DocController, operation.error(HttpStatus.UNAUTHORIZED, 'Unauthorized'));

    const schema = await getSchema({ segmentName: 'docs', controllers: { DocRPC: DocController } });
    const { list, open } = schema.controllers.DocRPC.handlers;
    strictEqual(list.operationObject?.summary, 'List');
    strictEqual('401' in (list.operationObject?.responses ?? {}), true);
    strictEqual(open.operationObject?.responses, undefined);
    // the member's own schema, which tools read
    strictEqual('401' in (DocController.list.schema.operationObject?.responses ?? {}), true);
    deepStrictEqual([list.path, list.httpMethod], ['list', 'GET']);
  });

  await it('Applies under TC39 Stage 3 and 2018-09 decorators, once the class is ready', async () => {
    class Stage3Controller {
      static read = () => {
        log.push('read');
        return 1;
      };
    }
    const initializers: (() => void)[] = [];
    const context = (kind: string, name: string) => ({
      kind,
      name,
      addInitializer: (fn: () => void) => initializers.push(fn),
    });
    (get('read') as (value: unknown, context: unknown) => unknown)(Stage3Controller.read, context('method', 'read'));
    (trace('class') as (value: unknown, context: unknown) => unknown)(
      Stage3Controller,
      context('class', 'Stage3Controller')
    );
    for (const initializer of initializers) initializer.call(Stage3Controller);
    const stage3 = initSegment({ segmentName: segmentName(), controllers: { Stage3RPC: Stage3Controller } });
    deepStrictEqual((await logged(stage3, 'GET', 'read')).log, ['class', 'read']);

    class Descriptor2018Controller {
      static read = () => {
        log.push('read');
        return 1;
      };
    }
    type Descriptor2018 = { finisher?: (klass: unknown) => void };
    const decorate2018 = (decorator: unknown, descriptor: object) =>
      ((decorator as (descriptor: object) => Descriptor2018 | undefined)(descriptor) ?? descriptor) as Descriptor2018;
    const finishers = [
      decorate2018(get('read'), { kind: 'method', key: 'read', placement: 'static', descriptor: {} }),
      decorate2018(trace.skip(), { kind: 'method', key: 'read', placement: 'static', descriptor: {} }),
      decorate2018(other(), { kind: 'class', elements: [] }),
      decorate2018(trace('class'), { kind: 'class', elements: [] }),
    ];
    for (const { finisher } of finishers) finisher?.(Descriptor2018Controller);
    const from2018 = initSegment({ segmentName: segmentName(), controllers: { OldRPC: Descriptor2018Controller } });
    deepStrictEqual((await logged(from2018, 'GET', 'read')).log, ['other', 'read']);
  });

  await it('Wraps the routes a class clones from its parent, wherever the decorator stands', async () => {
    class ParentController {
      static read = () => {
        log.push('read');
        return 1;
      };
    }
    decorateMember(ParentController, 'read', get('read'));
    decorateClass(ParentController, trace('parent'), operation({ tags: ['parent'] }));

    class AboveController extends ParentController {}
    decorateClass(
      AboveController,
      trace('child'),
      operation({ summary: 'Child' }),
      prefix('above'),
      cloneControllerMetadata()
    );
    class BelowController extends ParentController {}
    decorateClass(
      BelowController,
      prefix('below'),
      cloneControllerMetadata(),
      trace('child'),
      operation({ summary: 'Child' })
    );
    const controllers = { AboveRPC: AboveController, BelowRPC: BelowController };
    const handlers = initSegment({ segmentName: segmentName(), controllers });

    deepStrictEqual((await logged(handlers, 'GET', 'above/read')).log, ['child', 'parent', 'read']);
    deepStrictEqual((await logged(handlers, 'GET', 'below/read')).log, ['child', 'parent', 'read']);
    const schema = await getSchema({ segmentName: 'cloned', controllers });
    for (const rpcModuleName of ['AboveRPC', 'BelowRPC']) {
      const { operationObject } = schema.controllers[rpcModuleName].handlers.read;
      deepStrictEqual([operationObject?.summary, operationObject?.tags], ['Child', ['parent']], rpcModuleName);
    }
    // the parent's own schema is left as it was
    strictEqual(
      (ParentController as unknown as { _handlers: { read: { operationObject?: { summary?: string } } } })._handlers
        .read.operationObject?.summary,
      undefined
    );
  });

  await it('Wraps the routes a class serves for its parent in the same segment', async () => {
    class BaseController {
      static read = () => {
        log.push('read');
        return 1;
      };
      static open = () => {
        log.push('open');
        return 1;
      };
    }
    decorateMember(BaseController, 'read', get('read'));
    decorateMember(BaseController, 'open', get('open'), trace.skip());
    decorateClass(BaseController, prefix('base'));

    class ChildController extends BaseController {
      static own = () => {
        log.push('own');
        return 1;
      };
    }
    decorateMember(ChildController, 'own', get('own'));
    decorateClass(ChildController, trace('child'), operation({ summary: 'Child' }), prefix('child'));
    const controllers = { BaseRPC: BaseController, ChildRPC: ChildController };
    const handlers = initSegment({ segmentName: segmentName(), controllers });

    deepStrictEqual((await logged(handlers, 'GET', 'child/read')).log, ['child', 'read']);
    deepStrictEqual((await logged(handlers, 'GET', 'child/own')).log, ['child', 'own']);
    deepStrictEqual((await logged(handlers, 'GET', 'child/open')).log, ['open']);
    // the parent's routes on the parent itself have no decorator of the child
    deepStrictEqual((await logged(handlers, 'GET', 'base/read')).log, ['read']);

    const schema = await getSchema({ segmentName: 'inherited', controllers });
    strictEqual(schema.controllers.ChildRPC.handlers.read.operationObject?.summary, 'Child');
    strictEqual(schema.controllers.ChildRPC.handlers.own.operationObject?.summary, 'Child');
    strictEqual(schema.controllers.ChildRPC.handlers.open.operationObject?.summary, 'Child');
    strictEqual(schema.controllers.BaseRPC.handlers.read.operationObject, undefined);
  });

  await describe('Over a procedure with no HTTP decorator', async () => {
    const guard = createDecorator(
      (_req, next, name: string) => {
        log.push(name);
        return next();
      },
      { serverMeta: (name: string) => ({ [name]: true }) }
    );
    const makeTool = (name: string) =>
      procedure({ operationObject: { summary: name } }).handle(({ vovk }) => {
        log.push(name);
        return { x: vovk.meta<Record<string, unknown>>().class };
      });
    const run = async (callback: () => unknown) => {
      log = [];
      const result = await callback();
      return { result, log };
    };

    await it('Runs in fn() and in a derived tool, and gives the tool its server meta', async () => {
      const shared = makeTool('shared');
      class ToolController {
        static wipe = shared;
        static helper = procedure().handle(() => 'helper');
        static open = makeTool('open');
        static list = makeTool('list');
      }
      decorateMember(ToolController, 'open', guard.skip());
      decorateMember(ToolController, 'list', get('list'));
      decorateClass(ToolController, guard('class'), guard('second'));

      const tools = deriveTools({ modules: { T: ToolController } });
      // the helper has no operation, so it is no tool
      deepStrictEqual(tools.map(({ name }) => name).sort(), ['T_list', 'T_open', 'T_wipe']);
      const wipe = tools.find(({ name }) => name === 'T_wipe');
      deepStrictEqual(wipe?.serverMeta, { second: true, class: true });
      deepStrictEqual(await run(async () => wipe?.execute({})), {
        result: { x: true },
        log: ['class', 'second', 'shared'],
      });
      deepStrictEqual(await run(() => ToolController.wipe.fn()), {
        result: { x: true },
        log: ['class', 'second', 'shared'],
      });
      deepStrictEqual((await run(() => ToolController.helper.fn())).log, ['class', 'second']);

      const open = tools.find(({ name }) => name === 'T_open');
      strictEqual(open?.serverMeta, undefined);
      deepStrictEqual((await run(async () => open?.execute({}))).log, ['open']);
      // the procedure itself has no class
      deepStrictEqual((await run(() => shared.fn())).log, ['shared']);
      // and the schema of the controller lists its routes only
      const schema = await getSchema({ segmentName: 'tools', controllers: { T: ToolController } });
      deepStrictEqual(Object.keys(schema.controllers.T.handlers), ['list']);
    });

    await it('Leaves a decorated one out of the schema, OpenAPI and static params, and keeps its tool', async () => {
      class MixedController {
        static list = makeTool('list');
        static suspend = makeTool('suspend');
        static count = procedure().handle(() => 1);
      }
      decorateMember(MixedController, 'list', operation({ summary: 'List' }), get('list'));
      decorateMember(MixedController, 'suspend', operation({ summary: 'Suspend' }), guard('member'));
      decorateMember(MixedController, 'count', guard('member'));
      decorateClass(MixedController, guard('class'), prefix('mixed'));
      const controllers = { M: MixedController };

      const schema = await getSchema({ segmentName: '', controllers });
      deepStrictEqual(Object.keys(schema.controllers.M.handlers), ['list']);
      const { openAPIObject } = vovkSchemaToOpenAPI({
        config: undefined,
        schema: { $schema: '', segments: { '': schema } } as never,
        outputConfigs: [],
        isBundle: false,
        segmentName: null,
        projectPackageJson: undefined,
      });
      deepStrictEqual(Object.keys(openAPIObject.paths ?? {}), ['/api/mixed/list']);
      deepStrictEqual(controllersToStaticParams(controllers), [{ vovk: ['mixed', 'list'] }]);

      const suspend = deriveTools({ modules: controllers }).find(({ name }) => name === 'M_suspend');
      strictEqual(suspend?.description, 'Suspend');
      deepStrictEqual(suspend?.serverMeta, { member: true, class: true });
      deepStrictEqual((await run(async () => suspend?.execute({}))).log, ['class', 'member', 'suspend']);
    });

    await it('Leaves the route of the parent class in the schema when a child overrides it with one', async () => {
      class ParentController {
        static read = makeTool('parent read');
      }
      decorateMember(ParentController, 'read', get('read/{id}', { staticParams: [{ id: '1' }] }));
      decorateClass(ParentController, prefix('parent'));
      class ChildController extends ParentController {
        static read = makeTool('child read');
      }
      decorateMember(ChildController, 'read', operation({ summary: 'Child read' }), guard('member'));
      decorateClass(ChildController, prefix('child'));
      const controllers = { P: ParentController, C: ChildController };

      // GET child/read/1 is the parent's route
      const handlers = initSegment({ segmentName: segmentName(), controllers });
      deepStrictEqual((await logged(handlers, 'GET', 'child/read/1')).log, ['parent read']);
      const schema = await getSchema({ segmentName: '', controllers });
      strictEqual(schema.controllers.C.handlers.read.path, 'read/{id}');
      strictEqual(schema.controllers.C.handlers.read.operationObject?.summary, 'parent read');
      deepStrictEqual(controllersToStaticParams(controllers), [
        { vovk: ['parent', 'read', '1'] },
        { vovk: ['child', 'read', '1'] },
      ]);
    });

    await it('Answers for the procedure when it does not call next()', async () => {
      class LockedController {
        static wipe = makeTool('wipe');
      }
      decorateClass(LockedController, authGuard());
      const [wipe] = deriveTools({ modules: { L: LockedController } });
      deepStrictEqual(await run(() => wipe.execute({})), { result: { error: 'Unauthorized' }, log: [] });
      await rejects(LockedController.wipe.fn(), /Unauthorized/);
    });

    await it("Joins the decorators of a member another controller holds, and leaves that controller's member", async () => {
      class SourceController {
        static wipe = makeTool('wipe');
      }
      decorateMember(SourceController, 'wipe', guard('member'));
      decorateClass(SourceController, guard('source'));
      class ReusingController {
        static again = SourceController.wipe;
      }
      decorateClass(ReusingController, guard('class'));

      const [again] = deriveTools({ modules: { R: ReusingController } });
      deepStrictEqual(again.serverMeta, { member: true, source: true, class: true });
      deepStrictEqual((await run(() => again.execute({}))).log, ['class', 'source', 'member', 'wipe']);
      const [source] = deriveTools({ modules: { S: SourceController } });
      deepStrictEqual(source.serverMeta, { member: true, source: true });
      deepStrictEqual((await run(() => source.execute({}))).log, ['source', 'member', 'wipe']);
    });

    await it('Applies under TC39 Stage 3 and 2018-09 class decorators', async () => {
      class Stage3Controller {
        static wipe = makeTool('wipe');
      }
      const initializers: (() => void)[] = [];
      (guard('class') as (value: unknown, context: unknown) => unknown)(Stage3Controller, {
        kind: 'class',
        name: 'Stage3Controller',
        addInitializer: (fn: () => void) => initializers.push(fn),
      });
      for (const initializer of initializers) initializer.call(Stage3Controller);
      deepStrictEqual((await run(() => Stage3Controller.wipe.fn())).log, ['class', 'wipe']);

      class Descriptor2018Controller {
        static wipe = makeTool('wipe');
      }
      const { finisher } = (guard('class') as (descriptor: object) => { finisher: (klass: unknown) => void })({
        kind: 'class',
        elements: [],
      });
      finisher(Descriptor2018Controller);
      deepStrictEqual((await run(() => Descriptor2018Controller.wipe.fn())).log, ['class', 'wipe']);
    });
  });
});

await describe('The decorators option of initSegment', async () => {
  class PublicController {
    static ping = () => {
      log.push('ping');
      return 1;
    };
  }
  decorateMember(PublicController, 'ping', get('ping'));
  decorateClass(PublicController, trace.skip(), prefix('public'));

  class ItemController {
    static list = procedure().handle(() => {
      log.push('list');
      return [];
    });
    static health = () => {
      log.push('health');
      return 1;
    };
  }
  decorateMember(ItemController, 'list', get('list'), other());
  decorateMember(ItemController, 'health', get('health'), trace.skip());
  decorateClass(ItemController, trace('class'), prefix('items'));
  const controllers = { PublicRPC: PublicController, ItemRPC: ItemController };

  await it('Wraps every request of the segment before the decorators of the class and the member', async () => {
    const name = segmentName();
    const options = { segmentName: name, controllers, decorators: [trace('segment'), other()] };
    let handlers = initSegment(options);
    deepStrictEqual((await logged(handlers, 'GET', 'items/list')).log, ['segment', 'other', 'class', 'other', 'list']);
    // a segment set up again, as on a dev reload, wraps once
    handlers = initSegment(options);
    deepStrictEqual((await logged(handlers, 'GET', 'items/list')).log, ['segment', 'other', 'class', 'other', 'list']);
    // skip() on a member and on a class
    deepStrictEqual((await logged(handlers, 'GET', 'items/health')).log, ['other', 'health']);
    deepStrictEqual((await logged(handlers, 'GET', 'public/ping')).log, ['other', 'ping']);
    // another segment with the same controllers has its own decorators
    const plain = initSegment({ segmentName: segmentName(), controllers });
    deepStrictEqual((await logged(plain, 'GET', 'items/list')).log, ['class', 'other', 'list']);
  });

  await it('Stays out of fn()', async () => {
    initSegment({ segmentName: segmentName(), controllers, decorators: [trace('segment')] });
    log = [];
    await ItemController.list.fn();
    deepStrictEqual(log, ['class', 'other', 'list']);
  });

  await it('Guards a whole segment, a class with skip() aside', async () => {
    const handlers = initSegment({ segmentName: segmentName(), controllers, decorators: [authGuard()] });
    strictEqual((await call(handlers, 'GET', 'items/list')).status, 401);
    strictEqual((await call(handlers, 'GET', 'items/list', { authorization: 'Bearer ok' })).status, 200);
    // authGuard has no skip() mark here, trace has
    strictEqual((await call(handlers, 'GET', 'public/ping')).status, 401);
  });

  await it('Describes the schema of the segment and leaves the controllers as they were', async () => {
    const decorators = [operation.error(HttpStatus.UNAUTHORIZED, 'Unauthorized')];
    const withDecorators = await getSchema({ segmentName: 'described', controllers, decorators });
    const without = await getSchema({ segmentName: 'described', controllers });
    strictEqual('401' in (withDecorators.controllers.ItemRPC.handlers.list.operationObject?.responses ?? {}), true);
    strictEqual('401' in (withDecorators.controllers.PublicRPC.handlers.ping.operationObject?.responses ?? {}), true);
    strictEqual(without.controllers.ItemRPC.handlers.list.operationObject?.responses, undefined);
  });

  await it('Refuses what createDecorator did not make', () => {
    throws(
      () => initSegment({ segmentName: segmentName(), controllers, decorators: [prefix('x')] }),
      /decorators option of initSegment takes decorators made with createDecorator/
    );
    throws(
      () => initSegment({ segmentName: segmentName(), controllers, decorators: [trace as never] }),
      /decorators option of initSegment takes decorators made with createDecorator/
    );
  });
});
