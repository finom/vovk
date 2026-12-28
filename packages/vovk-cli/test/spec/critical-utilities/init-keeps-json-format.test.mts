import assert from 'node:assert';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { updateDependenciesWithoutInstalling } from '../../../dist/init/update-dependencies-without-installing.mjs';
import { getLogger } from '../../../dist/utils/get-logger.mjs';

const withDir = async (files: Record<string, string>, run: (dir: string) => Promise<void>) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vovk-init-format-'));
  try {
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

// run from the project's folder, where no prettier is installed: with one, prettier decides the format
const updateTypeScriptConfig = (dir: string) =>
  promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { updateTypeScriptConfig } = await import(${JSON.stringify(
        pathToFileURL(path.resolve(import.meta.dirname, '../../../dist/init/update-typescript-config.mjs')).href
      )}); await updateTypeScriptConfig(process.cwd(), { experimentalDecorators: true });`,
    ],
    { cwd: dir }
  );

const updateDependencies = (dir: string) =>
  updateDependenciesWithoutInstalling({
    log: getLogger('error'),
    dir,
    dependencyNames: [],
    devDependencyNames: [],
    channel: 'latest',
  });

await describe('vovk init keeps the format of the JSON files it edits', async () => {
  await it('Adds a tsconfig.json option with the spaces the file uses', async () => {
    const tsconfig = '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n';
    await withDir({ 'tsconfig.json': tsconfig }, async (dir) => {
      await updateTypeScriptConfig(dir);
      assert.strictEqual(
        await fs.readFile(path.join(dir, 'tsconfig.json'), 'utf8'),
        '{\n  "compilerOptions": {\n    "strict": true,\n    "experimentalDecorators": true\n  }\n}\n'
      );
    });
  });

  await it('Adds a tsconfig.json option with the tabs the file uses', async () => {
    const tsconfig = '{\n\t"compilerOptions": {\n\t\t"strict": true\n\t}\n}\n';
    await withDir({ 'tsconfig.json': tsconfig }, async (dir) => {
      await updateTypeScriptConfig(dir);
      assert.strictEqual(
        await fs.readFile(path.join(dir, 'tsconfig.json'), 'utf8'),
        '{\n\t"compilerOptions": {\n\t\t"strict": true,\n\t\t"experimentalDecorators": true\n\t}\n}\n'
      );
    });
  });

  await it('Keeps the final newline and the spaces of package.json', async () => {
    const packageJson = '{\n  "name": "app",\n  "dependencies": {\n    "next": "16.0.0"\n  }\n}\n';
    await withDir({ 'package.json': packageJson }, async (dir) => {
      await updateDependencies(dir);
      const text = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
      assert.ok(text.endsWith('}\n'));
      assert.ok(text.includes('\n  "name": "app"'));
    });
  });

  await it('Keeps the tabs of package.json, and adds no newline to a file without one', async () => {
    const packageJson = '{\n\t"name": "app",\n\t"dependencies": {\n\t\t"next": "16.0.0"\n\t}\n}';
    await withDir({ 'package.json': packageJson }, async (dir) => {
      await updateDependencies(dir);
      const text = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
      assert.ok(text.includes('\n\t"name": "app"'));
      assert.ok(text.includes('\n\t\t"next": "16.0.0"'));
      assert.ok(text.endsWith('}'));
    });
  });
});
