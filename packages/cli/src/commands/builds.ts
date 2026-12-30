// `vibem build` (SPEC §17.47, API.md "Builds"; task VM-3139): record a file or a registry image as a build of a named
// package, recommend one per channel, say where it is installed. In a git checkout `build add` reads the commit and the
// tasks that came in since the package's previous build from the commit messages.
import type { Artifact, Build, BuildInstallCreate } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line, oneLine } from '../output.js';
import { raw } from '../raw.js';
import { hostGit, readPlan, type GitRun } from '../review-sync.js';
import { mimeOf } from './artifacts.js';
import { bytes } from './containers.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };
const buildArg = { name: 'build', required: true } as const;
const TESTS = ['unknown', 'passed', 'failed'];
const TARGETS = ['device', 'node', 'server', 'deploy_target', 'other'];
/** The master takes at most this many tasks per build. */
const MAX_TASKS = 500;

/** Task keys of the project in commit messages, each once, in the order they appear. */
export function keysIn(log: string, prefix: string): string[] {
  const escaped = prefix.replace(/[^A-Za-z0-9]/g, '\\$&');
  return [...new Set(log.match(new RegExp(`(?<![A-Za-z0-9_-])${escaped}-[1-9]\\d*(?![A-Za-z0-9_-])`, 'g')) ?? [])];
}

/**
 * The keys in the messages of `previous..commit`; undefined when git cannot tell (a commit this checkout lacks, or
 * commits that name no task), so the master goes by the merged tasks.
 */
export async function keysSince(
  git: GitRun,
  dir: string,
  previous: string,
  commit: string,
  prefix: string,
): Promise<string[] | undefined> {
  const log = await git(dir, ['log', '--format=%B%x00', `${previous}..${commit}`, '--']);
  if (log.code !== 0) return undefined;
  const keys = keysIn(log.stdout, prefix);
  return keys.length > 0 || log.stdout.trim() === '' ? keys : undefined;
}

/** Keys that are tasks of the project: a commit message may name any number. */
async function existing(ctx: Context, project: string, keys: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += 100) {
    const page = await ctx.call('listTasks', {
      params: { id: project },
      query: { filter: { key: keys.slice(i, i + 100).join(',') }, limit: 100 },
    });
    for (const t of page.items) found.add(t.key);
  }
  return keys.filter((k) => found.has(k));
}

/** `<id>`, or `<package>@<number>` in the project. */
async function resolve(ctx: Context): Promise<Build> {
  const ref = ctx.arg('build') as string;
  const at = ref.lastIndexOf('@');
  if (at <= 0) return ctx.call('getBuild', { params: { id: ref } });
  const number = Number(ref.slice(at + 1));
  if (!Number.isInteger(number) || number < 1) {
    throw new UsageError(`expected a build id or <package>@<number>, got "${ref}"`, ctx.command);
  }
  const page = await ctx.call('listBuilds', {
    query: { project: ctx.project(), package: ref.slice(0, at), filter: { number: String(number) }, limit: 1 },
  });
  const [build] = page.items;
  if (!build) throw new UsageError(`no build ${number} of ${ref.slice(0, at)} in this project`, ctx.command);
  return build;
}

const nameOf = (b: Pick<Build, 'package' | 'number' | 'build_version'>) =>
  `${b.package}@${b.number}${b.build_version ? ` (${b.build_version})` : ''}`;

const stateOf = (b: Build) =>
  b.recommended ? 'recommended' : b.superseded_by ? `superseded by ${b.superseded_by.number}` : '';

const contentOf = (b: Build) =>
  b.image
    ? `${b.image.ref}${b.image.digest && !b.image.ref.includes(b.image.digest) ? `@${b.image.digest}` : ''}`
    : b.file
      ? `${b.file.name} (${bytes(b.file.size)})${b.artifact_id ? '' : ', file removed'}`
      : '';

const buildLine = (b: Build) =>
  line(
    nameOf(b),
    b.channel,
    stateOf(b),
    b.tests !== 'unknown' && `tests ${b.tests}`,
    b.commit?.slice(0, 10),
    oneLine(contentOf(b), 80),
    b.tasks.length > 0 && `${b.tasks.length} tasks`,
    b.created_at,
    b.id,
  );

