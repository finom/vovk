import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, describe, it } from 'node:test';

// TypeScript 7 exports no `bin/tsc`, so the path goes through its package.json
const tscPath = path.join(path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin/tsc');
const dir = path.join(process.cwd(), 'tmp_typed_response_declarations');

const controller = `import { NextResponse } from 'next/server.js';
import { get, post, prefix, procedure, type VovkBody } from 'vovk';
import { z } from 'zod';

class UserService {
  static update(body: VovkBody<typeof UserController.update>) {
    return NextResponse.json({ updated: body.name }, { headers: { 'x-updated': '1' } });
  }
}

@prefix('users')
export default class UserController {
  @get()
  static list = procedure().handle(async () => {
    return NextResponse.json({ users: [{ id: 1 }] }, { headers: { 'x-total': '1' } });
  });

  @get('sync')
  static sync = procedure().handle(() => NextResponse.json({ ok: true }));

  @get('download')
  static download = procedure().handle(async () => new Response('a,b'));

  // the handler calls a service typed via the controller
  @post()
  static update = procedure({ body: z.object({ name: z.string() }) }).handle(async (req) => {
    return UserService.update(await req.vovk.body());
  });
}
`;

const tsconfig = {
  compilerOptions: {
    target: 'ES2022',
    lib: ['dom', 'esnext'],
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    strict: true,
    skipLibCheck: true,
    experimentalDecorators: true,
    declaration: true,
    emitDeclarationOnly: true,
    outDir: 'out',
  },
  files: ['user-controller.ts'],
};

after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('declarations of a procedure that returns NextResponse', () => {
  it('hold the body type and no import of next', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig));
    fs.writeFileSync(path.join(dir, 'user-controller.ts'), controller);

    const { status, stdout, stderr } = spawnSync(process.execPath, [tscPath, '-p', dir], { encoding: 'utf-8' });
    assert.equal(status, 0, stdout + stderr);

    const declarations = fs.readFileSync(path.join(dir, 'out/user-controller.d.ts'), 'utf-8');
    const classDeclaration = declarations.slice(declarations.indexOf('export default class UserController'));
    const member = (name: string) => {
      const start = classDeclaration.indexOf(`static ${name}:`);
      const next = classDeclaration.indexOf('\n    static ', start + 1);
      return classDeclaration.slice(start, next === -1 ? undefined : next);
    };

    assert.doesNotMatch(classDeclaration, /NextResponse|next\/server/);
    assert.match(
      member('list'),
      /Promise<import\("vovk"\)\.VovkTypedResponse<\{\s*users: \{\s*id: number;\s*\}\[\];\s*\}>>/
    );
    assert.match(member('sync'), /=> import\("vovk"\)\.VovkTypedResponse<\{\s*ok: boolean;\s*\}>/);
    assert.match(member('download'), /Promise<Response>/);
    assert.match(member('update'), /Promise<import\("vovk"\)\.VovkTypedResponse<\{\s*updated: string;\s*\}>>/);
  });
});
