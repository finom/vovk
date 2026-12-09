// @ts-check
/** @type {import('vovk').VovkConfig} */
const vovkConfig = {
  modulesDir: './src/modules',
  composedClient: {
    fromTemplates: ['ts'],
    // src/client is taken by client test sources
    outDir: './src/generated-client',
  },
  segmentedClient: {
    enabled: true,
    outDir: './other-compiled-test-sources/segmented-client',
  },
  schemaOutDir: './.vovk-schema',
  rootEntry: 'api',
  logLevel: 'debug',
  moduleTemplates: {
    service: 'none',
    controller: 'none',
  },
  outputConfig: {
    origin: `http://localhost:${process.env.PORT}`,
    imports: {
      validateOnClient: '../packages/vovk-ajv/index.js',
    },
    openAPIObject: {
      info: {
        title: 'Hello, OpenAPI!',
        description: 'Vovk test app',
        version: '1.0.0',
      },
      servers: [
        {
          url: 'http://localhost:3000',
        },
      ],
    },
    segments: {
      // the client reads the error responses of this segment with the object the segment writes them with
      guarded: {
        imports: {
          errorFormat: './src/lib/error-format.ts',
        },
      },
      client2: {
        imports: {
          fetcher: './src/lib/fetcher.ts',
        },
      },
      // same name as the segment, so routes stay put while the generated client passes the option
      'foo/client': {
        segmentNameOverride: 'foo/client',
      },
    },
  },
  bundle: {
    build: async ({ entry, outDir }) => {
      const { build } = await import('tsdown');
      console.log('Building bundle to', outDir);
      await build({
        entry,
        dts: true,
        format: ['cjs', 'esm'],
        hash: false,
        fixedExtension: true,
        clean: true,
        outDir,
        // on TypeScript 7 tsdown runs tsc over every file the tsconfig includes, so the bundle gets its own
        tsconfig: './tsconfig.bundle.json',
        // next is resolved from the monorepo root, keep its types external
        deps: { neverBundle: [/^next(\/|$)/] },
      });
    },
    outDir: './other-compiled-test-sources/bundle',
  },
  clientTemplateDefs: {
    py: {
      extends: 'py',
      composedClient: {
        outDir: './tmp/py',
      },
      outputConfig: {
        package: {
          name: 'test_generated_python_client',
          version: '0.0.1',
          license: 'MIT',
          description: 'Vovk.ts Python Client',
        },
      },
    },
    rs: {
      extends: 'rs',
      composedClient: {
        outDir: './tmp/rs',
      },
      outputConfig: {
        package: {
          name: 'test_generated_rust_client',
          version: '0.0.1',
          license: 'MIT',
          description: 'Vovk.ts Rust Client',
        },
      },
    },
  },
};

module.exports = vovkConfig;
