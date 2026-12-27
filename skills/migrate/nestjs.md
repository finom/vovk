# From NestJS

Source: a NestJS HTTP API (Express or Fastify adapter), usually next to a separate front end. Target: one Next.js app that serves the front end and the API from one server, with one deployment.

The shape stays familiar. A NestJS controller becomes a Vovk.ts controller, a provider becomes a service, a module becomes a folder. What goes away is the dependency injection container, the module files and the custom server.

## Setting up

Which Next.js app the API moves into, and turning the NestJS project's own folder into it: `SKILL.md`, "Where the app runs" and "The old server's folder becomes the Next.js app". From the NestJS project also remove `emitDecoratorMetadata` and the NestJS scripts (`start:dev`, `start:prod`, `prebuild: rimraf dist`).

### The API prefix

`app.setGlobalPrefix('api')` keeps its URLs: the root segment serves `/api`. An app without a global prefix answered at `/cats`: add the fallback rewrite from `SKILL.md`, "Where the app runs".

## Files

| NestJS | Vovk.ts |
|---|---|
| `src/cats/cats.module.ts` | no file; the folder `src/modules/cat/` is the module |
| `src/cats/cats.controller.ts` | `src/modules/cat/cat-controller.ts` |
| `src/cats/cats.service.ts` | `src/modules/cat/cat-service.ts` |
| `src/cats/dto/*.dto.ts` | `src/modules/cat/cat-schemas.ts` (Zod) |
| `src/cats/entities/*`, repositories | stay as data code; imported by the service |
| `src/app.module.ts`, `src/main.ts` | `src/app/api/[[...vovk]]/route.ts` (the controller list) |
| guards, interceptors, pipes, filters | decorators and schemas, see below |

Keep the project's own file names if the user prefers them (`cats.controller.ts`); Vovk.ts doesn't care about names, only that the controller is in `route.ts`.

## Controllers

```ts
// NestJS
@Controller('cats')
@UseGuards(AuthGuard)
export class CatsController {
  constructor(private readonly catsService: CatsService) {}

  @Post()
  @Roles('admin')
  create(@Body() dto: CreateCatDto) {
    return this.catsService.create(dto);
  }

  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number, @Query('full') full?: string) {
    return this.catsService.findOne(id, full === 'true');
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.catsService.remove(id);
  }
}
```

```ts
// Vovk.ts
import { del, get, post, prefix, procedure } from 'vovk';
import { z } from 'zod';
import { authGuard, roles } from '../../decorators/auth';
import CatService from './cat-service';
import { CreateCat } from './cat-schemas';

@authGuard()
@prefix('cats')
export default class CatController {
  @post()
  @roles('admin')
  static create = procedure({ body: CreateCat }).handle(async ({ vovk }) => CatService.create(await vovk.body()));

  @get('{id}')
  static findOne = procedure({
    params: z.object({ id: z.coerce.number().int() }),
    query: z.object({ full: z.stringbool().optional() }),
  }).handle(async ({ vovk }, { id }) => CatService.findOne(id, vovk.query().full ?? false));

  @del('{id}', { status: 204 })
  static remove = procedure({ params: z.object({ id: z.coerce.number().int() }) }).handle(async (_req, { id }) => {
    await CatService.remove(id);
  });
}
```

| NestJS | Vovk.ts |
|---|---|
| `@Controller('cats')` | `@prefix('cats')`; with params too: `@Controller('teams/:teamId/members')` → `@prefix('teams/{teamId}/members')` |
| `@Get(':id')`, `@Post()`, `@Put`, `@Patch`, `@Delete` | `@get('{id}')`, `@post()`, `@put`, `@patch`, `@del` |
| `@Body() dto` | `body` schema; `await req.vovk.body()` |
| `@Query()`, `@Query('x')` | `query` schema; `req.vovk.query()` |
| `@Param('id')` | `params` schema; the handler's second argument |
| `@Headers('x')`, `@Req()`, `@Ip()` | `req.headers.get('x')`, `req`, the `x-forwarded-for` header |
| `@HttpCode(204)` | the `status` option: `@del('{id}', { status: 204 })` |
| `@Header(k, v)`, `@Redirect()` | the `headers` option of the HTTP decorator; `redirect()` from `next/navigation` or a returned `Response` |
| `@Res() res` with `res.status().json()` | return a `Response`; there is no response object to write to |
| `app.setGlobalPrefix('api')` | the segment's path: `/api` for the root segment |
| URI versioning (`/v1/cats`) | put the version in `@prefix('v1/cats')`, or a named segment `v1` |
| a method on an instance (`this.catsService`) | a static property; the service is imported |

