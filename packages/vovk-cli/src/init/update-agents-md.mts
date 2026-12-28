import fs from 'node:fs/promises';
import path from 'node:path';

const START = '<!-- BEGIN:vovk-agent-rules -->';
const END = '<!-- END:vovk-agent-rules -->';

export const AGENT_RULES_BLOCK = `${START}

## This app is built with Vovk.ts

Before you write any server code (a page that loads data, a form, a server action, an endpoint, auth), load the skill \`base\`.

- Everything that needs a guard or validation is a procedure in \`src/modules/<name>/<name>-controller.ts\`.
- Everything else on the server is a service function in \`src/modules/<name>/<name>-service.ts\`.
- A page or a server action calls a procedure with \`.fn()\`. It never reads the database or checks access itself.
- No server logic in \`src/lib\`.

${END}`;

// adds the block, or replaces the one between the markers; the rest of the file stays as it was
export function upsertBlock(content: string, block = AGENT_RULES_BLOCK) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const newBlock = block.replace(/\r?\n/g, eol);
  const start = content.indexOf(START);
  const end = content.indexOf(END, start);
  if (start !== -1 && end !== -1) return content.slice(0, start) + newBlock + content.slice(end + END.length);
  const separator = !content.length ? '' : content.endsWith('\n') ? eol : eol + eol;
  return content + separator + newBlock + eol;
}

async function upsertFile(filePath: string) {
  const content = await fs.readFile(filePath, 'utf-8').catch(() => null);
  const updated = upsertBlock(content ?? '');
  if (updated === content) return 'unchanged';
  await fs.writeFile(filePath, updated, 'utf-8');
  return content === null ? 'created' : 'updated';
}

// AGENTS.md is read by most agents, and by Claude Code when the project has no CLAUDE.md;
// a CLAUDE.md that doesn't import AGENTS.md gets the block too. Returns the files written
export async function updateAgentsMd(root: string) {
  const written: string[] = [];
  if ((await upsertFile(path.join(root, 'AGENTS.md'))) !== 'unchanged') written.push('AGENTS.md');

  for (const claudeMd of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')]) {
    const content = await fs.readFile(path.join(root, claudeMd), 'utf-8').catch(() => null);
    if (content === null) continue;
    if (!/^@(\.\/)?AGENTS\.md\s*$/m.test(content) && (await upsertFile(path.join(root, claudeMd))) !== 'unchanged') {
      written.push(claudeMd);
    }
    break;
  }
  return written;
}
