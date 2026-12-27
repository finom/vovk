---
name: base
description: Vovk.ts essentials — ALWAYS load first for any Vovk.ts task, including a page that loads data, a server action, a form, a back end or an API in a project that has vovk.config.* or .vovk-schema/. Holds what a typical build needs, checked against vovk 4's code - project layout, a complete endpoint, how requests, validation and errors behave, status codes, a custom error format, CORS, and how to get the schema, the typed client and the OpenAPI document. The other vovk:* skills go deeper on one topic each; load them only for that topic.
---

# Vovk.ts essentials

What a typical API build needs. Every fact here matches vovk 4.1's code: don't read `node_modules/vovk*` to check it (version, exports, CLI), and don't `WebFetch` vovk.dev. If something is missing, say so. The installed version is the `vovk` entry in `package.json` (`require('vovk/package.json')` throws: the file isn't exported); the `vovk` bin is in `node_modules/.bin`.

Deeper topics, one skill each: `procedure` (`.fn()`, content types, uploads, downloads, server actions), `decorators` (auth, `meta`, stacking), `authorization` (permissions, ownership checks, lists by the person), `segment` (several or static segments), `rpc` (client options, fetcher), `openapi` (`@operation`, Scalar), `jsonlines` (streaming), `tools` (AI tools, MCP), `config`, `init`, `migrate` (moving an existing API to Vovk.ts: route handlers, NestJS, any framework), `bundle`, `mixins`, `multitenant`, `python`, `rust`.

## What `vovk` exports

- Values: `procedure`, `initSegment`, `get`, `post`, `put`, `patch`, `del`, `head`, `options`, `query`, `prefix`, `operation`, `createDecorator`, `HttpException`, `HttpStatus`, `HttpMethod`, `JSONLinesResponder`, `progressive`, `toDownloadResponse`, `controllersToStaticParams`, `multitenant`, `deriveTools`, `ToModelOutput`, `cloneControllerMetadata`.
- Types: `VovkRequest`, `VovkBody`, `VovkQuery`, `VovkParams`, `VovkInput`, `VovkOutput`, `VovkIteration`, `VovkReturnType`, `VovkYieldType`, `VovkConfig`, `VovkSchema`, and a few more for tools and streams.
- Other entry points: `vovk/fetcher` (`fetcher`, `createFetcher`), `vovk/create-rpc`, `vovk/create-validate-on-client`.

## Rules

- Node.js 24.15+ (or Bun 1.4+, Deno 2.9+), Next.js 15+ App Router, TypeScript 5.5+.
- Commit `.vovk-schema/`; the generated client dir (`src/client`) is gitignored and rebuilt by `prebuild`.

## Layout

- **Segment**: `src/app/api/[[...vovk]]/route.ts` serves `/api/*`. Create it once with `npx vovk new segment`.
- **Module**: `src/modules/<name>/<name>-controller.ts` and `<name>-service.ts`. `npx vovk new controller service <name> --empty` writes both and adds the controller to `route.ts`; writing them yourself and adding the controller to `controllers` works the same. `<name>` is camelCase (`userProfile`).
- **Controller**: static procedures. A procedure reads the validated input and calls the service. An HTTP decorator makes it an endpoint; without one it is a typed server function.
- **Service**: general-purpose server-side functions: business logic and data, plain typed arguments, never `req`.

## Where server code goes

- Everything that needs a guard (auth, access) or validation is a **procedure**, endpoint or not.
- Everything else on the server is a **service** function, called by procedures.
- A page, a layout, a server action or any other server code calls a procedure with `.fn()`, never the database: `await ArticleController.list.fn({ query: { q } })`. A server action is a `'use server'` shell around one `.fn()` call. Its guards and validation run the same as over HTTP. Details: `procedure`.
- Don't repeat a guard in the page: call `.fn()` and handle its 401.
- No loose server files: a function that reads data, checks access or checks input does not go to `src/lib` or next to a page. `src/lib` holds set-up (a database client) and code the browser loads too.

