import path from 'node:path';
import type { VovkConfig } from 'vovk';
import type { VovkBundleConfig, VovkStrictConfig } from 'vovk/internal';
import type { InitOptions } from '../types.mjs';
import { FileSystemEntryType, getFileSystemEntryType } from '../utils/get-file-system-entry-type.mjs';
import type { getLogger } from '../utils/get-logger.mjs';
import { prettify } from '../utils/prettify.mjs';
import { updateConfigProperty } from '../utils/update-config-property.mjs';

export const BUNDLE_BUILD_TSDOWN = async ({ entry, outDir }: Parameters<VovkStrictConfig['bundle']['build']>[0]) => {
  const { build } = await import('tsdown');
  // the code and the types build in two passes: one pass writes an extra chunk.js
  for (const dts of [false, { emitDtsOnly: true }]) {
    await build({
      entry,
      dts,
      format: 'esm',
      hash: false,
      fixedExtension: true,
      clean: !dts,
      outDir,
      platform: 'neutral',
      outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
      outputOptions: {
        codeSplitting: false,
      },
      inputOptions: {
        resolve: {
          mainFields: ['module', 'main'],
        },
      },
      deps: { alwaysBundle: ['!next/**'] },
    });
  }
};

// returns the config file to write, the caller writes it
export async function createConfig({
  root,
  options: { validationLibrary, bundle, lang },
}: {
  root: string;
  log: ReturnType<typeof getLogger>;
  options: Pick<InitOptions, 'validationLibrary' | 'bundle' | 'lang' | 'channel'>;
}) {
  const config: VovkConfig = {};
  const dotConfigPath = path.join(root, '.config');
  const dir = (await getFileSystemEntryType(dotConfigPath)) === FileSystemEntryType.DIRECTORY ? dotConfigPath : root;
  const configAbsolutePath = path.join(dir, 'vovk.config.mjs');

  const typeTemplates = {
    controller: 'vovk-cli/module-templates/type/controller.ts.ejs',
    service: 'vovk-cli/module-templates/type/service.ts.ejs',
  };

  const moduleTemplates: VovkConfig['moduleTemplates'] = {
    ...typeTemplates,
    ...{
      type: typeTemplates,
      zod: {
        controller: 'vovk-cli/module-templates/zod/controller.ts.ejs',
      },
      valibot: {
        controller: 'vovk-cli/module-templates/valibot/controller.ts.ejs',
      },
      arktype: {
        controller: 'vovk-cli/module-templates/arktype/controller.ts.ejs',
      },
    }[validationLibrary ?? 'type'],
  };

  config.outputConfig ??= {};
  config.outputConfig.imports ??= {};
  config.outputConfig.imports.validateOnClient = 'vovk-ajv';

  if (lang?.length) {
    config.composedClient ??= {};
    config.composedClient.fromTemplates = ['ts', ...lang];
  }

  config.moduleTemplates = moduleTemplates;

  if (bundle) {
    config.bundle ??= {} as VovkBundleConfig;
    config.bundle.outputConfig ??= {
      imports: { validateOnClient: null },
      package: {
        type: 'module',
        main: './index.js',
        types: './index.d.ts',
        exports: {
          '.': {
            // TypeScript takes the first condition that fits
            types: './index.d.ts',
            default: './index.js',
          },
        },
      },
    };
  }

  let configStr = `// @ts-check
/** @type {import('vovk').VovkConfig} */
const config = ${JSON.stringify(config, null, 2)};

export default config;`;

  if (bundle) {
    configStr = await updateConfigProperty(configStr, ['bundle', 'build'], BUNDLE_BUILD_TSDOWN);
  }

  configStr = await prettify(configStr, configAbsolutePath);

  return { configAbsolutePath, configStr };
}