/** What the file says about itself, on one line. */
function factsOf({ facts: f }: Build): string | null {
  if (!f) return null;
  return [
    `${f.format} ${[f.name, f.version].filter(Boolean).join(' ')}`,
    f.version_code !== undefined && `version code ${f.version_code}`,
    f.min_sdk !== undefined && `Android SDK ${f.min_sdk} or newer`,
    f.abis?.length && f.abis.join(', '),
    f.architecture,
    f.requires && `needs ${f.requires}`,
    f.signers?.length && `signed with certificate ${f.signers.join(', ')}`,
  ]
    .filter(Boolean)
    .join('; ');
}

const buildLines = (b: Build): string[] => [
  ...detail([
    ['build', nameOf(b)],
    ['id', b.id],
    ['channel', `${b.channel}${stateOf(b) ? `, ${stateOf(b)}` : ''}`],
    ['tests', b.tests],
    [b.image ? 'image' : 'file', contentOf(b)],
    ['sha256', b.file?.sha256],
    ['says it is', factsOf(b)],
    ['artifact', b.artifact_id],
    ['commit', b.commit && `${b.commit}${b.repo ? ` (${b.repo})` : ''}`],
    ['run', b.run_id],
    ['pipeline run', b.pipeline_run_id],
    ['notes', b.notes || null],
    ['created', `${b.created_at} by ${b.created_by}`],
  ]),
  ...(b.tasks.length ? ['tasks since the previous build:', ...b.tasks.map((t) => `  ${t.key}  ${t.title}`)] : []),
  ...(b.installs.length
    ? [
        'installed on:',
        ...b.installs.map(
          (i) => `  ${line(`${i.kind}:${i.target}`, i.at, `by ${i.by}`, !i.current && 'replaced since', i.note)}`,
        ),
      ]
    : []),
];

/** The commit and repo of the checkout the command runs in, or what `--commit` names there. */
async function source(ctx: Context, dir: string): Promise<{ commit?: string; repo?: string }> {
  const given = ctx.str('commit');
  const plan = await readPlan(ctx.io.env, dir);
  // Outside a run the current folder may be any repo: only a commit that was asked for counts.
  if (!given && !plan) return ctx.str('repo') ? { repo: ctx.str('repo')! } : {};
  const head = await hostGit(dir, ['rev-parse', '--verify', '--quiet', `${given ?? 'HEAD'}^{commit}`]);
  const commit = head.code === 0 ? head.stdout.trim() : given?.toLowerCase();
  const top = plan ? await hostGit(dir, ['rev-parse', '--show-toplevel']) : null;
  const repo = ctx.str('repo') ?? plan?.repos.find((r) => top?.code === 0 && r.dir === top.stdout.trim())?.name;
  return { ...(commit ? { commit } : {}), ...(repo ? { repo } : {}) };
}

/** The run a file is stored with. One of another project is refused here: its artifact could not become the build. */
async function runFor(ctx: Context, project: string): Promise<string> {
  const id = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
  if (!id) {
    throw new UsageError('a file is stored with a run: pass --run <id>, or --artifact <id> of one', ctx.command);
  }
  const run = await ctx.call('getRun', { params: { id } });
  const own = await ctx.call('getProject', { params: { id: project } });
  if (run.project_id !== own.id) {
    throw new UsageError(
      `run ${id} belongs to another project, not to ${own.slug}: pass --run <id> of a run of ${own.slug}`,
      ctx.command,
    );
  }
  return id;
}

async function upload(ctx: Context, file: string, run: string): Promise<string> {
  if (!ctx.io.readBytes) throw new UsageError('this CLI build cannot read binary files', ctx.command);
  const name = file.split(/[\\/]/).pop() ?? file;
  const query = new URLSearchParams({ name, kind: 'build' });
  const res = await raw(ctx, 'POST', `/runs/${encodeURIComponent(run)}/artifacts?${query.toString()}`, {
    body: await ctx.io.readBytes(file),
    type: mimeOf(name),
  });
  return ((await res.json()) as Artifact).id;
}

