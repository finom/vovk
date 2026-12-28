import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { getSkillsCommand, SKILLS_COMMAND_LINE } from '../../../dist/init/install-skills.mjs';
import { AGENT_RULES_BLOCK, updateAgentsMd, upsertBlock } from '../../../dist/init/update-agents-md.mjs';
import { createProject } from '../../lib/minimal-project.mts';

const projectDir = path.join(process.cwd(), 'tmp_update_agents_md');
const read = (file: string) => fs.readFile(path.join(projectDir, file), 'utf-8');

after(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
});

await describe('updateAgentsMd', async () => {
  await it('Creates AGENTS.md with the block, once', async () => {
    await createProject(projectDir, { 'package.json': {} });

    assert.deepStrictEqual(await updateAgentsMd(projectDir), ['AGENTS.md']);
    assert.strictEqual(await read('AGENTS.md'), `${AGENT_RULES_BLOCK}\n`);
    assert.deepStrictEqual(await updateAgentsMd(projectDir), []);
    assert.strictEqual(await read('AGENTS.md'), `${AGENT_RULES_BLOCK}\n`);
  });

  await it('Adds the block after the content of an existing AGENTS.md', async () => {
    await createProject(projectDir, {
      'AGENTS.md': '<!-- BEGIN:nextjs-agent-rules -->\nNext\n<!-- END:nextjs-agent-rules -->',
    });

    await updateAgentsMd(projectDir);
    assert.strictEqual(
      await read('AGENTS.md'),
      `<!-- BEGIN:nextjs-agent-rules -->\nNext\n<!-- END:nextjs-agent-rules -->\n\n${AGENT_RULES_BLOCK}\n`
    );
  });

  await it('Replaces only an old block', async () => {
    const old = '<!-- BEGIN:vovk-agent-rules -->\nold rules\n<!-- END:vovk-agent-rules -->';
    await createProject(projectDir, { 'AGENTS.md': `# Top\n\n${old}\n\n## Mine\n\nKeep this.\n` });

    assert.deepStrictEqual(await updateAgentsMd(projectDir), ['AGENTS.md']);
    assert.strictEqual(await read('AGENTS.md'), `# Top\n\n${AGENT_RULES_BLOCK}\n\n## Mine\n\nKeep this.\n`);
  });

  await it('Keeps CRLF line endings', () => {
    const updated = upsertBlock('# Rules\r\n');
    assert.ok(updated.startsWith('# Rules\r\n\r\n<!-- BEGIN:vovk-agent-rules -->\r\n'));
    assert.doesNotMatch(updated, /[^\r]\n/);
    assert.strictEqual(upsertBlock(updated), updated);
  });

  await it('Adds the block to a CLAUDE.md that does not import AGENTS.md', async () => {
    await createProject(projectDir, { 'CLAUDE.md': '# Claude rules\n' });

    assert.deepStrictEqual(await updateAgentsMd(projectDir), ['AGENTS.md', 'CLAUDE.md']);
    assert.strictEqual(await read('CLAUDE.md'), `# Claude rules\n\n${AGENT_RULES_BLOCK}\n`);
    assert.deepStrictEqual(await updateAgentsMd(projectDir), []);
  });

  await it('Leaves a CLAUDE.md that imports AGENTS.md alone', async () => {
    await createProject(projectDir, { '.claude/CLAUDE.md': '@AGENTS.md\n' });

    assert.deepStrictEqual(await updateAgentsMd(projectDir), ['AGENTS.md']);
    assert.strictEqual(await read('.claude/CLAUDE.md'), '@AGENTS.md\n');
  });
});

await describe('getSkillsCommand', async () => {
  const args = ['add', 'finom/vovk', '--skill', '*', '--agent', 'universal', '--agent', 'claude-code', '--yes'];

  await it('Uses npx on Node.js', () => {
    assert.deepStrictEqual(getSkillsCommand({ node: '24.15.0' }, '/usr/bin/node'), [
      'npx',
      ['-y', 'skills@1', ...args],
    ]);
  });

  await it('Stays on Bun', () => {
    assert.deepStrictEqual(getSkillsCommand({ node: '24.3.0', bun: '1.4.3' }, '/opt/bun'), [
      '/opt/bun',
      ['x', 'skills@1', ...args],
    ]);
  });

  await it('Stays on Deno', () => {
    assert.deepStrictEqual(getSkillsCommand({ node: '24.2.0', deno: '2.5.0' }, '/opt/deno'), [
      '/opt/deno',
      ['run', '-A', 'npm:skills@1', ...args],
    ]);
  });

  await it('Prints a command with "*" quoted', () => {
    assert.strictEqual(
      SKILLS_COMMAND_LINE,
      'npx -y skills@1 add finom/vovk --skill "*" --agent universal --agent claude-code --yes'
    );
  });
});
