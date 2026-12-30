// Artifact commands (SPEC §17.5, API.md "Artifacts"; task 155): upload run outputs, list, show, download, remove.
// Upload and download move raw bytes, so they use the IO's binary helpers and WHATWG fetch instead of the JSON client.
import { join } from 'node:path';
import type { Artifact } from '@vibem/shared';
import {
  ApiError,
  attachmentPathName,
  MEDIA_MIME,
  UI_PREVIEW_ARTIFACT,
  UI_SHOT_PHASES,
  UI_SHOT_WIDTHS,
  uiPreviewUrl,
  uiScreenSlug,
  uiShotName,
  type UiShotPhase,
} from '@vibem/shared/light';
import { readAttachments } from '../attachments.js';
import { UsageError, type Command } from '../command.js';
import { raw, attachmentUploader } from '../raw.js';
import { sessionWorkspace } from '../review-sync.js';
import { detail, line, oneLine } from '../output.js';
import { bytes } from './containers.js';
import { taskKeys } from './slugs.js';

/**
 * Where `task files` saves by default: in a run always under the workspace root, the only `attachments/` git does not
 * see (VM-3018: from a subfolder they were committed with the sources); elsewhere under the current folder.
 */
async function taskFilesDir(key: string, cwd: string): Promise<string> {
  const dir = `attachments/task-${key}`;
  const root = await sessionWorkspace(cwd);
  return root && root !== cwd ? join(root, dir) : dir;
}

const KINDS = ['screenshot', 'test_report', 'coverage', 'log', 'build', 'diff', 'other'];

/** Mime type by file extension (the server stores what we send; unknown → octet-stream). */
const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ...MEDIA_MIME,
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  csv: 'text/csv',
  diff: 'text/x-diff',
  patch: 'text/x-diff',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tgz: 'application/gzip',
};

/** The content type sent for a file of this name. */
export const mimeOf = (name: string): string =>
  MIME[/\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream';

/** Kind guessed from the file name when `--kind` is not given. */
function guessKind(name: string): string {
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) return 'screenshot';
  if (/junit|\.xml$/i.test(name)) return 'test_report';
  if (/coverage|lcov/i.test(name)) return 'coverage';
  if (/\.(log|txt)$/i.test(name)) return 'log';
  if (/\.(diff|patch)$/i.test(name)) return 'diff';
  return 'other';
}

/** The `ui-<phase>-<width>-<screen>` name of `--shot` (VM-1777), or null without it. */
function shotName(ctx: Parameters<Command['run']>[0], file: string): string | null {
  const phase = ctx.str('shot');
  if (phase === undefined) {
    if (ctx.str('width') !== undefined || ctx.str('screen') !== undefined) {
      throw new UsageError('--width and --screen name a --shot before|after|test', ctx.command);
    }
    return null;
  }
  if (!(UI_SHOT_PHASES as readonly string[]).includes(phase)) {
    throw new UsageError(`--shot must be one of ${UI_SHOT_PHASES.join(', ')}`, ctx.command);
  }
  const width = Number(ctx.str('width'));
  if (!Number.isInteger(width) || width < 10 || width > 99_999) {
    throw new UsageError(`--shot needs --width <px> (${UI_SHOT_WIDTHS.join(' or ')})`, ctx.command);
  }
  const ext = /\.(png|jpe?g|webp|gif)$/i.exec(file)?.[1];
  if (!ext) throw new UsageError('--shot takes a png, jpg, webp or gif image', ctx.command);
  const stem = file.replace(/\.[^.]+$/, '');
  const screen = uiScreenSlug(ctx.str('screen') ?? stem);
  if (!screen) throw new UsageError('--screen needs letters or digits', ctx.command);
  return uiShotName({ phase: phase as UiShotPhase, width, screen }, ext);
}

const artifactLine = (a: Artifact) =>
  line(a.id, a.kind, oneLine(a.name, 80), bytes(a.size), a.run_id ? `run ${a.run_id}` : '', a.created_at);

