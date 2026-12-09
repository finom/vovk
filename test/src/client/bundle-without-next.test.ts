import { doesNotMatch, match, strictEqual } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';

const testRoot = path.join(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const tscPath = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');

describe('Bundle in a project without next', () => {
  it('Declares a procedure that returns NextResponse without next', () => {
    const declarations = readFileSync(path.join(testRoot, 'other-compiled-test-sources/bundle/index.d.mts'), 'utf8');
    const member = declarations.match(/static getHelloWorldProcedureNextResponse: [^;]+;[^;]+;/)?.[0] ?? '';
    match(member, /VovkTypedResponse<\{\s*hello: string;/);
    doesNotMatch(member, /\bNextResponse<|next\/server/);
  });

  it('Infers the body type from the bundle', () => {
    const result = spawnSync(process.execPath, [tscPath, '--project', path.join(testRoot, 'bundle-without-next')], {
      encoding: 'utf8',
    });
    strictEqual(result.status, 0, result.stdout + result.stderr);
  });
});
