import { deepStrictEqual, doesNotMatch, rejects } from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import NPMCliPackageJson from '@npmcli/package-json';
import omit from 'lodash/omit.js';
import type { PackageJson } from 'type-fest';
import getCLIAssertions from '../../lib/get-cli-assertions.mts';
import { fakeNpx } from '../../lib/minimal-project.mts';
import { DOWN, ENTER, runScript, SPACE } from '../../lib/run-script.mts';

// yarn, bun and pnpm installs take minutes over the network, so pull requests run the npm cases only
const skipOtherPackageManagers = process.env.VOVK_TEST_ALL_PACKAGE_MANAGERS !== '1';

const combos = {
  // answers in prompt order: validationLibrary, updateTsConfig, bundle, updateScripts, langs, skills
  NO_VALIDATION: [
    // Validation library: None
    'N',
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  NO_TS_CONFIG_UPDATE: [
    // Validation library: Zod
    ENTER,
    // Update tsconfig.json: No
    'N',
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  ONE_FLAG_PASSED: [ENTER, ENTER, ENTER, ENTER, ENTER],
  YES: [ENTER, ENTER, ENTER, ENTER, ENTER, ENTER],
  RUST: [
    // Validation library: Zod
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: Rust
    DOWN,
    SPACE,
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  PYTHON_AND_RUST: [
    // Validation library: Zod
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: Python, Rust
    SPACE,
    DOWN,
    SPACE,
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  YES_BUNDLE: [
    // Validation library: Zod
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: Yes
    'Y',
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  VALIBOT: [
    // Validation library: Valibot
    DOWN,
    DOWN,
    SPACE,
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  ARKTYPE: [
    // Validation library: Arktype
    DOWN,
    SPACE,
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: Yes (default)
    ENTER,
  ],
  NO_SKILLS: [
    // Validation library: Zod
    ENTER,
    // Update tsconfig.json: Yes
    ENTER,
    // Bundle setup: No (default)
    ENTER,
    // Update scripts: Yes
    ENTER,
    // Languages: None
    ENTER,
    // Skills: No
    'N',
    ENTER,
  ],
};

await describe('CLI init', async () => {
  const dir = 'tmp_test_dir_init';
  const cwd = path.resolve(import.meta.dirname, '../../..');

  const {
    projectDir,
    runAtProjectDir,
    assertConfig,
    assertScripts,
    assertDirExists,
    assertDeps,
    assertFile,
    assertFileExists,
    assertNotExists,
    assertTsConfig,
    createNextApp,
  } = getCLIAssertions({ cwd, dir });

  // the skills installer is a stand-in, so no test downloads the skills
  const npx = await fakeNpx(path.join(cwd, 'tmp_fake_npx_init'));
  const SKILLS_CALL = '-y skills@1 add finom/vovk --skill * --agent universal --agent claude-code --yes';

  async function vovkInit(flags?: string, options?: Omit<Parameters<typeof runScript>[1], 'cwd'>) {
    const script = `./dist/index.mjs init --prefix ${dir} --log-level=debug ${flags}`;
    await npx.reset();
    return runScript(script, {
      ...options,
      env: { PATH: npx.PATH },
      cwd,
    });
  }

  async function setDevScript(dev: string) {
    const packageJSON = JSON.parse(await fs.readFile(path.join(cwd, dir, 'package.json'), 'utf-8')) as PackageJson;
    packageJSON.scripts = { ...packageJSON.scripts, dev };
    await fs.writeFile(path.join(cwd, dir, 'package.json'), JSON.stringify(packageJSON, null, 2));
  }

  await it('Works with --yes and does not change other scripts', async () => {
    await createNextApp();

    const packageJSON = JSON.parse(await fs.readFile(path.join(cwd, dir, 'package.json'), 'utf-8')) as PackageJson;
    if (!packageJSON.scripts) {
      packageJSON.scripts = {};
    }
    packageJSON.scripts.test = 'jest';
    await fs.writeFile(path.join(cwd, dir, 'package.json'), JSON.stringify(packageJSON, null, 2));

    await vovkInit('--yes --skip-install');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'openapi3-ts', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      test: 'jest',
      build: 'next build',
      prebuild: 'vovk generate',
      bundle: undefined,
    });

    await assertTsConfig();

    // check if packages are NOT installed because of --skip-install
    await assertNotExists('./node_modules/vovk');
    await assertNotExists('./node_modules/vovk-cli');
    await assertFileExists('./package-lock.json');
    // check if yarn.lock does not exist
    await assertNotExists('./yarn.lock');
  });

  await it('Works with --yes and --dry-run', async () => {
    await createNextApp();
    await vovkInit('--yes --dry-run');
    await assertConfig([], null);

    await assertDeps({
      dependencies: ['vovk', 'openapi3-ts', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
      opposite: true,
    });

    await assertScripts({
      dev: 'next dev',
    });

    await assertTsConfig(true);

    // check if packages are OK
    await assertNotExists('./node_modules/vovk');
    await assertNotExists('./node_modules/vovk-cli');
    await assertFileExists('./package-lock.json');
    await assertFile('.gitignore', ['/src/client'], true);
  });

  await it('Adds the composed client outDir to .gitignore once', async () => {
    await createNextApp();
    await vovkInit('--yes --skip-install');
    await assertFile('.gitignore', ['/src/client']);

    // reinit must not duplicate the entry
    await vovkInit('--yes --skip-install');
    const gitignore = await fs.readFile(path.join(cwd, dir, '.gitignore'), 'utf-8');
    deepStrictEqual(gitignore.split('\n').filter((line) => line.trim() === '/src/client').length, 1);
  });

  await it('Works with --yes and --update-scripts=implicit --skip-install', async () => {
    await createNextApp();
    await vovkInit('--yes --update-scripts=implicit --skip-install');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
    });

    await assertTsConfig();
  });

  await it('Works with --yes and --update-scripts=explicit', async () => {
    await createNextApp();
    await vovkInit('--yes --update-scripts=explicit');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli', 'concurrently', 'cross-env'],
    });

    await assertScripts({
      dev: 'cross-env PORT=3000 concurrently "next dev" "vovk dev" --kill-others',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Preserves next dev flags with --update-scripts=implicit', async () => {
    await createNextApp();
    await setDevScript('next dev --turbopack -p 4000');
    await vovkInit('--yes --update-scripts=implicit --skip-install');

    await assertScripts({
      dev: 'vovk dev --next-dev -- --turbopack -p 4000',
    });
  });

  await it('Preserves next dev flags with --update-scripts=explicit', async () => {
    await createNextApp();
    await setDevScript('next dev --turbopack -p 4000');
    await vovkInit('--yes --update-scripts=explicit');

    await assertScripts({
      dev: 'cross-env PORT=4000 concurrently "next dev --turbopack -p 4000" "vovk dev" --kill-others',
    });
  });

  await it('Works with --yes and NO --skip-install', async () => {
    await createNextApp();
    await vovkInit('--yes');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'openapi3-ts', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
    });

    await assertTsConfig();

    await assertDirExists('./node_modules/vovk');
    await assertDirExists('./node_modules/vovk-cli');
    // vovk's types import it, and a package manager may skip a peer dependency
    await assertDirExists('./node_modules/openapi3-ts');
  });

  await it('Works with --yes and --validation-library=none', async () => {
    await createNextApp();
    await vovkInit('--yes --validation-library=none --skip-install');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig(null));

    await assertDeps({
      dependencies: ['vovk', 'openapi3-ts'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
    });

    await assertTsConfig();
  });

  await it('Works with --yes and --validation-library=zod', async () => {
    await createNextApp();
    await vovkInit('--yes --validation-library=zod --skip-install');
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
    });

    await assertTsConfig();
  });

  await it('Utilizes .config folder', async () => {
    await createNextApp();
    await runAtProjectDir('mkdir .config');
    await vovkInit('--yes --skip-install');
    await assertConfig(['.config/vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
    });

    await assertTsConfig();
  });

  await it('Works with prompting', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.YES });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Installs the agent skills with prompting', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.YES });
    deepStrictEqual(await npx.calls(), [SKILLS_CALL]);
    await assertFile('AGENTS.md', /<!-- BEGIN:vovk-agent-rules -->/);
  });

  await it('Skips the agent skills when the answer is no', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.NO_SKILLS });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));
    deepStrictEqual(await npx.calls(), []);
    // create-next-app may write its own AGENTS.md
    doesNotMatch(await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf-8').catch(() => ''), /vovk-agent-rules/);
  });

  await it('Works with prompting and no TSConfig update', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.NO_TS_CONFIG_UPDATE });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig(true);
  });

  await it('Works with prompting and --update-ts-config', async () => {
    await createNextApp();
    await vovkInit('--update-ts-config --skip-install', { combo: combos.ONE_FLAG_PASSED });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Works with --yes and --no-update-ts-config', async () => {
    await createNextApp();
    await vovkInit('--yes --no-update-ts-config --skip-install');
    await assertTsConfig(true);
  });

  await it('Works with prompting and --validation-library=none', async () => {
    await createNextApp();
    await vovkInit('--validation-library=none --skip-install', { combo: combos.ONE_FLAG_PASSED });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig(null));

    await assertDeps({
      dependencies: ['vovk'],
      devDependencies: ['vovk-cli'],
    });

    await assertDeps({
      dependencies: ['zod'],
      opposite: true,
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Works with prompting and no validation', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.NO_VALIDATION });
    await assertConfig(['vovk.config.mjs'], omit(assertConfig.makeConfig(null)));

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv'],
      devDependencies: ['vovk-cli'],
    });

    await assertDeps({
      dependencies: ['zod'],
      opposite: true,
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Works with prompting and down arrow selection for Zod', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.YES });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

    await assertDeps({
      dependencies: ['vovk', 'zod'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Works with prompting and down arrow selection for Arktype', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.ARKTYPE });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('arktype'));

    await assertDeps({
      dependencies: ['vovk', 'arktype'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Works with prompting and down arrow selection for Valibot', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.VALIBOT });
    await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('valibot'));

    await assertDeps({
      dependencies: ['vovk', 'valibot', '@valibot/to-json-schema'],
      devDependencies: ['vovk-cli'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
    });

    await assertTsConfig();
  });

  await it('Uses Rust template', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.RUST });
    await assertConfig(
      ['vovk.config.mjs'],
      assertConfig.makeConfig('zod', {
        composedClient: {
          fromTemplates: ['ts', 'rs'],
        },
      })
    );

    const { config } = await assertConfig.getStrictConfig();

    deepStrictEqual(JSON.parse(JSON.stringify(config.composedClient)), {
      enabled: true,
      fromTemplates: ['ts', 'rs'],
      outDir: 'src/client',
      prettifyClient: true,
    });

    await assertDeps({
      dependencies: ['vovk'],
      devDependencies: ['vovk-cli', 'vovk-rust'],
    });

    await assertDeps({
      dependencies: ['vovk-python', 'vovk-rust'],
      devDependencies: ['vovk-python'],
      opposite: true,
    });

    await assertTsConfig();
  });

  await it('Uses Python and Rust template', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.PYTHON_AND_RUST });
    await assertConfig(
      ['vovk.config.mjs'],
      assertConfig.makeConfig('zod', {
        composedClient: {
          fromTemplates: ['ts', 'py', 'rs'],
        },
      })
    );

    const { config } = await assertConfig.getStrictConfig();

    deepStrictEqual(JSON.parse(JSON.stringify(config.composedClient)), {
      enabled: true,
      fromTemplates: ['ts', 'py', 'rs'],
      outDir: 'src/client',
      prettifyClient: true,
    });

    await assertDeps({
      dependencies: ['vovk'],
      devDependencies: ['vovk-cli', 'vovk-python', 'vovk-rust'],
    });

    await assertDeps({
      dependencies: ['vovk-python', 'vovk-rust'],
      opposite: true,
    });

    await assertTsConfig();
  });

  await it('Works with --yes --lang', async () => {
    await createNextApp();
    // the values are read in any letter case
    await vovkInit('--yes --skip-install --lang PY rs');
    await assertConfig(
      ['vovk.config.mjs'],
      assertConfig.makeConfig('zod', { composedClient: { fromTemplates: ['ts', 'py', 'rs'] } })
    );

    const { config } = await assertConfig.getStrictConfig();
    deepStrictEqual(config.composedClient.fromTemplates, ['ts', 'py', 'rs']);

    await assertDeps({
      dependencies: ['vovk'],
      devDependencies: ['vovk-cli', 'vovk-python', 'vovk-rust'],
    });

    await assertDeps({
      dependencies: ['vovk-python', 'vovk-rust'],
      opposite: true,
    });

    // the Python and Rust packages vovk generate writes are ignored, once
    await assertFile('.gitignore', ['/src/client', '/dist_python', '/dist_rust']);
    await vovkInit('--yes --skip-install --lang py rs');
    const gitignore = await fs.readFile(path.join(cwd, dir, '.gitignore'), 'utf-8');
    for (const entry of ['/src/client', '/dist_python', '/dist_rust']) {
      deepStrictEqual(gitignore.split('\n').filter((line) => line.trim() === entry).length, 1, entry);
    }
  });

  await it('Refuses an unknown --lang value', async () => {
    await createNextApp();
    await rejects(vovkInit('--yes --skip-install --lang go'), /Unknown --lang value "go"\. Supported values: py, rs/);
    await assertNotExists('vovk.config.mjs');
  });

  await it('Works with --yes --bundle', async () => {
    await createNextApp();
    await vovkInit('--yes --bundle --skip-install');
    await assertConfig(
      ['vovk.config.mjs'],
      assertConfig.makeConfig('zod', { bundle: assertConfig.defaultBundleConfig })
    );

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli', 'tsdown'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
      bundle: 'vovk bundle',
    });

    await assertTsConfig();
  });

  await it('Works with prompting and bundle setup', async () => {
    await createNextApp();
    await vovkInit('--skip-install', { combo: combos.YES_BUNDLE });
    await assertConfig(
      ['vovk.config.mjs'],
      assertConfig.makeConfig('zod', { bundle: assertConfig.defaultBundleConfig })
    );

    await assertDeps({
      dependencies: ['vovk', 'vovk-ajv', 'zod'],
      devDependencies: ['vovk-cli', 'tsdown'],
    });

    await assertScripts({
      dev: 'vovk dev --next-dev',
      build: 'next build',
      prebuild: 'vovk generate',
      bundle: 'vovk bundle',
    });

    await assertTsConfig();
  });

  await describe('Yarn-specific tests (NO --skip-install)', { skip: skipOtherPackageManagers }, async () => {
    await it('Works with prompting and --use-yarn', async () => {
      await createNextApp('--use-yarn');
      // Add packageManager: yarn to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'yarn@1.22.22',
      });
      await pkgJson.save();
      await vovkInit('--use-yarn', { combo: combos.YES });
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      await assertNotExists('./package-lock.json');
      await assertFileExists('./yarn.lock');
    });

    await it('Works with --yes and --use-yarn', async () => {
      await createNextApp('--use-yarn');
      // Add packageManager: yarn to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'yarn@1.22.22',
      });
      await pkgJson.save();
      await vovkInit('--yes --use-yarn');
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      // check if packages are installed
      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      await assertNotExists('./package-lock.json');

      await assertFileExists('./yarn.lock');
    });
  });

  await describe('Bun-specific tests (NO --skip-install)', { skip: skipOtherPackageManagers }, async () => {
    await it('Works with prompting and --use-bun', async () => {
      await createNextApp('--use-bun');
      // Add packageManager: bun to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'bun@1.2.13',
      });
      await pkgJson.save();
      await vovkInit('--use-bun', { combo: combos.YES });
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      await assertNotExists('./package-lock.json');
      await assertFileExists('./bun.lock');
    });

    await it('Works with --yes and --use-bun', async () => {
      await createNextApp('--use-bun');
      // Add packageManager: bun to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'bun@1.2.13',
      });
      await pkgJson.save();
      await vovkInit('--yes --use-bun');
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      // check if packages are installed
      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      await assertNotExists('./package-lock.json');
      await assertFileExists('./bun.lock');
    });
  });

  await describe('pnpm-specific tests (NO --skip-install)', { skip: skipOtherPackageManagers }, async () => {
    await it('Works with prompting and --use-pnpm', async () => {
      await createNextApp('--use-pnpm');
      // Add packageManager: pnpm to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'pnpm@8.6.0',
      });
      await pkgJson.save();
      // The last ENTER is made to confim pnpm prompt "✔ The modules directory at "/Users/finom/Work/vovk/packages/vovk-cli/tmp_test_dir/node_modules" will be removed and reinstalled from scratch. Proceed? (Y/n)"
      await vovkInit('--use-pnpm --log-level debug', { combo: [...combos.YES, ENTER] });
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      await assertNotExists('./package-lock.json');
      await assertFileExists('./pnpm-lock.yaml');
    });

    await it('Works with --yes and --use-pnpm', async () => {
      await createNextApp('--use-pnpm');
      // Add packageManager: pnpm to package.json
      const pkgJson = await NPMCliPackageJson.load(projectDir);
      pkgJson.update({
        packageManager: 'pnpm@8.6.0',
      });
      await pkgJson.save();
      await vovkInit('--yes --use-pnpm', { combo: [ENTER, ENTER] });
      await assertConfig(['vovk.config.mjs'], assertConfig.makeConfig('zod'));

      await assertDeps({
        dependencies: ['vovk', 'vovk-ajv', 'zod'],
        devDependencies: ['vovk-cli'],
      });

      await assertScripts({
        dev: 'vovk dev --next-dev',
        build: 'next build',
        prebuild: 'vovk generate',
      });

      await assertTsConfig();

      // check if packages are installed
      await assertDirExists('./node_modules/vovk');
      await assertDirExists('./node_modules/vovk-cli');

      // check if packages are not installed
      await assertNotExists('./package-lock.json');
      await assertFileExists('./pnpm-lock.yaml');
    });
  });
});
