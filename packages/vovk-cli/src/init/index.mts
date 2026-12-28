import fs from 'node:fs/promises';
import path from 'node:path';
import { checkbox, confirm, select } from '@inquirer/prompts';
import NPMCliPackageJson from '@npmcli/package-json';
import chalk from 'chalk';
import { getConfigAbsolutePaths } from '../get-project-info/get-config/get-config-absolute-paths.mjs';
import type { InitOptions } from '../types.mjs';
import { chalkHighlightThing } from '../utils/chalk-highlight-thing.mjs';
import { getFileSystemEntryType } from '../utils/get-file-system-entry-type.mjs';
import { getLogger } from '../utils/get-logger.mjs';
import { checkTSConfigForExperimentalDecorators } from './check-tsconfig-for-experimental-decorators.mjs';
import { createConfig } from './create-config.mjs';
import { getPackageManager, installDependencies } from './install-dependencies.mjs';
import { installSkills, SKILLS_COMMAND_LINE } from './install-skills.mjs';
import { logUpdateDependenciesError } from './log-update-dependencies-error.mjs';
import { updateAgentsMd } from './update-agents-md.mjs';
import { updateDependenciesWithoutInstalling } from './update-dependencies-without-installing.mjs';
import { updateGitignore } from './update-gitignore.mjs';
import { getDevScript, getDevScriptMode, isYarnBerry, updateNPMScripts } from './update-npm-scripts.mjs';
import { updateTypeScriptConfig } from './update-typescript-config.mjs';

const VALIDATION_LIBRARIES = ['zod', 'valibot', 'arktype', 'none'];
const LANGS = ['py', 'rs'];
const UPDATE_SCRIPTS_MODES = ['implicit', 'explicit'];
const CHANNELS = ['latest', 'beta'];

// vovk.config.mjs.bak, then vovk.config.mjs.bak.1 and so on, an earlier backup is never overwritten
async function getBackupPath(filePath: string) {
  for (let index = 0; ; index++) {
    const backupPath = `${filePath}.bak${index ? `.${index}` : ''}`;
    if (!(await getFileSystemEntryType(backupPath))) return backupPath;
  }
}

export class Init {
  root!: string;
  log!: ReturnType<typeof getLogger>;