**POST answers 201 in both.** A `@post` route answers 201 when its handler returns data, as `@Post()` does. A `@Post()` with `@HttpCode(200)` becomes `@post('login', { status: 200 })`.

A handler that returned nothing answered 200 (201 for POST) with an empty body. In Vovk.ts a handler that returns nothing answers `null` as JSON. Where the old body was empty, return `new Response(null, { status })`, or set `status: 204` when that was the status.

## Providers: no container

NestJS calls its services "providers". The service is the same thing in both frameworks; only the way to reach it differs. NestJS creates one instance and passes it to each constructor that asks for it. In Vovk.ts a service is a class with static methods, and the code that needs it imports it.

```ts
// NestJS
@Injectable()
export class CatsService {
  constructor(private readonly db: DatabaseService, private readonly mail: MailService) {}
  async create(dto: CreateCatDto) { /* this.db..., this.mail... */ }
}
```

```ts
// Vovk.ts
import { db } from '../../lib/db';
import MailService from '../mail/mail-service';

export default class CatService {
  static async create(input: CreateCatInput) { /* db..., MailService... */ }
}
```

Each thing the container did, and what does it now:

| The container gave you | Now |
|---|---|
| one shared instance | a module is loaded once: a `const` in a file, or static members |
| a constructor argument | an `import` |
| state kept on `this` (a cache, a map, a counter) | a `static` field, or a `const` in the module |
| `@InjectRepository(Cat)`, `PrismaService`, a connection | one client created in `src/lib/db.ts` and imported |
| `ConfigService.get('X')` | `process.env.X`, read (and checked) in one `src/lib/config.ts` |
| `useFactory` / `useValue` providers | a `const` exported from a file |
| the same class twice with different settings | a small factory function called twice |
| request-scoped providers (`Scope.REQUEST`, `@Inject(REQUEST)`) | pass the value as an argument from the controller; the current user comes from `req.vovk.meta()` |
| `forwardRef()` for two services that use each other | nothing: imports are resolved when the method runs |
| swapping a provider in tests (`overrideProvider`) | the test runner's module mock |
| `onModuleInit`, `onApplicationBootstrap` | code at the top of the module, or Next.js `instrumentation.ts` for work at server start |
| `onModuleDestroy` | usually nothing; the process ends |

Turning an injected class into a static one is mechanical, and it is the expected change, not a rewrite of the logic: remove `@Injectable()` and the constructor, add `static` to the methods and fields, replace `this.otherService.` with `OtherService.`. `this.ownMethod()` keeps working inside a static method. Don't build a container of instances by hand to avoid it: that keeps the thing the migration removes.

The Next.js dev server reloads a module each time a file it depends on is saved. A database client or an in-memory store created at the top of a module is then created again: one more connection pool per save, or the stored data gone. `globalThis` survives the reload, so keep that one object there. Only connections, stores and caches need this; a production build never reloads.

```ts
// src/lib/db.ts
const g = globalThis as unknown as { db?: Db };
export const db = (g.db ??= createDb());
```

## Guards, interceptors, pipes, filters, middleware

