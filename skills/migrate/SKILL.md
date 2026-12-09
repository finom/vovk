---
name: migrate
description: Move an existing back end to Vovk.ts, whole and working, from any HTTP framework — plain Next.js Route Handlers (`route.ts` files), NestJS (into Next.js, one server for the front end and the API), Express, Fastify, Hono, ts-rest, tRPC and others. Use when the user says "migrate / move / port / convert / refactor to Vovk", "replace NestJS with Next.js", "merge the API into the Next.js app", "one server instead of two", "turn these route.ts files into controllers", or asks to clean up a large folder of route handlers. Gives the order of work, what each kind of code becomes, what must stay the same for clients (paths, status codes, bodies), and how to prove it with the same requests before and after. NestJS has its own reference in this skill. Load `base` first; it holds the Vovk.ts side.
---

# Migrate to Vovk.ts

The source app works today. The migrated app must answer the same requests the same way. That is the whole job: nothing new, nothing better, nothing dropped.

The Vovk.ts side (layout, a complete endpoint, errors, status codes, schema and client) is in **`base`**. Load it first. This skill adds the order of work and what the old code becomes. It holds for any source framework. For NestJS read [nestjs.md](./nestjs.md) too.

## Rules

- **Migrate all of it.** The result has one way to write an endpoint. Don't leave half the API in the old style: two styles means two ways to do auth, validation and errors, and the next person copies the wrong one. The few handlers that may stay are named below.
- **Same contract.** Method, path, status code, response body and headers stay as they are, error cases too. Clients, mobile apps and tests depend on them. Where Vovk.ts answers differently by itself (listed below), make it answer the old way, or tell the user which answers change and why.
- **Don't fix or improve while moving.** A bug in the old handler moves as it is; note it for the user. A changed behavior hidden in a migration can't be reviewed.
- **Business logic moves untouched.** Service code, data access and helpers are copied, not rewritten. Only the layer that talks HTTP changes.
- **Small steps that run.** One module at a time, app building and answering after each. When every old handler imports one shared wrapper that must change, moving them all in one step is fine.

## Order of work

