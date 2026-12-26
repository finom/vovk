---
name: authorization
description: Vovk.ts authorization — who may call a procedure. Covers the `authGuard(permission)` decorator (one permission, an array where any one is enough, stacked calls where all must pass), the `Permission` enum and its table of checks, 401 vs 403, `currentUser` in `req.vovk.meta<AuthMeta>()`, handing a row loaded by a check to the handler through `meta`, lists filtered by the person, one service method behind several guarded endpoints, a page calling a guarded procedure with `.fn()`, and giving an AI assistant only the tools the person may call. Use whenever the user asks to "protect an endpoint", "only the author can edit", "admin only", "check ownership", "permissions", "access control", "who can see this", "guard a page". Does NOT cover how decorators work (`createDecorator`, stacking order) → hand off to `decorators` skill. Does NOT cover writing procedures, validation, `.fn()` details → hand off to `procedure` skill.
---

# Vovk.ts authorization

Who may call a procedure. One decorator, `authGuard`, takes the permission the procedure needs.

## Rules

- Everything that needs a guard is a procedure. The guard is a decorator on it.
- A permission is a named check (`IS_AUTHOR`, `IS_ADMIN`). There are no roles.
- Nobody signed in: answer 401. Signed in, permission missing: answer 403.
- A service holds no access checks. It takes plain arguments and trusts its caller.
- A service never extends another service.
- One service method can be called by several endpoints with different guards.
- Two behaviours for two kinds of people are two endpoints with different guards, never an `if` on the user inside a service.
- A check that needs a row loads it once and puts it into `req.vovk.meta`. The handler passes it to the service. Nothing reads it twice.
- A page calls the procedure with `.fn()`. The guards run the same. The page does not repeat the check.

## The guard

`identifyUser` stands for your code: it finds the user from the request (a session or a token) and returns the user or `null`.

```ts
// src/decorators/auth-guard.ts
import { createDecorator, HttpException, HttpStatus, type VovkRequest } from 'vovk';
import type { User } from '@/types';
import PageService, { type Page } from '@/modules/page/page-service';

export enum Permission {
  IS_MEMBER = 'IS_MEMBER',
  IS_ADMIN = 'IS_ADMIN',
  IS_AUTHOR = 'IS_AUTHOR',
  IS_VIEWER = 'IS_VIEWER',
}

export interface AuthMeta {
  currentUser: User;
  page?: Page; // set by a check that needs the page
}

type Check = (req: VovkRequest, user: User) => boolean | Promise<boolean>;

// the page of this request: from meta when a guard above already loaded it
const loadPage = async (req: VovkRequest) => {
  const { id } = (req as VovkRequest<unknown, unknown, { id: string }>).vovk.params();
  const page = req.vovk.meta<AuthMeta>().page ?? (await PageService.find(id));
  if (page) req.vovk.meta<Partial<AuthMeta>>({ page });
  return page;
};

// one check per permission, all in this table
const checks: Record<Permission, Check> = {
  [Permission.IS_MEMBER]: () => true,
  [Permission.IS_ADMIN]: (req, user) => user.isAdmin,
  [Permission.IS_AUTHOR]: async (req, user) => (await loadPage(req))?.authorId === user.id,
  [Permission.IS_VIEWER]: async (req, user) => !!(await loadPage(req))?.viewerIds.includes(user.id),
};

const authGuard = createDecorator(async (req, next, permission: Permission | Permission[]) => {
  // a guard above may have identified the person already
  const currentUser = req.vovk.meta<AuthMeta>().currentUser ?? (await identifyUser(req));
  if (!currentUser) throw new HttpException(HttpStatus.UNAUTHORIZED, 'Unauthorized');
  req.vovk.meta<AuthMeta>({ currentUser });

  // an array means any one of the permissions is enough
  for (const p of Array.isArray(permission) ? permission : [permission]) {
    if (await checks[p](req, currentUser)) return next();
  }
  throw new HttpException(HttpStatus.FORBIDDEN, 'Forbidden');
});

export default authGuard;
```

- Add a permission: one value in `Permission`, one function in `checks`.
- `req.vovk.meta` is shared by all decorators of one request. Each call adds its keys and keeps the others.

## Using it

Put `@authGuard(...)` below the HTTP decorator.

- One permission, which the person must have: `@authGuard(Permission.IS_AUTHOR)`.
- An array, where any one is enough: `@authGuard([Permission.IS_AUTHOR, Permission.IS_ADMIN])`.
- Several required at once: stack the decorator, one call per required permission. All stacked calls must pass.

```ts
@put('{id}')
@authGuard(Permission.IS_MEMBER)
@authGuard([Permission.IS_AUTHOR, Permission.IS_ADMIN])
static update = procedure({ params, body }).handle(/* ... */);
```

Here the person must be a member, and also the author or an admin. The second guard does not identify the person again: it takes `currentUser` from `meta`.

## A permission that needs a row

`IS_AUTHOR` means "is the author of THIS page".

- The check reads the row's id from the endpoint's params, always under the name `id` (`@get('{id}')`).
- It loads the row once and puts it into `meta` under the entity's name (`page`).
- A second check on the same request takes the row from `meta`.
- The handler takes the row from `meta` and passes it to the service.

