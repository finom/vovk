import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Agent, setGlobalDispatcher } from 'undici';
import type { VovkSegmentSchema } from 'vovk/internal';
import getCLIAssertions from '../../lib/get-cli-assertions.mts';
import { getFreePort } from '../../lib/minimal-project.mts';

let dev: Promise<string> & {
  kill: () => void;
};

await describe('CLI dev', async () => {
  const cwd = path.resolve(import.meta.dirname, '../../..');
  const dir = 'tmp_test_dir_dev';
  const { runAtProjectDir, assertFile, createVovkApp } = getCLIAssertions({ cwd, dir });
  const getSchema = async () =>
    JSON.parse(await fs.readFile(path.join(cwd, dir, '.vovk-schema/root.json'), 'utf8')) as VovkSegmentSchema;
  // the watcher writes the schema once Next.js has recompiled, which takes longer on a slow runner
  const waitForSchema = async (check: (schema: VovkSegmentSchema) => unknown, timeout = 45_000) => {
    const end = Date.now() + timeout;
    let schema = await getSchema().catch(() => null);
    while (!(schema && check(schema)) && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      schema = await getSchema().catch(() => null);
    }
    return schema as VovkSegmentSchema;
  };

  const agent = new Agent({
    connect: {
      rejectUnauthorized: false,
    },
  });

  setGlobalDispatcher(agent);

  const devCommands = {
    Implicit: '../dist/index.mjs dev --next-dev',
    'Implicit with --https': '../dist/index.mjs dev --next-dev --https -- --experimental-https',
    // concurrently runs each command in cmd.exe on Windows, which can't run a .mjs file by its shebang
    Explicit: 'npx concurrently "npx next dev" "node ../dist/index.mjs dev" --kill-others',
    'Explicit with --https':
      'npx concurrently "npx next dev --experimental-https" "node ../dist/index.mjs dev --https" --kill-others',
  };

  for (const [name, devCommand] of Object.entries(devCommands)) {
    // next dev --experimental-https runs mkcert -install, which on Windows waits for a click in a dialog
    // before it trusts the certificate; a CI runner has no one to click it
    const skip = process.platform === 'win32' && name.includes('--https');
    await it(name, { skip }, async () => {
      // a port of its own, a next dev left from the previous run can't hold it
      const PORT = await getFreePort();
      await createVovkApp({
        vovkInitFlags: '--yes --validation-library=none',
      });
      try {
        await runAtProjectDir('../dist/index.mjs new segment');
        await assertFile('src/app/api/[[...vovk]]/route.ts', [
          `const controllers = {};`,
          `initSegment({
                emitSchema: true,
                controllers, 
            });`,
        ]);
        // Next.js ranks .env.local over .env; under NODE_ENV=test, which this run has, it skips .env.local and reads .env.test
        const envRoute = 'export const GET = () => Response.json(process.env.FROM_FILE ?? null);\n';
        await fs.mkdir(path.join(cwd, dir, 'src/app/env'), { recursive: true });
        await fs.writeFile(path.join(cwd, dir, 'src/app/env/route.ts'), envRoute);
        await fs.writeFile(path.join(cwd, dir, '.env'), 'FROM_FILE=env\n');
        await fs.writeFile(path.join(cwd, dir, '.env.local'), 'FROM_FILE=ranked-higher\n');
        await fs.writeFile(path.join(cwd, dir, '.env.test'), 'FROM_FILE=ranked-higher\n');
        dev = runAtProjectDir(devCommand, { env: { PORT } });
        await new Promise((resolve) => setTimeout(resolve, 10_000));

        await runAtProjectDir('../dist/index.mjs new controller user');

        await assertFile('src/modules/user/user-controller.ts', [
          `export default class UserController {`,
          `@get()`,
          `static getUsers = (`,
        ]);

        await assertFile('src/app/api/[[...vovk]]/route.ts', [
          `import UserController from '../../../modules/user/user-controller';`,
          `const controllers = {
            UserRPC: UserController,
        };`,
          `initSegment({
            emitSchema: true,
            controllers, 
        });`,
        ]);

        const first = await waitForSchema((schema) => schema.controllers.UserRPC?.handlers.getUsers);
        assert.strictEqual(first.controllers.UserRPC.rpcModuleName, 'UserRPC');
        assert.ok(first.controllers.UserRPC.handlers.getUsers);

        const segmentAbsolutePath = path.join(cwd, dir, 'src/app/api/[[...vovk]]/route.ts');
        const controllerAbsolutePath = path.join(cwd, dir, 'src/modules/user/user-controller.ts');

        const segmentCode = await fs.readFile(segmentAbsolutePath, 'utf8');

        await fs.writeFile(segmentAbsolutePath, segmentCode.replace('UserRPC', 'CustomUserRPC'));

        const renamed = await waitForSchema((schema) => schema.controllers.CustomUserRPC);
        assert.strictEqual(renamed.controllers.CustomUserRPC.rpcModuleName, 'CustomUserRPC');

        const controllerCode = await fs.readFile(controllerAbsolutePath, 'utf8');

        await fs.writeFile(controllerAbsolutePath, controllerCode.replace('getUsers', 'getPeople'));

        const changed = await waitForSchema((schema) => schema.controllers.CustomUserRPC?.handlers.getPeople);
        assert.ok(changed.controllers.CustomUserRPC.handlers.getPeople);
        const protocol = name.includes('--https') ? 'https' : 'http';
        const resp = await (await fetch(`${protocol}://localhost:${PORT}/api/users/123`)).json();

        assert.deepStrictEqual(resp, {
          message: 'TODO: get single user',
          id: '123',
        });
        const fromFile = await (await fetch(`${protocol}://localhost:${PORT}/env`)).json();
        assert.strictEqual(fromFile, 'ranked-higher', 'the .env of the project must not win over .env.local');
        dev.kill();
      } catch (error) {
        dev.kill();
        throw error;
      }
    });
  }
});