```ts
// src/app/api/[[...vovk]]/route.ts
import { initSegment } from 'vovk';
import ArticleController from '../../../modules/article/article-controller';

const controllers = { ArticleRPC: ArticleController }; // the key is the client module name
export type Controllers = typeof controllers;

export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } = initSegment({ controllers });
```

## An endpoint

```ts
// src/modules/article/article-controller.ts
import { get, post, prefix, procedure, operation, HttpException, HttpStatus } from 'vovk';
import { z } from 'zod';
import ArticleService from './article-service';

const Article = z.object({ slug: z.string(), title: z.string() });

@prefix('articles')
export default class ArticleController {
  @operation({ summary: 'List articles' })
  @get()                                    // GET /api/articles?limit=20
  static list = procedure({
    query: z.object({ limit: z.coerce.number().int().max(100).default(20) }),
    output: z.object({ articles: z.array(Article) }),
  }).handle(async ({ vovk }) => ArticleService.list(vovk.query()));

  @operation({ summary: 'Get an article' })
  @get('{slug}')                            // GET /api/articles/{slug}
  static get = procedure({
    params: z.object({ slug: z.string() }),
    output: Article,
  }).handle(async (_req, { slug }) => {
    const article = ArticleService.find(slug);
    if (!article) throw new HttpException(HttpStatus.NOT_FOUND, 'Article not found');
    return article;
  });

  @operation({ summary: 'Create an article' })
  @post()                                   // POST /api/articles, 201
  static create = procedure({
    body: z.object({ title: z.string().min(1) }),
  }).handle(async ({ vovk }) => ArticleService.create(await vovk.body()));
}
```

URL = `/api/<segment>/<@prefix>/<path>`, empty parts dropped. `{name}` in a path is a param. `@put`, `@patch`, `@del`, `@head`, `@options` work the same.

A path equal to a route with no params gets that route, whatever the order (`users/me` over `users/{id}`). If two routes with params match the same path, the request answers 500 `Conflicting routes found: …`.

`output` is optional. It checks the returned value and becomes the response schema in the OpenAPI document. Without it the client takes the handler's return type, including the body type of `NextResponse.json(…)`.

## Requests

- `await req.vovk.body()`, `req.vovk.query()`, `req.vovk.params()` return the validated input; the handler's second argument is the params. These also work under `.fn()`, where `req.json()` and `req.nextUrl` don't.
- Query values arrive as strings: use `z.coerce.number()`, `z.stringbool()` (not `z.coerce.boolean()`, which makes `"false"` true) or `z.enum`. Repeated keys (`tag=a&tag=b`) and `tag[]=a` give arrays, `filter[status]=open` gives objects, and a lone value for an array field becomes a one-item array.
- Headers and cookies: `headers()` / `cookies()` from `next/headers`, or `req.headers` over HTTP only.
- Validation takes any Standard Schema library that also gives JSON Schema: Zod 4 and ArkType as they are, Valibot wrapped in `toStandardJsonSchema()`.

## Responses

- A returned value is sent as JSON with status 200, or 201 from a `@post` route. `undefined` and `null` send `null`.
- The `status` option of the HTTP decorator sets another status: `@post('search', { status: 200 })` for a POST that creates nothing, `@del('{id}', { status: 204 })` (no body is sent with 204). It works with an `output` schema too.
- A returned `Response` is sent as it is, with its own status: `NextResponse.json(data, { status: 202 })` (from `next/server`, so the client keeps the body type), or one with headers. With an `output` schema return the data instead: the output check runs on the returned value, so a `Response` fails it with a 500.
- HEAD gets the GET route's status and headers, without a body.

## Errors

`throw new HttpException(HttpStatus.NOT_FOUND, 'Article not found', cause?)` answers with that status and this body:

```json
{ "statusCode": 404, "message": "Article not found", "isError": true }
```

The generated client throws it again as `HttpException` with the same `statusCode` and `message`. The third argument, `cause`, stays on the server: `onError` and logs get it. To send it, add it in the error format (below).