| NestJS | Vovk.ts |
|---|---|
| `AuthGuard` (reads a token, sets `request.user`) | a decorator: reads the token, throws 401 or puts the user into `req.vovk.meta<AuthMeta>({ user })` |
| `@Roles('admin')` + `RolesGuard` with `Reflector` | one decorator with an argument: `@roles('admin')` reads the user from meta, throws 403 |
| `@CurrentUser()` param decorator | `req.vovk.meta<AuthMeta>().user` in the handler |
| Passport strategy (JWT, local) | the same check written directly in the auth decorator (verify the token with `jose` or the library the strategy wrapped) |
| a global guard (`APP_GUARD`) with `@Public()` exceptions | `initSegment({ controllers, decorators: [authGuard()] })`, and `@authGuard.skip()` above each public route or class |
| `ValidationPipe` + `class-validator` DTOs | Zod schemas on the procedure |
| `ParseIntPipe`, `ParseBoolPipe`, `ParseUUIDPipe`, `DefaultValuePipe` | `z.coerce.number().int()`, `z.stringbool()`, `z.uuid()`, `.default(...)` |
| a logging or timing interceptor | a decorator that wraps `next()`; or `onBefore` / `onSuccess` / `onError` in `initSegment` for every request |
| a response-wrapping interceptor (`{ data: ... }`) | a decorator that wraps what `next()` returns, above the class or in `initSegment({ decorators })` as the interceptor was |
| `ClassSerializerInterceptor`, `@Exclude()` | an `output` schema without the field, or a mapping function in the service |
| an exception filter with a custom error body | the `errorFormat` of `initSegment` (`base`, "A different error format") |
| the app's own error class thrown by services (`ApiError` with a code and details) | make it extend `HttpException`: `super(status, message, details)`, with `code` as its own field. Services keep throwing it; `format` gets the same object and builds the old body |
| `NotFoundException('x')`, `BadRequestException`, … | `throw new HttpException(HttpStatus.NOT_FOUND, 'x')` |
| body limits (`app.useBodyParser('json', { limit })`) | `maxBodySize` of `initSegment` or of one `procedure` |
| Express middleware (`helmet`, request ids) | Next.js `middleware.ts` / `proxy.ts`, or headers in `next.config` |
| `app.enableCors(...)` | none needed on the same origin; otherwise `base`, "CORS" |
| `ThrottlerGuard` | a decorator with the same limits, or the host's rate limiting |

A class-level `@UseGuards` or `@UseInterceptors` goes above the class, and a global one (`APP_INTERCEPTOR`, `APP_GUARD`, `app.useGlobal...`) into `initSegment({ decorators: [...] })`. The segment's decorators run first, then the class ones, then the ones on the member. `@guard.skip()` above a member or a class leaves it out.

**Order.** NestJS runs middleware, then guards, then interceptors, then pipes, then the handler. Decorators written higher run first, so write them in that order: guards on top (auth above roles), interceptors below them in their NestJS order, then the HTTP decorator and the procedure. A guard that answers 403 then stops the request before a logging interceptor sees it, as it did in NestJS.

A decorator that wraps the result gets from `next()` exactly what the handler returned, `undefined` for a handler that returns nothing.

## DTOs to Zod

```ts
// NestJS
export class CreateCatDto {
  @IsString() @MinLength(1) name: string;
  @IsInt() @Min(0) age: number;
  @IsOptional() @IsEnum(Breed) breed?: Breed;
}
```

```ts
// Vovk.ts
export const CreateCat = z.object({
  name: z.string().min(1),
  age: z.number().int().min(0),
  breed: z.enum(Breed).optional(),
});
export type CreateCatInput = z.infer<typeof CreateCat>;
```

- Unknown keys: a `ValidationPipe` without `whitelist` kept them and passed them on, so use `z.looseObject`. `whitelist: true` dropped them: `z.object` does the same. `forbidNonWhitelisted: true` answered 400 for them: `z.strictObject`.
- `transform: true` turned query strings into numbers by the DTO's types: use `z.coerce.number()` on query and params.
- `PartialType(CreateCatDto)` → `CreateCat.partial()`. `PickType` / `OmitType` → `.pick()` / `.omit()`.
- An app that validated by hand (its own functions instead of DTO classes) keeps those functions if their error answers must stay the same; call them from the handler.

## Swagger

`@nestjs/swagger` decorators become `@operation` and the schemas (**`openapi`** skill):

