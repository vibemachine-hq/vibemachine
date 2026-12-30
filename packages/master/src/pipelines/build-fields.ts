/** The input builds of a pipeline run as text: env variables, `{{builds.<name>.<field>}}` and log lines (VM-3142). */
import type { PipelineRunBuild } from '@vibem/shared';

type RunBuild = NonNullable<PipelineRunBuild['build']>;

/** What `{{builds.<name>.<field>}}` and `VIBEM_BUILD_<NAME>_<FIELD>` offer; the file's path only exists on a node. */
export const BUILD_FIELDS = [
  'id',
  'package',
  'channel',
  'number',
  'version',
  'commit',
  'repo',
  'file_name',
  'sha256',
  'image',
  'digest',
] as const;
export type BuildField = (typeof BUILD_FIELDS)[number];

/** `name@sha256:…`: what a pull of exactly this image takes. */
export function pinnedImage(image: NonNullable<RunBuild['image']>): string {
  return image.digest && !image.ref.includes('@') ? `${image.ref}@${image.digest}` : image.ref;
}

/** The fields of an input build as text; what a build does not have is empty. */
export function buildFields(input: PipelineRunBuild): Record<BuildField, string> {
  const b = input.build;
  return {
    id: b?.id ?? '',
    package: input.package,
    channel: input.channel,
    number: b ? String(b.number) : '',
    version: b?.build_version ?? '',
    commit: b?.commit ?? '',
    repo: b?.repo ?? '',
    file_name: b?.file?.name ?? '',
    sha256: b?.file?.sha256 ?? '',
    image: b?.image ? pinnedImage(b.image) : '',
    digest: b?.image?.digest ?? '',
  };
}

/** `my-app` + `file` → `VIBEM_BUILD_MY_APP_FILE`. */
export const buildEnvName = (name: string, field: string): string =>
  `VIBEM_BUILD_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${field.toUpperCase()}`;

/** The env of a run's input builds (without the files' paths, which the node knows). */
export function buildEnv(builds: readonly PipelineRunBuild[]): Record<string, string> {
  return Object.fromEntries(
    builds.flatMap((b) => Object.entries(buildFields(b)).map(([field, v]) => [buildEnvName(b.name, field), v])),
  );
}

/** `app: build 3 (1.4.2) of com.example.app, stable`. */
export function describeBuild(b: PipelineRunBuild): string {
  if (!b.build) return `${b.name}: no recommended build of ${b.package} in channel ${b.channel}`;
  const version = b.build.build_version ? ` (${b.build.build_version})` : '';
  return `${b.name}: build ${b.build.number}${version} of ${b.package}, ${b.channel}`;
}
