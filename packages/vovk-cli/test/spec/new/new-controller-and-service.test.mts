import path from 'node:path';
import { describe, it } from 'node:test';
import getCLIAssertions from '../../lib/get-cli-assertions.mts';

await describe('CLI new controller and service', async () => {
  const { runAtProjectDir, assertFile, assertNotExists, createVovkApp } = getCLIAssertions({
    cwd: path.resolve(import.meta.dirname, '../../..'),
    dir: 'tmp_test_dir_new_controller_and_service',
  });

  await it('New service only', async () => {
    await createVovkApp({
      vovkInitFlags: '--yes --validation-library=none',
    });

    await runAtProjectDir('../dist/index.mjs new segment');
    await runAtProjectDir('../dist/index.mjs new service user');

    await assertFile('src/modules/user/user-service.ts', [
      `export class UserService {`,
      `static getUsers = `,
      `static updateUser = `,
    ]);

    await assertFile('src/app/api/[[...vovk]]/route.ts', [
      `const controllers = {};`,
      `initSegment({
        emitSchema: true,
        controllers,
      });`,
    ]);

    await assertNotExists('src/modules/user/user-controller.ts');
  });

  await it('New controller and service without validation library', async () => {
    await createVovkApp({
      vovkInitFlags: '--yes --validation-library=none',
    });
    await runAtProjectDir('../dist/index.mjs new segment');
    await runAtProjectDir('../dist/index.mjs new controller service user');

    await assertFile('src/modules/user/user-controller.ts', [
      `import { UserService } from './user-service';`,
      `export class UserController {`,
      `@get()
      static getUsers = (`,
      `static createUser = `,
      `static updateUser = `,
    ]);
    await assertFile('src/modules/user/user-service.ts', [
      `export class UserService {`,
      `static getUsers = `,
      `static updateUser = `,
    ]);
    await assertFile('src/app/api/[[...vovk]]/route.ts', [
      `import { UserController } from '../../../modules/user/user-controller';`,
      `const controllers = {
        UserRPC: UserController,
      };`,
      `initSegment({
        emitSchema: true,
        controllers, 
      });`,
    ]);
  });

  for (const validationLibrary of ['zod', 'valibot', 'arktype']) {
    await it(`New ${validationLibrary} controller reads the body with req.vovk, so .fn() and deriveTools can call it`, async () => {
      await createVovkApp({
        vovkInitFlags: `--yes --validation-library=${validationLibrary}`,
      });
      await runAtProjectDir('../dist/index.mjs new segment');
      await runAtProjectDir('../dist/index.mjs new controller service user');

      // a local call gives the handler no Request, only req.vovk (read as req.vovk or destructured as { vovk })
      await assertFile('src/modules/user/user-controller.ts', [
        'vovk.body()',
        `import { UserService } from './user-service';`,
      ]);
      await assertFile('src/modules/user/user-controller.ts', ['req.json()'], true);
    });
  }

  await it('New --empty controller and service', async () => {
    await createVovkApp({
      vovkInitFlags: '--yes --validation-library=none',
    });
    await runAtProjectDir('../dist/index.mjs new segment');
    await runAtProjectDir('../dist/index.mjs new controller service user --empty');

    await assertFile('src/modules/user/user-controller.ts', [`export class UserController {}`]);
    await assertFile('src/modules/user/user-service.ts', [`export class UserService {}`]);
    await assertFile('src/app/api/[[...vovk]]/route.ts', [
      `import { UserController } from '../../../modules/user/user-controller';`,
      `const controllers = {
        UserRPC: UserController,
      };`,
      `initSegment({
        emitSchema: true,
        controllers, 
      });`,
    ]);
  });
});