  async #init(
    {
      configPaths,
      pkgJson,
    }: {
      configPaths: string[];
      pkgJson: NPMCliPackageJson | null;
      cwd: string;
    },
    {
      useNpm,
      useYarn,
      usePnpm,
      useBun,
      skipInstall,
      updateTsConfig,
      updateScripts,
      validationLibrary,
      bundle,
      lang,
      dryRun,
      channel,
      skills,
    }: Omit<InitOptions, 'yes' | 'logLevel'>
  ) {
    const { log, root } = this;

    // vovk's types import openapi3-ts, a peer dependency that not every package manager installs
    const dependencies: string[] = ['vovk', 'openapi3-ts', 'vovk-ajv'];
    const devDependencies: string[] = ['vovk-cli'];

    if (lang?.includes('py')) {
      devDependencies.push('vovk-python');
    }
    if (lang?.includes('rs')) {
      devDependencies.push('vovk-rust');
    }

    if (validationLibrary) {
      dependencies.push(
        ...({
          zod: ['zod'],
          valibot: ['valibot', '@valibot/to-json-schema'],
          arktype: ['arktype'],
        }[validationLibrary] ?? [])
      );
    }

    if (bundle) {
      const TSDOWN_VERSION = '0.23.11';
      devDependencies.push(`tsdown@${TSDOWN_VERSION}`);
    }

    if (updateScripts) {
      // read before the update, which writes vovk dev into the script
      const devScriptMode = pkgJson ? getDevScriptMode(pkgJson, updateScripts) : updateScripts;
      if (devScriptMode !== updateScripts) {
        log.info('The "dev" script runs more than "next dev", so "concurrently" runs it unchanged next to "vovk dev"');
      }
      try {
        if (!dryRun && pkgJson) {
          await updateNPMScripts({
            pkgJson,
            root,
            bundle,
            updateScriptsMode: updateScripts,
            userAgent: process.env.npm_config_user_agent,
          });
        }
        log.info(`${dryRun ? 'Dry run: would update' : 'Updated'} scripts at package.json`);
      } catch (error) {
        log.error(`Failed to update scripts at package.json: ${(error as Error).message}`);
      }
      if (devScriptMode === 'explicit') {
        devDependencies.push('concurrently', 'cross-env');
      }
    }

    if (updateTsConfig) {
      try {
        const compilerOptions: Record<string, true> = {
          experimentalDecorators: true,
        };

        if (!dryRun) await updateTypeScriptConfig(root, compilerOptions);
        log.info(
          `${dryRun ? 'Dry run: would add' : 'Added'} ${Object.keys(compilerOptions)
            .map((k) => `"${k}"`)
            .join(' and ')} to tsconfig.json`
        );
      } catch (error) {
        log.error(`Failed to update tsconfig.json: ${(error as Error).message}`);
      }
    }

    let depsFailed = false;
    if (!dryRun && pkgJson) {
      let depsUpdated = false;
      const packageManager = getPackageManager({
        useNpm,
        useYarn,
        usePnpm,
        useBun,
        pkgJson,
        log,
        root,
        userAgent: process.env.npm_config_user_agent,
      });
      try {
        await updateDependenciesWithoutInstalling({
          log,
          dir: root,
          dependencyNames: dependencies,
          devDependencyNames: devDependencies,
          channel: channel ?? 'latest',
        });

        depsUpdated = true;
      } catch (e) {
        depsFailed = true;
        const error = e as Error;
        logUpdateDependenciesError({
          log,
          error,
          packageManager,
          dependencies,
          devDependencies,
          channel,
        });
      }

      if (depsUpdated) {
        if (skipInstall) {
          log.info(
            `Installation skipped. Please, install them manually with ${chalkHighlightThing(`${packageManager} install`)}`
          );
        } else {
          try {
            await installDependencies({
              log,
              cwd: root,
              packageManager,
            });

            log.info('Dependencies installed successfully');
          } catch (error) {
            log.warn(
              `Failed to install dependencies. ${(error as Error).message}. Please, install them manually with ${chalkHighlightThing(`${packageManager} install`)}`
            );
          }
        }
      }
    }

    if (skills) {
      if (dryRun) {
        log.info(
          `Dry run: would install the agent skills with ${chalkHighlightThing(SKILLS_COMMAND_LINE)} and update AGENTS.md`
        );
      } else {
        log.info('Installing the Vovk.ts agent skills...');
        try {
          await installSkills({ cwd: root });
          log.info(
            `Installed the agent skills to ${chalkHighlightThing('.agents/skills')} and ${chalkHighlightThing('.claude/skills')}`
          );
        } catch (error) {
          log.warn(
            `Failed to install the agent skills. ${(error as Error).message}\nInstall them later with ${chalkHighlightThing(SKILLS_COMMAND_LINE)}`
          );
        }
        try {
          for (const file of await updateAgentsMd(root)) {
            log.info(`Added the Vovk.ts rules to ${chalkHighlightThing(file)}`);
          }
        } catch (error) {
          log.error(`Failed to update AGENTS.md: ${(error as Error).message}`);
        }
      }
    }

    try {
      if (!dryRun) {
        for (const entry of await updateGitignore(root, lang)) {
          log.info(`Added ${chalkHighlightThing(entry)} to .gitignore`);
        }
      }
    } catch (error) {
      log.error(`Failed to update .gitignore: ${(error as Error).message}`);
    }

    try {
      const { configAbsolutePath, configStr } = await createConfig({
        root,
        log,
        options: { validationLibrary, channel, bundle, lang },
      });

      // a config init didn't write this way is kept as a backup, so customizations can be moved over
      for (const configPath of configPaths) {
        const isSameConfig =
          configPath === configAbsolutePath && (await fs.readFile(configPath, 'utf-8').catch(() => null)) === configStr;
        if (isSameConfig) continue;
        const backupPath = await getBackupPath(configPath);
        if (!dryRun) await fs.rename(configPath, backupPath);
        log.warn(
          `${dryRun ? 'Dry run: would move' : 'Moved'} the existing config ${chalkHighlightThing(configPath)} to ${chalkHighlightThing(backupPath)}`
        );
      }

      if (!dryRun) await fs.writeFile(configAbsolutePath, configStr, 'utf-8');

      log.info(
        `Config ${dryRun ? 'would be created (dry run)' : 'created successfully'} at ${chalkHighlightThing(configAbsolutePath)}`
      );
      log.info(`You can now create a root segment with ${chalkHighlightThing('npx vovk new segment')} command`);
    } catch (error) {
      log.error(
        `Failed to create config: ${(error as Error).message}. Please, refer to the documentation at https://vovk.dev/config`
      );
    }

    // thrown last, so the other steps still run and only the install is left to the user
    if (depsFailed) {
      throw new Error('The dependencies were not added to package.json, install them with the command above');
    }
  }

  async main({
    prefix,
    yes,
    logLevel,
    useNpm,
    useYarn,
    usePnpm,
    useBun,
    skipInstall,
    updateTsConfig,
    updateScripts,
    validationLibrary,
    bundle,
    lang,
    dryRun,
    channel,
    skills,
  }: InitOptions) {
    const cwd = process.cwd();
    const root = path.resolve(cwd, prefix ?? '.');
    const log = getLogger(logLevel ?? 'info');

    validationLibrary = validationLibrary?.toLowerCase() as typeof validationLibrary;
    lang = lang?.map((l) => l.toLowerCase());

    if (validationLibrary && !VALIDATION_LIBRARIES.includes(validationLibrary)) {
      throw new Error(
        `Unknown --validation-library value "${validationLibrary}". Supported values: ${VALIDATION_LIBRARIES.join(', ')}`
      );
    }
    for (const l of lang ?? []) {
      if (!LANGS.includes(l)) {
        throw new Error(`Unknown --lang value "${l}". Supported values: ${LANGS.join(', ')}`);
      }
    }
    if (updateScripts && !UPDATE_SCRIPTS_MODES.includes(updateScripts)) {
      throw new Error(
        `Unknown --update-scripts value "${updateScripts}". Supported values: ${UPDATE_SCRIPTS_MODES.join(', ')}`
      );
    }
    if (channel && !CHANNELS.includes(channel)) {
      throw new Error(`Unknown --channel value "${channel}". Supported values: ${CHANNELS.join(', ')}`);
    }

    const pkgJson = await NPMCliPackageJson.load(root).catch(() => null);

    this.root = root;
    this.log = log;

    const configPaths = await getConfigAbsolutePaths({ cwd, relativePath: prefix });

    if (yes) {
      return this.#init({ configPaths, pkgJson, cwd }, {
        prefix: prefix ?? '.',
        useNpm: useNpm ?? false,
        useYarn: useYarn ?? false,
        usePnpm: usePnpm ?? false,
        useBun: useBun ?? false,
        skipInstall: skipInstall ?? false,
        updateTsConfig: updateTsConfig ?? true,
        updateScripts: updateScripts ?? 'implicit',
        validationLibrary: validationLibrary?.toLocaleLowerCase() === 'none' ? null : (validationLibrary ?? 'zod'),
        bundle: bundle ?? false,
        dryRun: dryRun ?? false,
        channel: channel ?? 'latest',
        lang: lang ?? [],
        skills: skills ?? true,
      } satisfies Required<Omit<InitOptions, 'yes' | 'logLevel'>>);
    }

    if (!(await getFileSystemEntryType(path.join(root, 'package.json')))) {
      log.warn(
        `${chalkHighlightThing('package.json')} not found at ${chalkHighlightThing(root)}. Run "npx create-next-app" to create a new Next.js project.`
      );
    } else if (pkgJson && !(await getFileSystemEntryType(path.join(root, 'tsconfig.json')))) {
      log.warn(
        `${chalkHighlightThing('tsconfig.json')} not found at ${chalkHighlightThing(root)}. Run "npx tsc --init" to create a new tsconfig.json file.`
      );
    }

    if (configPaths.length) {
      if (
        !(await confirm({
          message: `Found existing config file${configPaths.length > 1 ? 's' : ''} at ${configPaths.join(', ')}. Do you want to reinitialize the project?`,
        }))
      )
        return;
    }

    validationLibrary =
      validationLibrary?.toLowerCase() === 'none'
        ? null
        : (validationLibrary ??
          (await select({
            message: 'Which validation library would you like to use?',
            default: 'zod',
            choices: [
              {
                name: 'Zod',
                value: 'zod',
                description: 'Use Zod for data validation',
              },
              {
                name: 'ArkType',
                value: 'arktype',
                description: 'Use ArkType for data validation.',
              },
              {
                name: 'Valibot',
                value: 'valibot',
                description: 'Use Valibot for data validation.',
              },
              { name: 'None', value: null, description: 'Install validation library later' },
            ],
          })));

    if (typeof updateTsConfig === 'undefined' && pkgJson) {
      let shouldAsk = false;

      try {
        shouldAsk = !(await checkTSConfigForExperimentalDecorators(root));
      } catch (error) {
        log.error(`Failed to check tsconfig.json for "experimentalDecorators": ${(error as Error).message}`);
      }

      if (shouldAsk) {
        updateTsConfig = await confirm({
          message: 'Add "experimentalDecorators" to tsconfig.json? Webpack builds need it. (recommended)',
        });
      }
    }

    bundle ??= await confirm({
      message: 'Do you want to set up "tsdown" to bundle TypeScript client (experimental)?',
      default: false,
    });

    const generateScript =
      pkgJson && isYarnBerry({ pkgJson, root, userAgent: process.env.npm_config_user_agent }) ? 'build' : 'prebuild';
    updateScripts ??= !pkgJson
      ? undefined
      : await select({
          message: `Do you want to update the "dev" and "${generateScript}"${bundle ? ' and "bundle"' : ''} NPM scripts at package.json (recommended)?`,
          default: 'implicit',
          choices: [
            {
              name: 'Yes, use "concurrently" implicitly',
              value: 'implicit' as const,
              description: `The ${chalk.cyanBright.bold(`"dev"`)} script will use concurrently API to run "next dev" and "vovk dev" commands at the same time. It will automatically find an available port, running ${chalk.cyanBright.bold(`"${getDevScript(pkgJson, 'implicit')}"`)}. The ${chalk.cyanBright.bold(`"${generateScript}"`)} script will run ${chalk.cyanBright.bold(`"vovk generate"`)}`,
            },
            {
              name: 'Yes, use "concurrently" explicitly',
              value: 'explicit' as const,
              description: `The ${chalk.cyanBright.bold(`"dev"`)} script will use pre-defined PORT variable to run "next dev" and "vovk dev" as "concurrently" CLI arguments ${chalk.cyanBright.bold(`"${getDevScript(pkgJson, 'explicit')}"`)}. The ${chalk.cyanBright.bold(`"${generateScript}"`)} script will run ${chalk.cyanBright.bold(`"vovk generate"`)}`,
            },
            {
              name: 'No',
              value: undefined,
              description: 'Add the NPM scripts manually',
            },
          ],
        });

    lang ??= await checkbox({
      message: 'Do you want to generate RPC client for other languages besides TypeScript?',
      choices: [
        { name: 'Python', value: 'py' },
        { name: 'Rust', value: 'rs' },
      ],
    });

    skills ??= await confirm({
      message: 'Install the Vovk.ts skills for AI agents and add the Vovk.ts rules to AGENTS.md (recommended)?',
      default: true,
    });

    await this.#init(
      { configPaths, pkgJson, cwd },
      {
        useNpm: useNpm ?? false,
        useYarn: useYarn ?? false,
        usePnpm: usePnpm ?? false,
        useBun: useBun ?? false,
        skipInstall: skipInstall ?? false,
        updateTsConfig,
        updateScripts,
        validationLibrary,
        bundle,
        lang,
        dryRun,
        channel,
        skills,
      }
    );
  }
}
