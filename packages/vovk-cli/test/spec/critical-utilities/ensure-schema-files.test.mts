import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import * as glob from 'glob';
import { ensureSchemaFiles } from '../../../dist/dev/ensure-schema-files.mjs';
import { getProjectInfo, type ProjectInfo } from '../../../dist/get-project-info/index.mjs';

const tmpDir = path.join(process.cwd(), 'tmp');

// Helper function to clear and create a temporary directory
async function setupTmpDir() {
  await cleanupTmpDir();
  await fs.mkdir(path.join(tmpDir, 'app/api'), { recursive: true });
}

async function cleanupTmpDir() {
  await fs.rm(tmpDir, { recursive: true, force: true });
}

let projectInfo: ProjectInfo;

before(async () => {
  await setupTmpDir();
  projectInfo = await getProjectInfo({ cwd: tmpDir });
});

beforeEach(async () => {
  await setupTmpDir();
});

afterEach(async () => {
  await cleanupTmpDir();
});

await describe('ensureSchemaFiles', async () => {
  await it('ensureSchemaFiles creates and removes files correctly with nested segments', async () => {
    const initialSegments = ['segment1', 'segment2', 'folder1/segment3', 'folder2/segment4'];

    // Run the function with the initial segments
    await ensureSchemaFiles(projectInfo, tmpDir, initialSegments);

    // Check if files are created
    let files = glob.sync('**/*.json', { cwd: tmpDir, posix: true });
    assert.deepStrictEqual(
      files.sort(),
      ['_meta.json', 'segment1.json', 'segment2.json', 'folder1/segment3.json', 'folder2/segment4.json'].sort()
    );

    // Update the segments list (segment2 and segment3 remain, segment1 and segment4 are removed, segment5 is added)
    const updatedSegments = ['segment2', 'folder1/segment3', 'segment5'];

    // Run the function with the updated segments
    await ensureSchemaFiles(projectInfo, tmpDir, updatedSegments);

    // Check if files are updated correctly
    files = glob.sync('**/*.json', { cwd: tmpDir, posix: true });
    assert.deepStrictEqual(
      files.sort(),
      ['_meta.json', 'folder1/segment3.json', 'segment2.json', 'segment5.json'].sort()
    );

    // Check if old files are removed
    const removedFiles = ['segment1.json', 'folder2/segment4.json'];
    for (const file of removedFiles) {
      try {
        await fs.stat(path.join(tmpDir, file));
        assert.fail(`${file} should have been deleted`);
      } catch (error) {
        assert.strictEqual((error as NodeJS.ErrnoException).code, 'ENOENT');
      }
    }
  });

  await it('Deletes a stale schema whose name starts with "root"', async () => {
    const SEGMENT_ID = 'https://vovk.dev/api/schema/v3/segment.json';
    for (const segmentName of ['rootfoo', 'foo/rootbar']) {
      await fs.mkdir(path.dirname(path.join(tmpDir, segmentName)), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, `${segmentName}.json`),
        JSON.stringify({ $schema: SEGMENT_ID, segmentName })
      );
    }

    await ensureSchemaFiles(projectInfo, tmpDir, ['', 'foo', 'foo/bar']);

    const files = glob.sync('**/*.json', { cwd: tmpDir, posix: true });
    assert.deepStrictEqual(files.sort(), ['_meta.json', 'foo.json', 'foo/bar.json', 'root.json'].sort());
  });

  await it('Leaves json files it did not write and pre-existing empty dirs alone', async () => {
    const SEGMENT_ID = 'https://vovk.dev/api/schema/v3/segment.json';

    await fs.mkdir(path.join(tmpDir, 'src/data'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'src/empty'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'folder'), { recursive: true });
    // user files, schemaOutDir may point at a dir that holds them
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"my-app"}');
    await fs.writeFile(path.join(tmpDir, 'src/data/config.json'), '{"apiUrl":"https://example.com"}');
    // stale vovk segment schemas
    await fs.writeFile(path.join(tmpDir, 'stale.json'), JSON.stringify({ $schema: SEGMENT_ID, segmentName: 'stale' }));
    await fs.writeFile(
      path.join(tmpDir, 'folder/old.json'),
      JSON.stringify({ $schema: SEGMENT_ID, segmentName: 'folder/old' })
    );

    await ensureSchemaFiles(projectInfo, tmpDir, ['']);

    const files = glob.sync('**/*.json', { cwd: tmpDir, posix: true });
    assert.deepStrictEqual(files.sort(), ['_meta.json', 'package.json', 'root.json', 'src/data/config.json'].sort());
    // pre-existing dirs stay, the emptied stale schema dir goes
    assert.ok(
      await fs.stat(path.join(tmpDir, 'src/empty')).then(
        () => true,
        () => false
      )
    );
    assert.ok(
      !(await fs.stat(path.join(tmpDir, 'folder')).then(
        () => true,
        () => false
      ))
    );
  });
});