| `@nestjs/swagger` | Vovk.ts |
|---|---|
| `@ApiTags('cats')` | `@operation({ tags: ['cats'] })` on each procedure |
| `@ApiOperation({ summary })` | `@operation({ summary })` |
| `@ApiResponse({ status: 200, type: Cat })` | the `output` schema |
| `@ApiResponse({ status: 404, description })` | `@operation({ responses: { 404: { description } } })` |
| `@ApiProperty()` on DTO fields | the Zod schema; `.meta({ description, examples })` |
| `@ApiBearerAuth()` | `@operation({ security: [{ bearerAuth: [] }] })` |
| `SwaggerModule.setup('docs', ...)` | a page with Scalar, or a procedure that returns `openapi` |

## Answers that differ unless you handle them

On top of the list in `SKILL.md` (which has the trailing slash, the headers and invalid JSON against a guard):

- **The error body.** NestJS answers `{ "statusCode": 404, "message": "x", "error": "Not Found" }`; a validation error has `message` as an array of strings. Vovk.ts has no `error` field and `message` is one string. If any client reads `error` or the array, write an `errorFormat` that answers that way. If the app had its own exception filter, port its output into `format`.
- **Unknown paths.** NestJS: `{ "statusCode": 404, "message": "Cannot GET /x", "error": "Not Found" }`. Outside the segment's prefix the Next.js app answers with its own 404 page.
- **Wrong method.** NestJS answered a known path with another method as 404 `Cannot PUT /cats`, the same as an unknown path. Vovk.ts answers 405: map it to that 404 in `route.ts`.
- **Case.** Express matched `/Cats` and `/cats` alike; Next.js paths are case-sensitive. Report it; don't work around it.
- **Query shape.** Express 5 parses the query with Node's `querystring`: `?a=1&a=2` is an array, `a[b]=1` and `a[]=1` stay literal keys. Express 4 (`qs`) made objects and arrays of them. `req.vovk.query()` gives arrays for repeated keys and for `a[]`, objects for `a[b]`. Put odd query cases in the record.
- **Route order.** NestJS matched in the order methods were written, so `@Get('me')` had to come before `@Get(':id')`. In Vovk.ts a path without params wins by itself; order doesn't matter.
- **Body size and parsers.** Express limits (`100kb` by default) and custom body parsers are gone, and a Next.js route handler has no limit. Set the old one with `maxBodySize`, in bytes: `initSegment({ controllers, maxBodySize: 102_400 })`, and `procedure({ maxBodySize })` for a route that takes more. A custom raw-body parser (webhooks) becomes `await req.text()` in a procedure without a `body` schema; call `await req.vovk.body()` before it, as `maxBodySize` counts a chunked body only there.

## What has no place in Next.js

Say so to the user before starting; these decide whether the whole app can move.

- **WebSocket gateways** (`@WebSocketGateway`): Next.js route handlers don't hold sockets. Streams from server to client can move to JSON Lines (**`jsonlines`** skill); two-way sockets need a separate service.
- **Microservice transports** (`@MessagePattern`, Kafka, RabbitMQ, gRPC consumers), **queues** (`@nestjs/bull` processors) and **cron** (`@nestjs/schedule`): these are long-running workers. Keep them in a small worker process that imports the same services, or move cron to the host's scheduler calling an endpoint.
- **GraphQL** resolvers: not covered here.
- **On serverless hosts**, in-memory state and background timers don't survive between requests. An app that relies on them runs on a long-lived Node server (`next start`) or moves that state to a store.

The HTTP API itself (controllers, services, guards, pipes, filters, Swagger) all moves.

## Remove at the end

`@nestjs/*`, `reflect-metadata`, `rxjs` (if only NestJS used it), `class-validator`, `class-transformer`, `nest-cli.json`, `tsconfig.build.json`, `src/main.ts`, every `*.module.ts`, and `emitDecoratorMetadata` in `tsconfig.json` (Vovk.ts needs `experimentalDecorators` only). Scripts become `next dev`, `next build`, `next start`. Unit tests that built a `TestingModule` call the service's static methods directly; controller tests call `Controller.method.fn({ body, params, query })`. A procedure whose decorator reads the raw request (`req.text()`, `req.headers`) has no such request under `.fn()`: test it through the handler exported from `route.ts`; it takes the catch-all's params as its second argument: `await GET(new Request('http://localhost/api/cats') as never, { params: Promise.resolve({ vovk: ['cats'] }) })`.
