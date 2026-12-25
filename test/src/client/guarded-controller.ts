import {
  createDecorator,
  del,
  get,
  HttpStatus,
  operation,
  post,
  prefix,
  procedure,
  query,
  type VovkRequest,
} from 'vovk';
import { z } from 'zod';
import { ApiError } from '../lib/error-format.ts';

z.config(z.locales.en());

type GuardMeta = { steps?: string[]; user?: string; guard?: string };

// adds its name to the steps the request went through
export const step = createDecorator((req: VovkRequest, next, name: string) => {
  const { steps = [] } = req.vovk.meta<GuardMeta>();
  req.vovk.meta<GuardMeta>({ steps: [...steps, name] });
  return next();
});

export const authGuard = createDecorator(
  (req: VovkRequest, next) => {
    // fn() has no headers
    if (req.headers && req.headers.get('authorization') !== 'Bearer test') {
      throw new ApiError(HttpStatus.UNAUTHORIZED, 'UNAUTHORIZED', 'Unauthorized');
    }
    req.vovk.meta<GuardMeta>({ user: 'ann' });
    return next();
  },
  { serverMeta: () => ({ guard: 'SERVER_ONLY' }) }
);

// a class decorator covers every route below, the segment's decorator runs before it
@authGuard()
@step('class')
@operation.error(HttpStatus.UNAUTHORIZED, 'Unauthorized')
@prefix('items')
export default class GuardedController {
  @get()
  static list = procedure().handle((req) => req.vovk.meta<GuardMeta>());

  @post()
  @step('member')
  static create = procedure({ body: z.object({ name: z.string().min(1) }) }).handle(async (req) => {
    const { name } = await req.vovk.body();
    if (name === 'taken') throw new ApiError(HttpStatus.CONFLICT, 'NAME_TAKEN', 'Name taken', { name });
    return { name, ...req.vovk.meta<GuardMeta>() };
  });

  // a POST that creates nothing
  @post('search', { status: 200 })
  static search = procedure({ body: z.object({ text: z.string() }) }).handle(async (req) => ({
    found: [(await req.vovk.body()).text],
  }));

  // a safe request with a body; Next.js has to serve the QUERY method for it to arrive
  @query('find')
  static find = procedure({ body: z.object({ text: z.string() }) }).handle(async (req) => ({
    found: [(await req.vovk.body()).text],
  }));

  @post('read-all', { status: HttpStatus.ACCEPTED })
  static readAll = procedure().handle(() => ({ queued: true }));

  @del('{id}', { status: HttpStatus.NO_CONTENT })
  static remove = procedure({ params: z.object({ id: z.string() }) }).handle(() => {});

  @get('{id}')
  static getOne = procedure({ params: z.object({ id: z.string() }) }).handle((_req, { id }) => ({ id }));

  @get('health')
  @authGuard.skip()
  @step.skip()
  static health = procedure().handle((req) => ({ ok: true, ...req.vovk.meta<GuardMeta>() }));
}

// the segment's step decorator leaves this class out
@step.skip()
@prefix('open')
export class GuardedOpenController {
  @get('ping')
  static ping = procedure().handle((req) => ({ pong: true, ...req.vovk.meta<GuardMeta>() }));

  // fn() of a member of the guarded class, called on the server
  @get('via-fn')
  static viaFn = procedure().handle(async () => ({
    list: await GuardedController.list.fn(),
    health: await GuardedController.health.fn(),
  }));
}