`HttpStatus` names: `OK`, `CREATED`, `ACCEPTED`, `NO_CONTENT`, `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`, `CONFLICT`, `GONE`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `UNPROCESSABLE_ENTITY`, `TOO_MANY_REQUESTS`, `INTERNAL_SERVER_ERROR`, `NOT_IMPLEMENTED`, `SERVICE_UNAVAILABLE`, and the other standard codes.

What vovk answers by itself, in the same body:

| Case | Status | `message` |
|---|---|---|
| body, query or params fail their schema | 400 | `Validation failed. Invalid body: <issue> at <path>, …`, up to 20 issues |
| a required body is missing | 400 | the same, validated as `undefined` |
| invalid JSON | 400 | `Invalid JSON body: …` |
| a body whose `Content-Type` isn't the procedure's (JSON by default), or none | 415 | `Unsupported media type: …` / `Missing Content-Type header` |
| a body over `maxBodySize` (off by default) | 413 | `The request body is larger than <n> bytes` |
| no route for the path in the segment | 404 | `Route '<path>' is not found for <METHOD> method at the root segment` |
| the path has routes, not for this method | 405 | `Method <METHOD> is not allowed …`, with an `Allow` header |
| the returned value fails `output` | 500 | `Validation failed. Invalid output: …`; in production `Internal server error` |
| any other thrown error | 500 | its message; in production `Internal server error` |

Order: `onBefore`, the decorators, then the procedure's checks (content type, body, query, params), the handler, the `output` check, and back out through the decorators. `onError` in `initSegment({ onError })` sees every error for logging; it can't change the response.

Body limit, in bytes: `initSegment({ controllers, maxBodySize: 1_000_000 })` for every procedure, `procedure({ maxBodySize: 50_000_000, … })` for one, which wins. It counts what a body schema or `req.vovk.body()` reads.

An error answer is JSON, keeps the CORS and custom headers of the route, and leaves out the route's cache headers (not `no-store`) and the ones that describe the body (`content-type`, `content-disposition`, …). `content-security-policy` stays.

### A different error format

The body above is vovk's format. When a spec requires another error body, write one object: `format` makes the body on the server, `parse` reads it in the generated client.

```ts
// src/lib/error-format.ts: loaded by the server and the browser, so no server-only imports
import { HttpException, type VovkErrorFormat } from 'vovk';

export const errorFormat = {
  format: (error) => ({ error: { code: error.statusCode, message: error.message, details: error.cause } }),
  parse: ({ error }, response) => new HttpException(response.status, error.message, error.details),
} satisfies VovkErrorFormat<{ error: { code: number; message: string; details?: unknown } }>;
```

```ts
// route.ts
export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } = initSegment({ controllers, errorFormat });
```

```js
// vovk.config.mjs: the generated client imports the same file
outputConfig: { imports: { errorFormat: './src/lib/error-format.ts' } }
```

