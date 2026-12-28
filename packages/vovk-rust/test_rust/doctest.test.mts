import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

// a generated crate of an OpenAPI document whose descriptions hold code: cargo test never runs it, cargo doc shows it
const cliPath = path.join(import.meta.dirname, '../../vovk-cli/dist/index.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vovk-rust-doctest-'));
const crateDir = path.join(dir, 'dist_rust');
const manifestPath = path.join(crateDir, 'Cargo.toml');

const marker = (name: string) => path.join(dir, `RAN_${name}`);
const write = (name: string) => `std::fs::write(${JSON.stringify(marker(name))}, "x").unwrap();`;

const attacks = {
  plainFence: `Lists things.\n\n\`\`\`\n${write('plainFence')}\n\`\`\``,
  listFence: `Lists things.\n\n- \`\`\`\n  ${write('listFence')}\n  \`\`\``,
  listIndent: `Lists things.\n\n-     ${write('listIndent')}`,
  numFence: `Lists things.\n\n1. ~~~\n   ${write('numFence')}\n   ~~~`,
  preState: `Lists things.\n\n<pre>\n\`\`\`\n</pre>\n\n    ${write('preState')}`,
};
// samples that aren't Rust: as doctests they would fail to compile
const honest = {
  bulletSample: 'Takes a list:\n\n- ```\n  curl -d \'{ "bullet_sample": 1 }\'\n  ```\n\nAfter the bullet sample.',
  numberedSample: 'Takes a list:\n\n1. ~~~\n   { "numbered_sample": 1 }\n   ~~~\n\nAfter the numbered sample.',
};

const cargo = (args: string[], env: NodeJS.ProcessEnv = {}) => {
  const { status, stdout, stderr } = spawnSync('cargo', [...args, '--manifest-path', manifestPath], {
    encoding: 'utf-8',
    env: { ...process.env, CARGO_TARGET_DIR: path.join(import.meta.dirname, 'target'), ...env },
  });
  return { status, output: `${stdout}\n${stderr}` };
};

const markers = () => fs.readdirSync(dir).filter((file) => file.startsWith('RAN_'));

describe('schema text and cargo', () => {
  before(() => {
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Things', version: '1.0.0' },
      servers: [{ url: 'http://localhost:1' }],
      paths: Object.fromEntries(
        Object.entries({ ...attacks, ...honest }).map(([operationId, description]) => {
          const schema = { type: 'object', description, properties: { a: { type: 'string', description } } };
          const content = { 'application/json': { schema } };
          const get = { operationId, summary: 'ok', description, responses: { 200: { description: 'ok', content } } };
          return [`/${operationId}`, { get }];
        })
      ),
    };
    const config = {
      composedClient: { fromTemplates: ['rs'], prettifyClient: false },
      outputConfig: {
        segments: {
          things: { openAPIMixin: { source: { object: spec }, getModuleName: 'ThingsAPI', getMethodName: 'auto' } },
        },
      },
    };
    fs.mkdirSync(path.join(dir, '.vovk-schema'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'doctest_client', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'vovk.config.mjs'), `export default ${JSON.stringify(config)};`);
    const { status, stdout, stderr } = spawnSync(process.execPath, [cliPath, 'generate'], {
      cwd: dir,
      encoding: 'utf-8',
    });
    assert.strictEqual(status, 0, `${stdout}\n${stderr}`);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('cargo test runs no doctest', () => {
    const { status, output } = cargo(['test']);

    assert.deepStrictEqual(markers(), [], output);
    assert.strictEqual(status, 0, output);
    assert.ok(!output.includes('Doc-tests'), output);
  });

  test('without doctest = false, as in a crate that embeds the files, rustdoc finds none', () => {
    const cargoToml = fs.readFileSync(manifestPath, 'utf-8');
    fs.writeFileSync(manifestPath, cargoToml.replace(/^\[lib\]\ndoctest = false\n/m, ''));
    try {
      const { status, output } = cargo(['test']);

      assert.deepStrictEqual(markers(), [], output);
      assert.strictEqual(status, 0, output);
      assert.ok(output.includes('Doc-tests'), output);
      // the unit tests and the doctests
      assert.deepStrictEqual(output.match(/^running \d+ tests?$/gm), ['running 0 tests', 'running 0 tests'], output);
    } finally {
      fs.writeFileSync(manifestPath, cargoToml);
    }
  });

  test('cargo doc shows the text, without warnings', () => {
    const { status, output } = cargo(['doc', '--no-deps'], { RUSTDOCFLAGS: '-D warnings' });
    assert.strictEqual(status, 0, output);

    const docDir = path.join(import.meta.dirname, 'target/doc/doctest_client/things_api');
    const page = (name: string) => fs.readFileSync(path.join(docDir, `fn.${name}.html`), 'utf-8');

    assert.match(page('list_indent'), /Lists things\.[\s\S]*RAN_listIndent/);
    // a sample is a code block, and the text after it isn't part of it
    assert.match(
      page('bullet_sample'),
      /<li>\s*<div class="example-wrap[\s\S]*bullet_sample[\s\S]*<p>After the bullet sample\.<\/p>/
    );
    assert.match(
      page('numbered_sample'),
      /<li>\s*<div class="example-wrap[\s\S]*numbered_sample[\s\S]*<p>After the numbered sample\.<\/p>/
    );
  });
});