export const artifactCommands: Command[] = [
  {
    path: ['artifact', 'add'],
    summary: 'upload a file as an artifact of a run (default run: $VIBEM_RUN_ID inside a run)',
    args: [{ name: 'file', required: true }],
    options: {
      run: { type: 'string', value: '<run-id>', description: 'the run (default $VIBEM_RUN_ID)' },
      kind: { type: 'string', value: '<kind>', description: `${KINDS.join('|')} (default: from the file name)` },
      name: { type: 'string', value: '<name>', description: 'artifact name (default: the file name)' },
      task: { type: 'string', multiple: true, value: '<KEY>', description: 'also link this task (repeatable)' },
      mime: { type: 'string', value: '<type>', description: 'content type (default: from the extension)' },
      shot: {
        type: 'string',
        value: '<phase>',
        description:
          'a before/after screenshot of UI work: before (merge target), after (your change), test (test run); ' +
          'names it ui-<phase>-<width>-<screen>.<ext> so the task page shows it beside its pair',
      },
      width: {
        type: 'string',
        value: '<px>',
        description: `with --shot: the viewport width (${UI_SHOT_WIDTHS.join(' or ')})`,
      },
      screen: { type: 'string', value: '<name>', description: 'with --shot: the screen (default: the file name)' },
      project: {
        type: 'string',
        short: 'p',
        value: '<slug>',
        description: "the tasks' project: outside the run's project the file is attached to them (as task attach)",
      },
    },
    async run(ctx) {
      const file = ctx.arg('file') as string;
      const run = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!run) throw new UsageError('no run: pass --run <id> (or run inside a run with $VIBEM_RUN_ID)', ctx.command);
      const base = file.split(/[\\/]/).pop() ?? file;
      const name = shotName(ctx, base) ?? ctx.str('name') ?? base;
      const kind = ctx.str('kind') ?? guessKind(name);
      if (!KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${KINDS.join(', ')}`, ctx.command);
      if (!ctx.io.readBytes) throw new UsageError('this CLI build cannot read binary files', ctx.command);
      const data = await ctx.io.readBytes(file);
      const query = new URLSearchParams({ name, kind });
      for (const t of ctx.strs('task')) query.append('task', t);
      const tasks = ctx.strs('task');
      let res: Response;
      try {
        res = await raw(ctx, 'POST', `/runs/${encodeURIComponent(run)}/artifacts?${query.toString()}`, {
          body: data,
          type: ctx.str('mime') ?? mimeOf(name),
        });
      } catch (err) {
        // A task of another project (the global controller's run has none of its own; task VM-854): with -p the
        // file goes to the tasks as an attachment, as `vibem task attach` does; without, say how.
        if (
          !(err instanceof ApiError) ||
          err.status !== 400 ||
          !/(not found in|is not in) the run's project/.test(err.message)
        ) {
          throw err;
        }
        if (!ctx.str('project')) {
          // Only when the master says where the task is (VM-866); a key that exists nowhere gets no hint (VM-919).
          const where = /task (\S+) is not in the run's project \([^)]*\) but in ([^\s:]+):/.exec(err.message);
          if (where) {
            const [, key, slug] = where;
            ctx.err(
              `hint: the task is in another project: vibem task attach ${key} ${file} -p ${slug} ` +
                `(or add -p ${slug} to this command)`,
            );
          }
          throw err;
        }
        const [attachment] = await readAttachments(ctx.io, [file], attachmentUploader(ctx));
        const added: Pick<Artifact, 'id' | 'kind' | 'name' | 'size'>[] = [];
        for (const key of tasks) {
          const r = await ctx.call('addTaskAttachments', {
            params: { id: key },
            body: { attachments: [{ ...attachment!, name }] },
          });
          added.push(...r.items);
        }
        ctx.print({ items: added }, () => [
          `the run's project has no task ${tasks.join(', ')}: attached to the task${tasks.length === 1 ? '' : 's'} instead`,
          ...added.map((a) => line(a.id, a.kind, oneLine(a.name, 80), bytes(a.size))),
        ]);
        return;
      }
      const a = (await res.json()) as Artifact;
      ctx.print(a, () => [`${a.id}  ${a.kind}  ${a.name}  ${bytes(a.size)}  sha256 ${a.sha256.slice(0, 16)}…`]);
    },
  },
  {
    path: ['artifact', 'preview'],
    summary: 'record a link where the owner can try the change (a preview deploy) on the task page',
    args: [{ name: 'url', required: true }],
    options: {
      run: { type: 'string', value: '<run-id>', description: 'the run (default $VIBEM_RUN_ID)' },
      task: { type: 'string', multiple: true, value: '<KEY>', description: 'also link this task (repeatable)' },
    },
    async run(ctx) {
      const run = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!run) throw new UsageError('no run: pass --run <id> (or run inside a run with $VIBEM_RUN_ID)', ctx.command);
      const url = uiPreviewUrl(ctx.arg('url') as string);
      if (!url) throw new UsageError('the preview link must be an http(s) URL', ctx.command);
      const query = new URLSearchParams({ name: UI_PREVIEW_ARTIFACT, kind: 'other' });
      for (const t of ctx.strs('task')) query.append('task', t);
      const res = await raw(ctx, 'POST', `/runs/${encodeURIComponent(run)}/artifacts?${query.toString()}`, {
        body: new TextEncoder().encode(`${url}\n`),
        type: 'text/uri-list',
      });
      const a = (await res.json()) as Artifact;
      ctx.print(a, () => [`${a.id}  preview link ${url}`]);
    },
  },
  {
    path: ['artifact', 'ls'],
    summary: 'list artifacts (of a run, a project or a task)',
    list: true,
    options: {
      run: { type: 'string', value: '<run-id>', description: 'only this run' },
      project: { type: 'string', value: '<slug>', description: 'only this project' },
      task: { type: 'string', value: '<KEY>', description: 'only artifacts linked to this task' },
    },
    async run(ctx) {
      const extra = {
        ...(ctx.str('run') ? { run: ctx.str('run') } : {}),
        ...(ctx.str('project') ? { project: ctx.str('project') } : {}),
        ...(ctx.str('task') ? { task: ctx.str('task') } : {}),
      };
      await ctx.list((query) => ctx.call('listArtifacts', { query: query as never }), artifactLine, extra);
    },
  },
  {
    path: ['artifact', 'show'],
    summary: "show an artifact's metadata",
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const a = await ctx.call('getArtifact', { params: { id: ctx.arg('id') as string } });
      const tasks = await taskKeys(ctx, a.task_ids);
      ctx.print(a, () =>
        detail([
          ['artifact', `${a.name} (${a.id})`],
          ['kind', a.kind],
          ['mime', a.mime],
          ['size', bytes(a.size)],
          ['sha256', a.sha256],
          ['run', a.run_id],
          ['tasks', tasks],
          ['created', `${a.created_at} by ${a.created_by}`],
          ['expires', a.expires_at],
        ]),
      );
    },
  },
  {
    path: ['artifact', 'get'],
    summary: 'download an artifact (to ./<name>, -o <file>, or -o - for stdout)',
    args: [{ name: 'id', required: true }],
    options: {
      output: { type: 'string', short: 'o', value: '<file>', description: 'target file, - for stdout' },
      force: { type: 'boolean', description: 'overwrite an existing file' },
    },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const meta = await ctx.call('getArtifact', { params: { id } });
      const res = await raw(ctx, 'GET', `/artifacts/${encodeURIComponent(meta.id)}/content`);
      const data = new Uint8Array(await res.arrayBuffer());
      const target = ctx.str('output') ?? meta.name;
      if (target === '-') {
        if (!ctx.io.writeStdout) throw new UsageError('this CLI build cannot write binary output', ctx.command);
        await ctx.io.writeStdout(data);
        return;
      }
      if (!ctx.io.writeBytes) throw new UsageError('this CLI build cannot write binary files', ctx.command);
      try {
        await ctx.io.writeBytes(target, data, { overwrite: ctx.flag('force') });
      } catch (err) {
        if (/EEXIST/.test((err as Error).message)) {
          throw new UsageError(`${target} exists: pass --force or -o <file>`, ctx.command);
        }
        throw err;
      }
      ctx.print({ ...meta, file: target }, () => [`saved ${target} (${bytes(data.byteLength)})`]);
    },
  },
  {
    path: ['task', 'files'],
    summary: "save a task's attached files into attachments/task-<KEY>/ (runs: the workspace; git-excluded there)",
    args: [{ name: 'key', required: true }],
    options: {
      dir: { type: 'string', value: '<dir>', description: 'target directory (default attachments/task-<KEY>)' },
    },
    async run(ctx) {
      const ref = ctx.arg('key') as string;
      const task = await ctx.call('getTask', { params: { id: ref } });
      const list = await ctx.call('listTaskAttachments', {
        params: { id: task.id },
        query: { filter: { run_id: 'null' }, limit: 500 },
      });
      // Only its own (VM-2720), oldest first (the API lists newest first): the order they were attached.
      const own = list.items.filter((a) => a.run_id === null).reverse();
      if (!ctx.io.writeBytes) throw new UsageError('this CLI build cannot write binary files', ctx.command);
      const dir = (ctx.str('dir') ?? (await taskFilesDir(task.key, process.cwd()))).replace(/\/+$/, '');
      const saved: { id: string; name: string; kind: string; file: string; size: number }[] = [];
      for (const a of own) {
        const res = await raw(ctx, 'GET', `/artifacts/${encodeURIComponent(a.id)}/content`);
        const data = new Uint8Array(await res.arrayBuffer());
        // The path the run's own copy has.
        const file = `${dir}/${attachmentPathName(a.name)}`;
        // Saving again refreshes the copy (the agent may have edited or deleted it).
        await ctx.io.writeBytes(file, data, { overwrite: true });
        saved.push({ id: a.id, name: a.name, kind: a.kind, file, size: data.byteLength });
      }
      ctx.print({ task: task.key, dir, files: saved }, () =>
        saved.length
          ? saved.map(
              (f) =>
                `saved ${f.file} (${f.kind}, ${bytes(f.size)})${f.file.endsWith(`/${f.name}`) ? '' : ` — named "${f.name}"`}`,
            )
          : [`no files attached to ${task.key}`],
      );
    },
  },
  {
    path: ['artifact', 'rm'],
    summary: 'remove an artifact',
    args: [{ name: 'id', required: true }],
    write: true,
    async run(ctx) {
      await ctx.call('deleteArtifact', { params: { id: ctx.arg('id') as string } });
      ctx.print({ ok: true }, () => [`removed ${ctx.arg('id') as string}`]);
    },
  },
];
