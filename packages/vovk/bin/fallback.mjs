import { existsSync } from 'node:fs';
import path from 'node:path';

// without a project vovk-cli, the latest one runs through the package runner of the runtime that runs this bin
/**
 * @param {string[]} args
 * @param {Record<string, string | undefined>} [versions]
 * @param {string} [execPath]
 * @returns {[string, string[]]}
 */
export function getFallbackCommand(args, versions = process.versions, execPath = process.execPath) {
  if (versions.deno) return [execPath, ['run', '-A', 'npm:vovk-cli@latest', ...args]];
  if (versions.bun) return [execPath, ['x', 'vovk-cli@latest', ...args]];
  return ['npx', ['vovk-cli@latest', ...args]];
}

// cmd.exe reads a doubled quote inside quotes as a literal one
/** @param {string} arg */
function quoteForCmd(arg) {
  return /^[\w@+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/**
 * The full path of a command, found the way cmd.exe finds it: each PATH folder, each PATHEXT extension.
 * @param {string} command
 * @param {Record<string, string | undefined>} env
 * @param {(file: string) => boolean} exists
 * @returns {string | null}
 */
function findWindowsCommand(command, env, exists) {
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  for (const dir of pathValue.split(';').filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.win32.join(dir, command + extension.toLowerCase());
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * How to spawn the fallback command. On Windows npx is npx.cmd, and Node.js runs a .cmd file only through a shell,
 * so the found file and the quoted arguments go to cmd.exe as one line.
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.Platform} [platform]
 * @param {Record<string, string | undefined>} [env]
 * @param {(file: string) => boolean} [exists]
 * @returns {{ command: string, args: string[], shell: boolean } | null} null when the command is not on PATH
 */
export function getSpawnCommand(command, args, platform = process.platform, env = process.env, exists = existsSync) {
  if (platform !== 'win32' || path.win32.isAbsolute(command)) return { command, args, shell: false };
  const found = findWindowsCommand(command, env, exists);
  if (!found) return null;
  return { command: [found, ...args].map(quoteForCmd).join(' '), args: [], shell: true };
}
