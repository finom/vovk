import { spawn } from 'node:child_process';

// the skills CLI (vercel-labs/skills) writes the skills to .agents/skills, which Codex, Cursor, Copilot and others read,
// links them to .claude/skills for Claude Code, and records them in skills-lock.json
const SKILLS_ARGS = ['add', 'finom/vovk', '--skill', '*', '--agent', 'universal', '--agent', 'claude-code', '--yes'];

// the package runner of the runtime that runs vovk init, as the vovk bin does for vovk-cli
export function getSkillsCommand(
  versions: Record<string, string | undefined> = process.versions,
  execPath = process.execPath
): [string, string[]] {
  if (versions.deno) return [execPath, ['run', '-A', 'npm:skills@1', ...SKILLS_ARGS]];
  if (versions.bun) return [execPath, ['x', 'skills@1', ...SKILLS_ARGS]];
  return ['npx', ['-y', 'skills@1', ...SKILLS_ARGS]];
}

// one line for a shell; "*" is quoted so no shell expands it, the other arguments are fixed
export const toCommandLine = (command: string, args: string[]) =>
  [command, ...args].map((arg) => (arg === '*' ? '"*"' : arg)).join(' ');

// the command a user runs later
export const SKILLS_COMMAND_LINE = toCommandLine(...getSkillsCommand({}));

export async function installSkills({ cwd, platform = process.platform }: { cwd: string; platform?: NodeJS.Platform }) {
  const [command, args] = getSkillsCommand();
  // npx is a .cmd shim on Windows, which spawn runs only through a shell
  const shell = platform === 'win32' && command === 'npx';

  await new Promise<void>((resolve, reject) => {
    const child = shell
      ? spawn(toCommandLine(command, args), [], { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    // a stalled download doesn't hold init; spawn's own timeout keeps the process alive after a failed spawn
    const timer = setTimeout(() => child.kill(), 120_000).unref();
    let output = '';
    child.stdout.on('data', (data: Buffer) => (output += data.toString()));
    child.stderr.on('data', (data: Buffer) => (output += data.toString()));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const lastLines = output.trim().split('\n').slice(-5).join('\n');
      reject(new Error(`${command} exited with ${signal ?? `code ${code}`}${lastLines ? `:\n${lastLines}` : ''}`));
    });
  });
}