1. **Read the source.** List every endpoint: method, path, auth, input, status codes, response. Count them. Note what runs around the handlers: auth, logging, error formatting, CORS, rate limits, config, start-up code. Check that each such file is really applied (registered in the app's start-up or on a route): code that was never wired in is not moved, and is named in the report.
2. **Record what it answers now.** Before changing anything, get a record to compare with later:
   - the project's own request tests (e2e, supertest, Hurl, Postman), if it has them: run them and keep the result;
   - otherwise write a script that calls every endpoint, the error cases too (no token, bad input, unknown id, wrong method), and saves method, path, status and body to a file. Start the old app and run it.
   Without this record there is no proof at the end. Don't skip it because the app is small.
   Replace what changes between runs (ids, tokens, timestamps, in bodies and in the paths that carry them) with placeholders, cut a framework's HTML error page down to its status, and don't compare `x-powered-by`. Run the record twice on the old app: the two files must be identical before the record is worth comparing with anything.
   **Make the record complete now.** The next steps change `package.json` (for example `vovk init` raises Zod 3 to Zod 4) and remove old files, so the old app may not start again. To be able to run it later, keep an untouched copy first: `git worktree add ../<app>-before` (then install there), or a plain copy of the folder.
3. **Set up Vovk.ts** in the target Next.js app (the **`init`** skill; "Where the app runs" below). Create the segment that will own the API prefix. Use the project's package manager throughout (`yarn dlx vovk-cli@latest init`, `yarn vovk …`, `pnpm dlx`, `bunx`). Skip the questions and follow-ups of `init`; this skill decides where the app goes and does the segment and the modules. Paths here are written with `src/`; an app without it has `app/`, `modules/` and `client/` at the root.
4. **Move the shared parts first**: auth, the error format, config, the data layer. Check them with one real endpoint.
5. **Move the endpoints, module by module.** For each: schemas, service, controller, add the controller to `route.ts`, remove the old code, run the record for that module.
6. **Regenerate** the schema and client: `PORT=<port> npx vovk dev --next-dev --exit`. Never use a port the user's own apps run on. After deleting route files, delete `.next` and run `npx next typegen`: the old generated types still name the deleted files and fail the type check.
7. **Compare.** Run the record from step 2 against the migrated app. Every difference is fixed, or reported to the user as a change with its reason.
8. **Remove the old stack**: its packages, config files, scripts, start-up files. Then `npm run build` and the type check must pass.
9. **Offer the client.** If the app calls its API with hand-written `fetch`, ask the user whether to move those calls to the generated client ("Client call sites").
10. **Report**: endpoints before and after (the counts must match), the compare result, each answer that changed, and anything not moved with the reason.

## Where the app runs

- **The source is already a Next.js app** (`route.ts` files, `pages/api`, or a library mounted in a catch-all route such as ts-rest, tRPC or Hono): nothing moves to another server. Vovk.ts serves the API from one catch-all file, `src/app/api/[[...vovk]]/route.ts`.
  - Next.js prefers a more specific route file over a catch-all. While both exist, an old `app/api/users/[id]/route.ts` still answers its path and everything else goes to Vovk.ts. So: write the controller for a folder, **delete that folder's old route files**, check its endpoints, go on. Deleting is what switches a path over.
  - Two catch-alls can't share a folder. An old catch-all under the API prefix (the library's `[...rest]/route.ts`, or the app's own JSON 404) is deleted before `npx vovk new segment`, after the record is taken.
- **The source is its own server** (NestJS, Express, Fastify, Hono on Node): the API moves into a Next.js app. If the front end is Next.js, into that app: one server, one deployment, and the CORS setup and the API base URL setting can go. Otherwise a new Next.js app, which can stay API-only. Ask the user which, if the repo doesn't make it clear. Setting it up in the old project's own folder: the next section.
- **The old app had no `/api` prefix** (it answered at `/users`): keep its URLs with a fallback rewrite in `next.config`, `rewrites() { return { fallback: [{ source: '/:path*', destination: '/api/:path*' }] } }`. It also gives unknown paths the API's JSON 404. The `/api/users` form then answers too; say so in the report. When the app has pages too, list the API's own path prefixes instead of `/:path*`.

### The old server's folder becomes the Next.js app

When the old server's own project becomes the Next.js app (no front end, or the user wants the same folder), `create-next-app` doesn't fit: the folder isn't empty. Do it by hand, after the record of step 2 is taken and a copy of the old app is kept:

1. Remove the old framework's packages and scripts from `package.json` (the framework, its Node adapter, `tsx` / `ts-node` / `nodemon` if only the old `dev` script used them) and install Next.js: `npm i next react react-dom` and `npm i -D typescript @types/node @types/react @types/react-dom`.
2. `tsconfig.json` gets Next.js settings: `"module": "esnext"`, `"moduleResolution": "bundler"`, `"paths": { "@/*": ["./src/*"] }`, `"noEmit": true`; remove `outDir`, `module: nodenext`, the old framework's `jsx` settings and `"useDefineForClassFields": false` (the test runner needs it on for decorators, **`procedure`** skill, "Testing"). A project that imported with `.js` endings (`./cats.service.js`) drops them; remove `"type": "module"` from `package.json` (config files that relied on it, such as `vitest.config.ts`, become `.mts`).
3. `mkdir -p src/app` **before** `vovk init`, so the client goes to `src/client` and `.gitignore` gets the right line.
4. `npx vovk-cli@latest init -y --validation-library zod`, then `npx vovk new segment`.
5. Scripts: `dev`, `build` and `start` are Next.js's. A start script that took the port from the environment becomes `next start -p ${PORT:-3000}`. `vovk init` replaces `dev` and adds `prebuild`; it leaves the other scripts.

On its first run Next.js adds its own keys to `tsconfig.json` (`jsx`, `plugins`, `include`) and writes `AGENTS.md` and `CLAUDE.md`; leave them.

## What each kind of code becomes

| In the old app | In Vovk.ts |
|---|---|
| a router, a controller class, a folder of route files for one resource | one controller: `@prefix('users')`, a procedure per endpoint |
| `GET /users/:id` or `users/[id]/route.ts` | `@get('{id}')`; keep the param names |
| a path param, the query string, the JSON body | `params`, `query`, `body` schemas on `procedure()` |
| a contract or DTO that describes the input | the same schemas; Zod schemas move as they are |
| the code between reading the input and answering | a service method with plain arguments, no request object |
| middleware, a guard, a wrapper around handlers (auth, roles, logging, rate limit) | a decorator from `createDecorator` on each procedure that had it (**`decorators`** skill); the user goes into `req.vovk.meta()` |
| an error handler or exception filter that formats errors | one mapping in `route.ts` (`base`, "A different error format") |
| `res.status(201).json(x)`, `{ status: 201, body: x }`, `c.json(x, 201)` | `return NextResponse.json(x, { status: 201 })`; a plain 200 is `return x` |
| a redirect, a stream, a file, an empty 204 | return the `Response` as it is |
| a signed webhook that needs the raw body | no `body` schema and no `contentType`; `await req.text()` |
| a multipart upload | `contentType: 'multipart/form-data'` with a `body` schema (**`procedure`** skill) |
| a client made from a contract or a router type (`initClient`, tRPC client, `hc`) | the generated client, `import { UserRPC } from '@/client'` (**`rpc`** skill); see "Client call sites" |
| a hand-written or generated OpenAPI document | built in: `@operation` on each procedure (**`openapi`** skill) |
| per-route options (`maxDuration`, `runtime`, a longer timeout on one path) | they are per segment now: a named segment for the paths that differ (**`segment`** skill) |
| WebSockets, queue workers, cron jobs, message consumers | not HTTP endpoints: they stay in a separate process that imports the same services. Tell the user before starting |

A controller without `@prefix` can hold full paths (`@get('workspaces/{workspaceId}/labels')` next to `@get('labels/{labelId}')`), and a prefix may hold params (`@prefix('teams/{teamId}/members')`). A path without params wins over one with params by itself (`users/me` over `users/{id}`); the order of methods doesn't matter. That holds per method: if `notifications/read-all` has only `POST`, a `DELETE /notifications/read-all` goes to `DELETE notifications/{id}` with the id `read-all`, where separate route files answered 405 or 404. Put such paths in the record; where one shows up, answer the old way in the `route.ts` wrapper.

**What may stay as it is.** Only handlers that aren't the app's own API code, each named in the report: a route file owned by a library (an auth library's `[...nextauth]`, uploadthing, inngest), a route handler outside the API prefix that serves a file or a callback page (`feed.xml`, `auth/callback`), and Next.js `middleware.ts` / `proxy.ts`.

## One module, the same way every time

```
src/modules/<name>/
  <name>-schemas.ts      // Zod schemas, shared by controller and service types
  <name>-service.ts      // the old business logic, static methods, no req
  <name>-controller.ts   // procedures: read validated input, call the service
```

- Input the old code read by hand (`req.json()`, `searchParams`, a DTO class, a contract) becomes `body`, `query` and `params` schemas on `procedure()`.
- What the old code checked by hand and answered 400 for is now the schema's job. Keep a hand-written check only when it has an answer of its own (another status or a required message).
- **Every procedure gets its schemas, also when the old validation must stay.** This includes apps that validate inside their services with their own error list and codes. The schemas are what types the client and fills the OpenAPI document; a migration without them leaves the app with none of that. When the old validators' exact error answers are part of the contract (their texts, their list of fields), keep calling them in the handler and add the schema with `disableServerSideValidation: ['body', 'query']`: the schema is still emitted, the old code still answers. With it the body's content type isn't checked either (no 415), and the handler reads the raw input itself: `await req.json()` or `req.text()` for the body (in the handler or in a decorator, which can pass it on in `req.vovk.meta()`), `new URL(req.url).searchParams` for the query. An old validator that took the query as an object gets the object its old parser made; for Express 5 that is `querystring.parse(new URL(req.url).search.slice(1))` from `node:querystring`.
  ```ts
  static create = procedure({
    params: z.object({ workspaceId: z.string() }),
    body: CreateLabel,                       // types the client, fills OpenAPI
    disableServerSideValidation: ['body'],   // the old validator answers, as before
  }).handle(async (req, { workspaceId }) => LabelService.create(workspaceId, await readBody(req)));
  ```
  Write each schema from what the old validator accepts (its fields, types and limits), not looser; `z.looseObject` where unknown keys were let through. Where a schema can't say what the old check did (trim before length, unique items), the nearest schema is fine: the old code is what answers. The body reader the handler calls is the old one, copied (what it did with an empty body, a non-object, broken JSON). A procedure with no `body` schema never touches the body.
- `output` schemas are optional. Add one where the old code had a response schema (a contract's `200`, a response DTO) **and** the handler returns plain data; a handler that returns a `Response` in any branch, or one under a decorator that reshapes the body (a `{ data }` wrapper), gets none, and its other statuses go to `@operation({ responses })` for the document. Without `output` the client takes the handler's return type.
- **Services.** New service files are classes with static methods. Existing files of plain exported functions can stay as they are, where they are (`import * as labels from '@/services/labels'`); a class with injected dependencies becomes static ([nestjs.md](./nestjs.md), "Providers").
- **The app's own error class.** A thrown error that isn't an `HttpException` answers 500. When services throw their own class (`ApiError` with a code and details), make it extend `HttpException` and pass its fields as the cause, `super(status, message, { code, details })`; the mapping in `route.ts` then builds the old body from `cause` (an `HttpException`'s cause is sent in production too). The services don't change.
- **Error answers of a handler**, two ways. Throw `HttpException(status, message)` and let the mapping in `route.ts` build the old error body: the handler returns plain data, can have an `output` schema, and the client's type is clean. Or keep the old body in place with `NextResponse.json(body, { status })`, when it has fields the mapping can't rebuild.
- **A handler that answers an error body with `NextResponse.json(...)` returns `NextResponse.json(...)` from every branch**, the success one too. The client takes the body type only when every branch is a response; a mix of plain data and `NextResponse` leaves `NextResponse<…>` in the client's type. Don't add `output` to such a procedure: the output check runs on what the handler returns and a `Response` fails it.
- Decorators written higher run first, and all of them run before the procedure reads and checks the input. Keep the old order: auth, then roles, then what wrapped the handler (logging, response wrapping).
- A helper that takes the request from procedures with different schemas types only what it uses, `(req: { vovk: Pick<VovkRequest['vovk'], 'meta'> })`, or takes `VovkRequest<any, any, any>`: a plain `VovkRequest` parameter rejects a request whose `query` is typed by a schema.
- A helper that takes a raw `URLSearchParams` gets `new URL(req.url).searchParams`; `req.nextUrl.searchParams` is typed by the `query` schema.

## Answers that differ unless you handle them

Record these cases in step 2, then check each one in step 7.

- **Status codes.** A returned value answers 200. Where the old endpoint answered 201 or 204, return `NextResponse.json(data, { status: 201 })` or `new Response(null, { status: 204 })`, or use the `status` decorator from `base` when the procedure has an `output` schema.
- **The error body.** Vovk.ts answers `{ statusCode, message, isError, cause? }`. If clients read another shape, map it once in `route.ts` (`base`, "A different error format"). It covers validation errors, 404 and 405 too. In the mapping, tell Vovk.ts's own no-route 404 (its message starts with `Route '`, and it has no `cause`) from a 404 a handler threw or returned, and map only the first to the old "not found" answer.
- **Validation errors** answer 400 with Vovk.ts's own message. If the old API answered 422, or a list of field errors in its own shape, map it in the same place: the issues are in `cause.issues`.
- **Unknown paths** under the segment answer 404 in the error body above, not the framework's own 404 page. An old message that named the request (`Cannot GET /api/x`) is rebuilt in the `route.ts` wrapper, which has the request. Outside the segment Next.js answers its HTML 404; an API-only app that answered JSON there gets a route handler at `src/app/[[...notfound]]/route.ts` that returns the old 404.
- **Wrong content type**: a body sent without `Content-Type: application/json` answers 415. Old handlers that called `req.json()` on anything accepted it. If a client sends JSON with another content type, list those types in the procedure's `contentType`.
- **Query values are strings.** Where the old code did `Number(searchParams.get('page'))`, the schema does `z.coerce.number()`. Booleans: `z.stringbool()`; with server validation off, `z.enum(['true', 'false'])` says what the old code accepts.
- **Zod 4 issue texts.** Vovk.ts needs Zod 4.2 or newer. An app on Zod 3 gets other issues in validation errors: the texts differ and so do some fields (`received` is gone, `origin` and `format` are new). The envelope around them can be kept, the issues themselves can't. `zod/v3` still imports the old API for code that isn't a procedure schema.
- **Wrong method, HEAD, OPTIONS.** A known path with another method answers 405 with an `Allow` header. Export from `route.ts` the methods the old app answered. `HEAD` is answered from the `GET` route (its status and headers, no body). Without an `OPTIONS` export Next.js answers `OPTIONS` itself with 204 and an `Allow` header, as it did for old route files. `vovk new segment` writes `OPTIONS` into the export list: remove it there unless the API needs CORS. To answer `HEAD` another way than the `GET` route does, export your own `HEAD` function from `route.ts`. If the old app answered wrong methods another way (404, an empty 405), map it in `route.ts`: delete `Allow` when the status changes, and map `HEAD` by status, since it has no body to read.
- **Invalid JSON** answers 400 before the handler runs; an old handler's own `catch` may have answered something else. And decorators run before the body is read, so a request with a broken body and no token answers 401, where a server that parsed the body first answered 400.
- **Headers and slashes.** Next.js answers `content-type: application/json` (Express added `; charset=utf-8`) without `content-length`, adds `x-powered-by: Next.js` (`poweredByHeader: false`), and redirects `/users/` to `/users` with 308. `skipTrailingSlashRedirect: true` stops the redirect, and both forms then answer; if the old server answered 404 for the slash form (Express `strict routing`), return that 404 in the `route.ts` wrapper for a path that ends in `/`.
- **Odd paths** are answered by Next.js before any handler: `//` in a path redirects with 308, a broken percent sequence answers 500 as plain text, and an encoded letter (`/api/%68ealth`) is decoded and served. Report these; they can't be mapped.
- **Empty strings and missing values.** `?q=` gives `''`, a missing key gives `undefined`. Old code often treated them the same (`if (!q)`); write the schema so it still does.

## Client call sites

`fetch('/api/…')` calls keep working: the URLs didn't change. Once the server is proven, **ask the user** whether to replace them with the generated client. They may not know it exists, so say what it gives: every call typed from the server's own schemas, input checked before the request is sent, no URLs or `fetch` options written by hand. Replace them only on a yes.

A client made by the old library (`initClient` from ts-rest, a tRPC client, Hono's `hc`) goes away with the library, so its call sites move to the generated client: `UserRPC.getUser({ params: { id }, query, body })`. It returns the body and throws `HttpException` for a non-2xx answer (`statusCode` is the HTTP status, `message` the body's `message` field). A client that returned the status instead (`if (res.status === 404)`) becomes a `try/catch`. When a handler answers error bodies with `NextResponse.json`, the client's type is the union of all bodies though only the success one is ever returned; narrow it at the call site (`if ('message' in result) throw …`). React Query: `useQuery({ queryKey: UserRPC.getUser.queryKey([id]), queryFn: () => UserRPC.getUser({ params: { id } }) })`, `useMutation({ mutationFn: UserRPC.createUser })`. Types: `VovkReturnType<typeof UserRPC.getUser>`, `VovkBody<…>`.

With an error body in another shape than Vovk.ts's, the client still throws `HttpException` with the HTTP status, but it finds the message only at `message`; for `{ error: { message } }` set `@operation({ 'x-errorMessageKey': 'error.message' })` on the procedures whose client message matters.

The generated client checks `params`, `query` and `body` against the schemas before it sends (`vovk-ajv`): bad input throws with `statusCode` 0 and no request is made, where an old client sent it and got the server's 400.

Move the call sites after the compare of step 7, then delete the old contract and client files.

## What "done" means

- No endpoint is left in the old style, except the ones "What may stay" allows, each named in the report.
- The record from step 2 passes on the migrated app, or each difference is listed with its reason.
- The old framework's packages and files are gone; `npm run build` and the type check pass.
- `.vovk-schema/` (written by the dev run of step 6) is in the repo to be committed, the client is generated.
