import type { OpenAPIObject } from 'openapi3-ts/oas31';
import type {
  VovkConfig,
  VovkOutputConfig,
  VovkPackageJson,
  VovkReadmeConfig,
  VovkSamplesConfig,
} from '../types/config.js';
import type { PackageJson } from '../types/package.js';
import { deepExtend } from '../utils/deep-extend.js';

export function resolveGeneratorConfigValues({
  config,
  outputConfigs,
  forceOutputConfigs,
  segmentName,
  segmentNames,
  isBundle,
  projectPackageJson,
}: {
  config: VovkConfig | undefined;
  outputConfigs: VovkOutputConfig[];
  forceOutputConfigs?: VovkOutputConfig[];
  segmentName: string | null;
  // the segments a composed client includes, every one by default
  segmentNames?: string[];
  isBundle: boolean;
  projectPackageJson: PackageJson | undefined;
}): {
  readme: VovkReadmeConfig;
  openAPIObject: OpenAPIObject;
  samples: VovkSamplesConfig;
  origin: string;
  package: VovkPackageJson;
  imports: VovkOutputConfig['imports'];
  reExports: VovkOutputConfig['reExports'];
} {
  // merged into a copy: the project's package.json object is shared by every segment and template
  const packageJson: PackageJson = deepExtend(
    {},
    Object.fromEntries(
      Object.entries(projectPackageJson ?? {}).filter(([key]) =>
        [
          'name',
          'version',
          'description',
          'license',
          'author',
          'contributors',
          'repository',
          'homepage',
          'bugs',
          'keywords',
        ].includes(key)
      )
    ),
    config?.outputConfig?.package,
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.package : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.package), {} as PackageJson),
    isBundle ? config?.bundle?.outputConfig?.package : undefined
  );
  // the OpenAPI info and a Python package require a version
  packageJson.version ??= '0.0.0';

  const openAPIObject: OpenAPIObject = deepExtend(
    {
      openapi: '3.1.0',
      info: {
        title: packageJson.name,
        version: packageJson.version,
        description: packageJson.description,
      },
    } as OpenAPIObject,
    config?.outputConfig?.openAPIObject,
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.openAPIObject : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.openAPIObject), {} as OpenAPIObject),
    isBundle ? config?.bundle?.outputConfig?.openAPIObject : undefined,
    forceOutputConfigs?.reduce((acc, config) => deepExtend(acc, config.openAPIObject), {} as OpenAPIObject)
  );

  const samples: VovkSamplesConfig = deepExtend(
    {},
    config?.outputConfig?.samples,
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.samples : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.samples), {} as VovkSamplesConfig),
    isBundle ? config?.bundle?.outputConfig?.samples : undefined,
    forceOutputConfigs?.reduce((acc, config) => deepExtend(acc, config.samples), {} as VovkSamplesConfig)
  );

  const readme: VovkReadmeConfig = deepExtend(
    {},
    config?.outputConfig?.readme,
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.readme : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.readme), {}),
    isBundle ? config?.bundle?.outputConfig?.readme : undefined,
    forceOutputConfigs?.reduce((acc, config) => deepExtend(acc, config.readme), {})
  );

  // the last origin that is set wins, null or '' resets an earlier one to relative URLs
  const origin: string =
    [
      config?.outputConfig?.origin,
      typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.origin : undefined,
      ...(outputConfigs?.map((config) => config.origin) ?? []),
      isBundle ? config?.bundle?.outputConfig?.origin : undefined,
      ...(forceOutputConfigs?.map((config) => config.origin) ?? []),
    ]
      .filter((value) => value !== undefined)
      .at(-1)
      ?.replace(/\/$/, '') ?? '';

  const imports: NonNullable<VovkOutputConfig['imports']> = deepExtend(
    {
      fetcher: 'vovk/fetcher',
      validateOnClient: null,
      createRPC: 'vovk/create-rpc',
    },
    config?.outputConfig?.imports,
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.imports : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.imports), {}),
    isBundle ? config?.bundle?.outputConfig?.imports : undefined,
    forceOutputConfigs?.reduce((acc, config) => deepExtend(acc, config.imports), {})
  );
  const reExports: NonNullable<VovkOutputConfig['reExports']> = deepExtend(
    // segmentName is '' for the root segment and null for a composed client: the root reExports go to either
    {},
    !segmentName && config?.outputConfig?.reExports,
    // a composed client takes the reExports of the segments it includes
    typeof segmentName !== 'string' &&
      Object.entries(config?.outputConfig?.segments ?? {})
        .filter(([name]) => !segmentNames || segmentNames.includes(name))
        .reduce((acc, [, segmentConfig]) => deepExtend(acc, segmentConfig.reExports ?? {}), {}),
    typeof segmentName === 'string' ? config?.outputConfig?.segments?.[segmentName]?.reExports : undefined,
    outputConfigs?.reduce((acc, config) => deepExtend(acc, config.reExports), {}),
    isBundle ? config?.bundle?.outputConfig?.reExports : undefined,
    forceOutputConfigs?.reduce((acc, config) => deepExtend(acc, config.reExports), {})
  );

  return {
    package: packageJson,
    openAPIObject,
    samples,
    readme,
    origin,
    imports,
    reExports,
  };
}
