import fs from 'node:fs/promises';
import path from 'node:path';
import * as jsonc from 'jsonc-parser';
import { getJSONFileFormat } from '../utils/json-file-format.mjs';
import { prettify } from '../utils/prettify.mjs';

export async function updateTypeScriptConfig(root: string, compilerOptions: { experimentalDecorators?: true }) {
  const tsconfigPath = path.join(root, 'tsconfig.json');
  const tsconfigContent = await fs.readFile(tsconfigPath, 'utf8');

  // new lines get the indentation the file already has
  const { indent } = getJSONFileFormat(tsconfigContent);
  const formattingOptions = {
    insertSpaces: !indent.includes('\t'),
    tabSize: indent.includes('\t') ? 1 : indent.length,
  };
  let updatedContent = tsconfigContent;

  for (const [key, value] of Object.entries(compilerOptions)) {
    const edits = jsonc.modify(updatedContent, ['compilerOptions', key], value, {
      formattingOptions,
    });
    updatedContent = jsonc.applyEdits(updatedContent, edits);
  }

  updatedContent = await prettify(updatedContent, tsconfigPath);

  await fs.writeFile(tsconfigPath, updatedContent, 'utf8');
}
