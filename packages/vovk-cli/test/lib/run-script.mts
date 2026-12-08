/* global NodeJS */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pty from 'node-pty';

// node-pty 1.1.0 prebuilds ship spawn-helper without the exec bit, fixed upstream in 1.2
const ptyRoot = path.join(path.dirname(createRequire(import.meta.url).resolve('node-pty')), '..');
const spawnHelper = path.join(ptyRoot, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
if (fs.existsSync(spawnHelper)) fs.chmodSync(spawnHelper, 0o755);

// the test commands are POSIX shell lines, so on Windows they run in Git Bash; the full path,
// because a bare bash may be the WSL one in System32
function getShell() {
  if (process.platform !== 'win32') return 'sh';
  return (
    process.env.VOVK_TEST_BASH ?? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  );
}

async function runInputs(combo: string[], child: pty.IPty) {
  for (const input of combo) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    child.write(input);
  }
}

export const DOWN = '\x1B\x5B\x42';
export const UP = '\x1B\x5B\x41';
export const ENTER = '\x0D';
export const SPACE = '\x20';

export function runScript(
  commandWithArgs: string,
  options: {
    env?: NodeJS.ProcessEnv;
    combo?: string[];
    cwd: string;
  } = {
    cwd: process.cwd(),
  }
) {
  console.info('Running script: ', commandWithArgs, ' at ', options.cwd);
  const { env = process.env, combo = [] } = options;

  const envWithPath: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH, // Explicitly set PATH
    ...env, // Include any additional env vars passed in options
  };
  if (process.platform === 'win32') {
    // Windows names it Path; a second PATH key would make two entries in the child's environment
    delete envWithPath.PATH;
    envWithPath.Path = env.PATH ?? env.Path ?? process.env.PATH;
    // CI runs the repo's own scripts in Git Bash; a test project runs its npm scripts in cmd.exe, as for a user
    delete envWithPath.npm_config_script_shell;
    delete envWithPath.CONCURRENTLY_SHELL;
    // Git Bash turns an argument such as "/" into a Windows path; the CLI gets what a user types
    envWithPath.MSYS_NO_PATHCONV = '1';
  }

  // bash reads a backslash as an escape, so an absolute Windows path in the line gets forward slashes,
  // which bash and Node.js both take
  const command =
    process.platform === 'win32'
      ? commandWithArgs.replace(/\b[A-Za-z]:\\[^\s'"]*/g, (p) => p.replace(/\\/g, '/'))
      : commandWithArgs;

  const child = pty.spawn(getShell(), ['-c', command], {
    env: envWithPath as { [key: string]: string },
    cwd: options.cwd,
    cols: 80,
    rows: 30,
  });

  void runInputs(combo, child);
  let killed = false;

  const promise = new Promise((resolve, reject) => {
    let result = '';
    child.onData((data) => {
      process.stdout.write(data); // Output data immediately
      result += data; // Accumulate data if needed
    });

    child.onExit((exitCode) => {
      if (process.platform === 'win32') {
        // node-pty 1.1 on Windows keeps the worker thread that reads the terminal after the shell exits,
        // and it holds the test process open; kill() would dispose it, but only while the shell still runs
        (
          child as unknown as { _agent?: { _conoutSocketWorker?: { dispose(): void } } }
        )._agent?._conoutSocketWorker?.dispose();
      }
      setTimeout(() => {
        // a killed command ends as asked: on Windows it exits with a code, not by a signal
        if (exitCode.exitCode === 0 || killed) {
          resolve(result); // Resolve with the accumulated result
        } else {
          reject(
            new Error(
              `Command "${commandWithArgs}" (cwd=${options.cwd}) exited with code ${exitCode.exitCode}\nOutput:\n${result || 'no output'}`
            )
          );
        }
      }, 100);
    });
  }) as Promise<string> & { kill: () => Promise<void> };

  promise.kill = async () => {
    killed = true;
    // on Windows the processes the shell started (next dev, vovk dev) outlive it and lock the project files,
    // so the whole tree goes, synchronously, before a test that doesn't await kill() removes the folder
    if (process.platform === 'win32') {
      // node-pty on Windows takes no signal; it ends every process attached to the terminal
      child.kill();
      try {
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // already gone
      }
    } else {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  };

  return promise;
}
