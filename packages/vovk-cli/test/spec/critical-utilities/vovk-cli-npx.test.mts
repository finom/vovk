import assert from 'node:assert';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { getFallbackCommand, getSpawnCommand } from '../../../../vovk/bin/fallback.mjs';
import { createProject } from '../../lib/minimal-project.mts';

// the bin of the vovk package, which pnpm dlx vovk and yarn dlx vovk run
const vovkBinPath = path.join(import.meta.dirname, '../../../../vovk/bin/index.mjs');
// outside the repository, where no vovk-cli resolves from a parent folder
const projectDir = path.join(os.tmpdir(), `vovk-cli-npx-${process.pid}`);

after(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

// Windows names it Path, and two keys that differ in case would give the child two entries
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';

// a stand-in npx that prints what it was asked to run, so no registry is needed
async function runVovkBin(args: string[]) {
  const binDir = path.join(projectDir, '.bin');
  await fs.mkdir(binDir, { recursive: true });
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(binDir, 'npx.cmd'), '@echo npx %*\r\n');
  } else {
    await fs.writeFile(path.join(binDir, 'npx'), '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
  }
  const { stdout } = await promisify(execFile)(process.execPath, [vovkBinPath, ...args], {
    cwd: projectDir,
    env: { ...process.env, NODE_PATH: '', [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey]}` },
  });
  return stdout.trim();
}

await describe('vovk-cli-npx, the bin of the vovk package', async () => {
  await it('Runs the vovk-cli of the project', async () => {
    await createProject(projectDir, {
      'package.json': { name: 'app' },
      'node_modules/vovk-cli/package.json': { name: 'vovk-cli', bin: { vovk: './cli.mjs' } },
      'node_modules/vovk-cli/cli.mjs': "console.log('local vovk-cli', process.argv.slice(2).join(' '));\n",
    });

    assert.strictEqual(await runVovkBin(['generate', '--force']), 'local vovk-cli generate --force');
  });

  await it('Runs npx vovk-cli@latest in a project without vovk-cli', async () => {
    await createProject(projectDir, { 'package.json': { name: 'app' } });

    assert.strictEqual(await runVovkBin(['generate', '--force']), 'npx vovk-cli@latest generate --force');
  });

  await it('Says what failed when npx is missing', async () => {
    await createProject(projectDir, { 'package.json': { name: 'app' } });
    const emptyDir = path.join(projectDir, 'empty');
    await fs.mkdir(emptyDir, { recursive: true });

    const error = await promisify(execFile)(process.execPath, [vovkBinPath, 'generate'], {
      cwd: projectDir,
      env: { ...process.env, NODE_PATH: '', [pathKey]: emptyDir },
    }).catch((e: { code: number; stderr: string }) => e);

    assert.strictEqual((error as { code: number }).code, 1);
    assert.match((error as { stderr: string }).stderr, /Could not run npx vovk-cli@latest generate: .*ENOENT/);
  });
});

await describe('The fallback runner of the vovk bin', async () => {
  await it('Uses npx on Node.js', () => {
    assert.deepStrictEqual(getFallbackCommand(['dev'], { node: '24.15.0' }, '/usr/bin/node'), [
      'npx',
      ['vovk-cli@latest', 'dev'],
    ]);
  });

  await it('Stays on Bun', () => {
    assert.deepStrictEqual(getFallbackCommand(['dev'], { node: '24.3.0', bun: '1.4.3' }, '/opt/bun'), [
      '/opt/bun',
      ['x', 'vovk-cli@latest', 'dev'],
    ]);
  });

  await it('Stays on Deno', () => {
    assert.deepStrictEqual(getFallbackCommand(['dev'], { node: '24.3.0', deno: '2.9.7' }, '/opt/deno'), [
      '/opt/deno',
      ['run', '-A', 'npm:vovk-cli@latest', 'dev'],
    ]);
  });
});

await describe('How the vovk bin spawns its fallback runner', async () => {
  await it('Spawns npx as it is outside Windows', () => {
    assert.deepStrictEqual(getSpawnCommand('npx', ['vovk-cli@latest', 'dev'], 'linux', { PATH: '/usr/bin' }), {
      command: 'npx',
      args: ['vovk-cli@latest', 'dev'],
      shell: false,
    });
  });

  await it('Runs npx.cmd through cmd.exe on Windows, arguments quoted', () => {
    const found = 'C:\\Program Files\\nodejs\\npx.cmd';
    const exists = (file: string) => file === found;
    const env = { Path: 'C:\\Windows;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' };

    assert.deepStrictEqual(getSpawnCommand('npx', ['vovk-cli@latest', 'new', 'my "x" & y'], 'win32', env, exists), {
      command: `"${found}" vovk-cli@latest new "my ""x"" & y"`,
      args: [],
      shell: true,
    });
  });

  await it('Finds nothing to run on Windows when npx is not on Path', () => {
    assert.strictEqual(
      getSpawnCommand('npx', ['vovk-cli@latest'], 'win32', { Path: 'C:\\empty' }, () => false),
      null
    );
  });

  await it('Spawns Bun or Deno by their full path on Windows, with no shell', () => {
    assert.deepStrictEqual(getSpawnCommand('C:\\bun\\bun.exe', ['x', 'vovk-cli@latest'], 'win32', {}), {
      command: 'C:\\bun\\bun.exe',
      args: ['x', 'vovk-cli@latest'],
      shell: false,
    });
  });
});