- Every error of the segment gets that body with the error's status: thrown errors, validation (`error.cause.issues` holds up to 20 `{ message, path, code, … }`), 404 for no route, 405.
- `format` gets an `HttpException`; a subclass you threw (`class ApiError extends HttpException` with a `code` field) arrives as itself. Return a `Response` to change the status or the headers too.
- `parse` gets the parsed JSON body (the text, when it isn't JSON) and the `Response`; the client throws what it returns, so `catch` gets the same class the server threw.
- An optional `schema` (JSON Schema of the body) replaces vovk's error schema in OpenAPI for the errors `@operation.error` documents.
- To send only the cause, with the issues of a failed validation, keep vovk's shape: `errorFormat: { format: (error) => ({ ...error.toJSON(), cause: error.cause }) }`. No `parse` and no config line: every client reads `cause` from the body. Check that no error you throw has a private `cause`.
- One segment only: `outputConfig.segments.<name>.imports.errorFormat`.

A decorator can also catch errors for its own procedures: `next()` throws the `HttpException` (a validation error's `cause.issues` holds the library's own issues), and the decorator returns any `Response`. It doesn't see 404, 405 or errors from other decorators above it.

A client without `parse` still throws `HttpException` with the HTTP status and takes the message from the body's `message`. For an [OpenAPI mixin](https://vovk.dev/mixins) set the path of the message with `errorMessageKey` in the mixin's config.

## CORS

`@get('x', { cors: true })` adds `access-control-allow-origin: *` and `access-control-allow-headers: content-type, content-disposition, authorization, x-meta` to that route's responses, errors included, and answers its preflight (200, with `access-control-allow-methods`). `route.ts` must export `OPTIONS`. A 404 for an unknown path gets no CORS headers. For every route at once, add the headers in Next.js middleware (`proxy.ts`).

## Decorators

`createDecorator(handler)` returns a decorator factory: `const auth = createDecorator(async (req, next, role?: string) => …)`, applied as `@auth()` or `@auth('admin')` (always called). `req` is a `VovkRequest`, `next: () => Promise<unknown>`, and the extra parameters are what the factory takes, type-checked at the call site. An optional second argument, `{ schema, serverMeta }`, runs no code per request: `schema(...args)` adds to the procedure's schema (as `@operation` does), which is public; `serverMeta(...args)` returns an object kept on the server (or a function of the object collected so far, to join values), which `req.vovk.meta()` starts from and `deriveTools` gives as `tool.serverMeta`. `next()` returns the handler's value, after the `output` check, or throws. What the decorator returns is the response: a value is sent as JSON with the route's status, a `Response` as it is. Decorators written higher run first; the HTTP decorator's position among them doesn't matter.

The same decorator goes above a controller class, where it wraps every route and every other procedure of the class before the members' decorators (`@auth() @prefix('users') export default class …`), or into `initSegment({ controllers, decorators: [auth()] })`, where it wraps every HTTP request of the segment before the class ones. `@auth.skip()` above a member or a class leaves it out. `fn()` of a controller member runs the decorators of its class and its own, not the segment's. Request state: `req.vovk.meta<T>(value?: T | null): T` merges `value` into the request's meta and returns it; `req.vovk.meta<T>()` reads it, `null` clears it. A helper that takes the request types it `VovkRequest` (from `vovk`). Auth patterns: `decorators` skill.

## Schema, client and OpenAPI

- `.vovk-schema/` comes from the running dev server. After changing controllers, run `PORT=<port> npx vovk dev --next-dev --exit`: it starts Next.js, writes `.vovk-schema/` and the client, stops, and exits with 1 on failure. `npx vovk generate` only rebuilds the client from the existing `.vovk-schema/`; `npm run build` runs it first (`prebuild`).
- The client is in `src/client`, imported as `@/client`: `await ArticleRPC.get({ params: { slug } })`, with `body` and `query` the same way. Its `apiRoot` is `/api`; outside a browser pass a full URL: `ArticleRPC.get({ params, apiRoot: 'http://localhost:3000/api' })`, or `ArticleRPC.withDefaults({ apiRoot })`.
- A plain Node script can't load the client (TypeScript with extensionless imports); run it with `tsx`: `npx tsx scripts/smoke.ts`. Use `.ts` with an `async function main()`, not `.mts`: the project isn't `"type": "module"`, so in an `.mts` file a default import of a project file (a controller) arrives as `{ default }`. A script can call a procedure without a server: `await UserController.getUser.fn({ params })`. tsx loads no `.env` file: `npx tsx --env-file=.env.local scripts/smoke.ts`. Next.js never overrides a variable already set in the shell, so a shell `DATABASE_URL` wins over `.env.local`. In such a script, check an error's `statusCode`: `instanceof HttpException` can fail there, since tsx may load vovk twice.
- The OpenAPI document: `import { openapi } from '@/client/openapi'` (also `src/client/openapi.json`). It lists only procedures with an `@operation` decorator. The `output` schema becomes the response under the route's status (`200`, `201` for `@post`, or the `status` option); add other responses with `@operation({ responses: { 201: { description: 'Created' } } })`, merged over it. Serve it from a procedure that returns `openapi`.