```ts
@del('{id}')
@authGuard(Permission.IS_AUTHOR)
static remove = procedure({ params }).handle((req) => PageService.remove(req.vovk.meta<AuthMeta>().page!));
```

## Tools for an assistant

`deriveTools` can give a person's assistant only the tools that person may call. The guard puts its permissions into `serverMeta`, which stays on the server:

```ts
const authGuard = createDecorator(
  async (req, next, permission: Permission | Permission[]) => { /* as above */ },
  {
    // one list per guard, joined with the guards nearer to the handler
    serverMeta: (permission) => (existing) => ({
      permissions: [...(existing?.permissions ?? []), [permission].flat()],
    }),
  }
);
```

```ts
// a permission about one row is decided at the call, when the row is known
const possible = [Permission.IS_MEMBER, Permission.IS_AUTHOR, Permission.IS_VIEWER];
if (user.isAdmin) possible.push(Permission.IS_ADMIN);

const tools = deriveTools({ modules: { PageController } }).filter(({ serverMeta }) => {
  // every guard has to pass, each with any one of its permissions
  const permissions = (serverMeta?.permissions ?? []) as Permission[][];
  return permissions.every((anyOf) => anyOf.some((p) => possible.includes(p)));
});
```

- With stacked guards, and with one above the class, `permissions` holds the list of each guard.
- The guard still checks each call, and it checks its own argument. The `permissions` list is there to filter the tools.
- During a call, decorators and the handler read the same `permissions` with `req.vovk.meta()`. The `meta` option of `.fn()` and `deriveTools` can't replace it.
- A guard above the class also covers procedures with no HTTP decorator, which only tools and `.fn()` call. A guard in `initSegment({ decorators })` runs for HTTP requests only.
- Permissions never go to the decorator's `schema` or to `x-tool.meta`: both are public. Don't send a whole tool object to a browser, it has `serverMeta` in it.

## Lists

A list has no row for the guard to check. The guard checks only that the person may call it. The service filters the rows by the person in its query.

```ts
@get()
@authGuard(Permission.IS_MEMBER)
static list = procedure().handle((req) => PageService.list(req.vovk.meta<AuthMeta>().currentUser.id));
```

```ts
static list = (userId: string) => db.page.findMany({ where: { authorId: userId } });
```

That filter belongs in the service. "A service holds no access checks" does not mean "a service never gets the user".

## The controller and the service

```ts
// src/modules/page/page-controller.ts
import { del, get, prefix, procedure } from 'vovk';
import { z } from 'zod';
import authGuard, { Permission, type AuthMeta } from '@/decorators/auth-guard';
import PageService from './page-service';

const params = z.object({ id: z.string() });

@prefix('pages')
export default class PageController {
  @get('{id}')
  @authGuard([Permission.IS_AUTHOR, Permission.IS_VIEWER])
  static get = procedure({ params }).handle((req) => req.vovk.meta<AuthMeta>().page!);

  // the author deletes the page for everyone
  @del('{id}')
  @authGuard(Permission.IS_AUTHOR)
  static remove = procedure({ params }).handle((req) => PageService.remove(req.vovk.meta<AuthMeta>().page!));

  // a viewer removes the page from their own list
  @del('{id}/viewers/me')
  @authGuard(Permission.IS_VIEWER)
  static leave = procedure({ params }).handle((req) => {
    const { currentUser, page } = req.vovk.meta<AuthMeta>();
    return PageService.removeViewer(page!, currentUser.id);
  });
}
```

```ts
// src/modules/page/page-service.ts
export type Page = { id: string; title: string; authorId: string; viewerIds: string[] };

export default class PageService {
  static find = (id: string) => db.page.findUnique({ where: { id } });
  static list = (userId: string) => db.page.findMany({ where: { authorId: userId } });
  static remove = (page: Page) => db.page.delete({ where: { id: page.id } });
  static removeViewer = (page: Page, userId: string) =>
    db.page.update({ where: { id: page.id }, data: { viewerIds: page.viewerIds.filter((id) => id !== userId) } });
}
```

- The service has no user check and no `req`. The row arrives loaded.
- An admin who deletes any page gets one more endpoint with `@authGuard(Permission.IS_ADMIN)` that calls the same `PageService.remove`.

## The page

```tsx
// src/app/pages/[id]/page.tsx
import { redirect } from 'next/navigation';
import { HttpException, HttpStatus } from 'vovk';
import PageController from '@/modules/page/page-controller';

export default async function PageView({ params }: { params: Promise<{ id: string }> }) {
  try {
    const page = await PageController.get.fn({ params: { id: (await params).id } });
    return <h1>{page.title}</h1>;
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    if (error.statusCode === HttpStatus.UNAUTHORIZED) redirect('/login');
    return <p>You have no access to this page.</p>;
  }
}
```

## Checklist

- Every guarded action is a procedure with `@authGuard(...)` on it.
- Each permission is one value in `Permission` and one function in `checks`. No roles.
- An array means any one is enough. Stacked calls mean all must pass.
- 401 when nobody is signed in. 403 when the permission is missing.
- A check that needs a row reads `id` from the params and puts the row into `meta`. The handler passes it to the service.
- A list is filtered by the person in the service's query.
- The service has no access check, no `req`, and extends nothing.
- Two behaviours for two kinds of people are two endpoints.
- A page calls `.fn()` and handles 401 and 403. It does not repeat the check.