export const buildCommands: Command[] = [
  {
    path: ['build', 'add'],
    summary: 'record a file or a registry image as a build of a package, with its commit and the tasks it brings',
    args: [{ name: 'file' }],
    options: {
      package: { type: 'string', value: '<name>', description: 'the package, like com.example.app (required)' },
      image: { type: 'string', value: '<ref>', description: 'a registry image instead of a file' },
      digest: { type: 'string', value: '<sha256:…>', description: "with --image: the image's digest" },
      artifact: { type: 'string', value: '<id>', description: 'an artifact already uploaded instead of a file' },
      'build-version': { type: 'string', value: '<v>', description: "the package's own version, like 1.4.2" },
      channel: { type: 'string', value: '<name>', description: 'stable, test or any name (default test)' },
      recommend: { type: 'boolean', description: 'make it the recommended build of its channel' },
      tests: { type: 'string', value: '<state>', description: TESTS.join('|') },
      commit: {
        type: 'string',
        value: '<rev>',
        description: 'the commit it was built from (in a run: default HEAD of the current repo)',
      },
      repo: { type: 'string', value: '<name>', description: 'the repo of the commit (in a run: the current one)' },
      task: {
        type: 'string',
        multiple: true,
        value: '<KEY>',
        description: 'tasks it brings (repeatable; default: read from the commits since the previous build)',
      },
      notes: { type: 'string', value: '<text>', description: 'what to know about it' },
      run: {
        type: 'string',
        value: '<run-id>',
        description: 'the run the file is stored with (default $VIBEM_RUN_ID)',
      },
      project: projectOpt,
    },
    async run(ctx) {
      const file = ctx.arg('file');
      const image = ctx.str('image');
      const artifact = ctx.str('artifact');
      const pkg = ctx.str('package');
      if (!pkg) throw new UsageError('--package <name> is required', ctx.command);
      if ([file, image, artifact].filter((v) => v !== undefined).length !== 1) {
        throw new UsageError('pass one of <file>, --image <ref> and --artifact <id>', ctx.command);
      }
      if (ctx.str('digest') && !image) throw new UsageError('--digest goes with --image', ctx.command);
      const tests = ctx.str('tests');
      if (tests && !TESTS.includes(tests)) throw new UsageError(`--tests is ${TESTS.join('|')}`, ctx.command);
      const project = ctx.project();
      const run = file !== undefined ? await runFor(ctx, project) : undefined;
      const dir = process.cwd();
      const from = await source(ctx, dir);
      let tasks: string[] | undefined = ctx.strs('task').length ? ctx.strs('task') : undefined;
      if (!tasks && from.commit) {
        const { items } = await ctx.call('listBuilds', { query: { project, package: pkg, limit: 1 } });
        const [previous] = items;
        if (previous?.commit && (previous.repo ?? from.repo) === from.repo) {
          const { key_prefix } = await ctx.call('getProject', { params: { id: project } });
          const keys = await keysSince(hostGit, dir, previous.commit, from.commit, key_prefix);
          if (keys) {
            const known = await existing(ctx, project, keys);
            if (known.length > MAX_TASKS) ctx.err(`only the newest ${MAX_TASKS} of ${known.length} tasks are recorded`);
            tasks = known.slice(0, MAX_TASKS);
          }
        }
      }
      const artifactId = run !== undefined ? await upload(ctx, file as string, run) : artifact;
      const channel = ctx.str('channel');
      const version = ctx.str('build-version');
      const notes = ctx.str('notes');
      const digest = ctx.str('digest');
      let build: Build;
      try {
        build = await ctx.call('createBuild', {
          body: {
            project,
            package: pkg,
            ...(artifactId ? { artifact_id: artifactId } : {}),
            ...(image ? { image: { ref: image, ...(digest ? { digest } : {}) } } : {}),
            ...(version ? { build_version: version } : {}),
            ...from,
            ...(tasks ? { tasks } : {}),
            ...(tests ? { tests: tests as Build['tests'] } : {}),
            ...(channel ? { channel } : {}),
            ...(ctx.flag('recommend') ? { recommended: true } : {}),
            ...(notes ? { notes } : {}),
          },
        });
      } catch (err) {
        if (file !== undefined) ctx.err(`the file is stored: repeat with --artifact ${artifactId} instead of it`);
        throw err;
      }
      ctx.print(build, () => buildLines(build));
    },
  },
  {
    path: ['build', 'ls'],
    summary: "the project's builds, newest first",
    list: true,
    options: {
      project: projectOpt,
      package: { type: 'string', value: '<name>', description: 'only this package' },
      channel: { type: 'string', value: '<name>', description: 'only this channel' },
      recommended: { type: 'boolean', description: 'only the recommended builds' },
    },
    async run(ctx) {
      const pkg = ctx.str('package');
      const channel = ctx.str('channel');
      await ctx.list((query) => ctx.call('listBuilds', { query: query as never }), buildLine, {
        project: ctx.project(),
        ...(pkg ? { package: pkg } : {}),
        ...(channel ? { channel } : {}),
        ...(ctx.flag('recommended') ? { filter: { recommended: 'true' } } : {}),
      });
    },
  },
  {
    path: ['build', 'show'],
    summary: 'a build with its tasks and where it is installed (<id> or <package>@<number>)',
    args: [buildArg],
    options: { project: projectOpt },
    async run(ctx) {
      const b = await resolve(ctx);
      ctx.print(b, () => buildLines(b));
    },
  },
  {
    path: ['build', 'recommend'],
    summary: 'make a build the recommended one of its channel; the previous one loses the mark',
    args: [buildArg],
    options: {
      project: projectOpt,
      channel: { type: 'string', value: '<name>', description: 'move it to this channel first' },
      tests: { type: 'string', value: '<state>', description: `also set its test state: ${TESTS.join('|')}` },
      off: { type: 'boolean', description: 'take the mark away instead' },
    },
    write: true,
    async run(ctx) {
      const tests = ctx.str('tests');
      if (tests && !TESTS.includes(tests)) throw new UsageError(`--tests is ${TESTS.join('|')}`, ctx.command);
      const channel = ctx.str('channel');
      const { id } = await resolve(ctx);
      const b = await ctx.call('updateBuild', {
        params: { id },
        body: {
          recommended: !ctx.flag('off'),
          ...(channel ? { channel } : {}),
          ...(tests ? { tests: tests as Build['tests'] } : {}),
        },
      });
      ctx.print(b, () => [`${nameOf(b)} is ${b.recommended ? 'the' : 'not the'} recommended build of ${b.channel}`]);
    },
  },
  {
    path: ['build', 'installed'],
    summary: 'record that a build was installed on a test device, node, server or anything else',
    args: [buildArg],
    options: {
      project: projectOpt,
      on: {
        type: 'string',
        value: '<kind:name>',
        description: `where: ${TARGETS.map((t) => `${t}:<name>`).join(', ')} (required)`,
      },
      note: { type: 'string', value: '<text>', description: 'what to know about this installation' },
    },
    write: 'unversioned',
    async run(ctx) {
      const [, kind, target] = /^([a-z_]+):(.+)$/.exec(ctx.str('on') ?? '') ?? [];
      if (!kind || !target || !TARGETS.includes(kind)) {
        throw new UsageError(`--on <kind:name> is required, the kind one of ${TARGETS.join(', ')}`, ctx.command);
      }
      const note = ctx.str('note');
      const { id } = await resolve(ctx);
      const b = await ctx.call('addBuildInstall', {
        params: { id },
        body: { kind: kind as BuildInstallCreate['kind'], target, ...(note ? { note } : {}) },
      });
      ctx.print(b, () => [`${nameOf(b)} is installed on ${kind} ${b.installs[0]!.target}`]);
    },
  },
  {
    path: ['build', 'rm'],
    summary: "remove a build's record (its file stays an artifact)",
    args: [buildArg],
    options: { project: projectOpt },
    write: true,
    async run(ctx) {
      const b = await resolve(ctx);
      await ctx.call('deleteBuild', { params: { id: b.id } });
      ctx.print({ ok: true }, () => [`removed the record of ${nameOf(b)}`]);
    },
  },
];
