// `vibem files` (SPEC §17.46, API.md "Project files"; task VM-3075): large files outside git that every run of the
// project sees read-only at /vibem/files. Content goes up in pieces as raw bytes; an interrupted `add` is repeated and
// goes on where it stopped.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { ProjectFileAdd, ProjectFiles, ProjectFilesAdded } from '@vibem/shared';
import {
  ApiError,
  PROJECT_FILES_PATH,
  projectFilePathProblem,
  projectFilesSize,
  projectLinkProblem,
} from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';
import { raw } from '../raw.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };
/** Entries per announcement. */
const BATCH = 500;
/** Bytes per request: small enough for a proxy's limits on one request's time, large enough not to matter. */
const PIECE = 64 * 1024 * 1024;
const PARALLEL = 4;
/** Tries in a row without a single new byte before the upload is given up. */
const TRIES = 8;
const PROGRESS_MS = 10_000;

interface LocalEntry {
  /** Path in the project's files. */
  path: string;
  type: 'file' | 'dir' | 'symlink';
  /** Path on this machine (files). */
  file: string;
  size: number;
  executable: boolean;
  target: string | null;
}

/** The entries of `source` below `path`: links as links, empty folders too; `skipped` = sockets, devices and pipes. */
export async function localEntries(source: string, path: string, skipped: string[]): Promise<LocalEntry[]> {
  const st = await lstat(source);
  const entry = { path, file: source, size: 0, executable: false, target: null };
  if (st.isSymbolicLink()) return [{ ...entry, type: 'symlink', target: await readlink(source) }];
  if (st.isFile()) return [{ ...entry, type: 'file', size: st.size, executable: (st.mode & 0o111) !== 0 }];
  if (!st.isDirectory()) {
    skipped.push(source);
    return [];
  }
  const names = (await readdir(source)).sort();
  if (names.length === 0) return [{ ...entry, type: 'dir' }];
  const out: LocalEntry[] = [];
  for (const n of names) out.push(...(await localEntries(join(source, n), `${path}/${n}`, skipped)));
  return out;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Runs `fn` over `items`, a few at once; the first failure stops the rest. */
async function each<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(n, queue.length) }, async () => {
      for (let next = queue.shift(); next !== undefined && !failed; next = queue.shift()) {
        try {
          await fn(next);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
}

/** Sends the content of `e` from `offset`; after a broken connection the master says where to go on. */
async function send(
  ctx: Context,
  base: string,
  upload: string,
  e: LocalEntry,
  offset: number,
  sent: (bytes: number) => void,
): Promise<void> {
  let at = offset;
  for (let tries = 0; ;) {
    try {
      const end = Math.min(at + PIECE, e.size);
      const body = end > at ? createReadStream(e.file, { start: at, end: end - 1, highWaterMark: 1 << 18 }) : undefined;
      const res = await raw(ctx, 'PUT', `${base}/uploads/${upload}?offset=${at}`, {
        ...(body ? { body: body as AsyncIterable<Uint8Array> } : {}),
        type: 'application/octet-stream',
      });
      const answer = (await res.json()) as { offset: number; done: boolean };
      sent(answer.offset - at);
      at = answer.offset;
      tries = 0;
      if (answer.done) return;
      if (end === e.size)
        throw new UsageError(`${e.file} changed while it was sent; run the command again`, ctx.command);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const known = (err.details as { reason?: string; offset?: number } | undefined) ?? {};
      if (known.reason === 'offset_mismatch' && typeof known.offset === 'number') {
        if (known.offset > at) tries = 0;
        sent(known.offset - at);
        at = known.offset;
      } else if (err.status !== 0 && err.status < 500 && err.status !== 429) throw err;
      if (++tries >= TRIES) throw err;
      await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** tries)));
    }
  }
}

function copiesLines(v: ProjectFiles): string[] {
  if (v.rev === null && v.copies.length === 0) return [];
  if (v.copies.length === 0) return ['no node has them yet: a node fetches them for its first run'];
  return v.copies.map((c) => {
    const share = c.bytes_total ? ` ${Math.floor((c.bytes_done / c.bytes_total) * 100)}%` : '';
    const state = c.current
      ? 'complete'
      : c.state === 'fetching'
        ? `fetching${share}`
        : c.state === 'failed'
          ? `failed: ${c.error ?? 'unknown'}`
          : 'an older version or a part; the next run fetches the rest';
    return line(`node ${c.node_name}`, projectFilesSize(c.bytes), state);
  });
}

export const projectFileCommands: Command[] = [
  {
    path: ['files', 'add'],
    summary: `add files and folders to the project once: every run sees them read-only at ${PROJECT_FILES_PATH} (repeat an interrupted add, it goes on)`,
    args: [{ name: 'path', required: true, rest: true }],
    options: {
      project: projectOpt,
      to: { type: 'string', value: '<folder>', description: "folder in the project's files (default: the top)" },
    },
    async run(ctx) {
      const params = { id: ctx.project() };
      const base = `/projects/${encodeURIComponent(params.id)}/project-files`;
      const to = (ctx.str('to') ?? '').replace(/^\/+|\/+$/g, '');
      const skipped: string[] = [];
      const entries: LocalEntry[] = [];
      for (const p of ctx.args.path as string[]) {
        const name = basename(resolve(p));
        const found = await localEntries(p, to ? `${to}/${name}` : name, skipped).catch((err: Error) => {
          throw new UsageError(`cannot read ${p}: ${err.message}`, ctx.command);
        });
        entries.push(...found);
      }
      for (const s of skipped) ctx.err(`skipped ${s}: neither a file, a folder nor a link`);
      const problems = entries.flatMap((e) => {
        const problem =
          projectFilePathProblem(e.path) ?? (e.type === 'symlink' ? projectLinkProblem(e.path, e.target!) : null);
        return problem ? [`${e.file}: ${problem}`] : [];
      });
      if (problems.length)
        throw new UsageError(
          `${problems.slice(0, 10).join('\n')}${problems.length > 10 ? `\n… and ${problems.length - 10} more` : ''}`,
          ctx.command,
        );
      if (entries.length === 0) throw new UsageError('nothing to add', ctx.command);

      const files = entries.filter((e) => e.type === 'file');
      const total = files.reduce((s, e) => s + e.size, 0);
      let shown = Date.now();
      const progress = (text: () => string) => {
        if (Date.now() - shown < PROGRESS_MS) return;
        shown = Date.now();
        ctx.err(text());
      };
      const hashes = new Map<LocalEntry, string>();
      let read = 0;
      await each(files, 2, async (e) => {
        hashes.set(e, await sha256(e.file));
        read += e.size;
        progress(() => `reading ${projectFilesSize(read)} of ${projectFilesSize(total)}`);
      });
      // The whole at once against the limits: the master checks batch by batch, when part of it has been sent.
      const now = await ctx.call('getProjectFiles', { params });
      const unique = new Map(files.map((e) => [hashes.get(e)!, e.size]));
      const size = [...unique.values()].reduce((s, n) => s + n, 0);
      if (size > now.limit_bytes)
        throw new ApiError(
          413,
          'bad_request',
          `${projectFilesSize(size)} is more than the ${projectFilesSize(now.limit_bytes)} the project's files may take (setting project_files.max_gb)`,
        );

      // Content that occurs twice is sent once: its other places follow when the master has it.
      const first = new Set<string>();
      const again: LocalEntry[] = [];
      const plan = entries.filter((e) => {
        const sha = hashes.get(e);
        if (sha === undefined || !first.has(sha)) {
          if (sha !== undefined) first.add(sha);
          return true;
        }
        again.push(e);
        return false;
      });
      let sentBytes = 0;
      let uploaded = 0;
      for (const list of [plan, again])
        for (let i = 0; i < list.length; i += BATCH) {
          const batch = list.slice(i, i + BATCH);
          const body = {
            entries: batch.map((e): ProjectFileAdd => {
              if (e.type === 'dir') return { path: e.path, type: 'dir' };
              if (e.type === 'symlink') return { path: e.path, type: 'symlink', target: e.target! };
              return { path: e.path, size: e.size, sha256: hashes.get(e)!, executable: e.executable };
            }),
          };
          const { results }: ProjectFilesAdded = await ctx.call('addProjectFiles', { params, body });
          await each(
            results.map((r, n) => ({ r, e: batch[n]! })).filter(({ r }) => r.state === 'upload'),
            PARALLEL,
            async ({ r, e }) => {
              if (r.offset > 0) ctx.err(`${e.path}: going on after ${projectFilesSize(r.offset)}`);
              await send(ctx, base, r.upload_id!, e, r.offset, (n) => {
                sentBytes += n;
                progress(() => `sent ${projectFilesSize(sentBytes)} of up to ${projectFilesSize(size)}`);
              });
              uploaded++;
            },
          );
        }
      const v = await ctx.call('getProjectFiles', { params });
      const { rev, bytes, limit_bytes } = v;
      ctx.print(
        { added: entries.length, files: files.length, uploaded, sent_bytes: sentBytes, rev, bytes, limit_bytes },
        () => [
          `added ${files.length} files (${projectFilesSize(total)}), ${projectFilesSize(sentBytes)} sent; ` +
            `runs see them at ${PROJECT_FILES_PATH}${to ? `/${to}` : ''}`,
        ],
      );
    },
  },
  {
    path: ['files', 'ls'],
    summary: `the project's files (large files outside git, at ${PROJECT_FILES_PATH} in runs), or one folder of them`,
    args: [{ name: 'folder' }],
    options: { project: projectOpt },
    async run(ctx) {
      const dir = (ctx.arg('folder') ?? '').replace(/^\/+|\/+$/g, '');
      const v = await ctx.call('getProjectFiles', { params: { id: ctx.project() }, query: dir ? { dir } : {} });
      ctx.print(v, () => [
        ...v.items.map((i) =>
          line(
            i.type === 'dir' ? `${i.name}/` : i.name,
            i.type === 'symlink' ? `→ ${i.target ?? ''}` : projectFilesSize(i.size),
            i.type === 'dir' && `${i.files} files`,
            i.executable && 'executable',
            i.missing && 'content missing on the master: add it again',
          ),
        ),
        ...(v.truncated ? ['… more than shown'] : []),
        ...(v.items.length === 0 ? ['no files (vibem files add <path>…)'] : []),
      ]);
    },
  },
  {
    path: ['files', 'status'],
    summary: "size and limits of the project's files, the nodes holding a copy and unfinished uploads",
    options: { project: projectOpt },
    async run(ctx) {
      const v = await ctx.call('getProjectFiles', { params: { id: ctx.project() } });
      ctx.print(v, () => [
        ...detail([
          ['files', `${v.files} (${projectFilesSize(v.bytes)}) at ${v.mount} in runs`],
          ['on the master', `${projectFilesSize(v.stored_bytes)} of ${projectFilesSize(v.limit_bytes)} allowed`],
          ['room on its disk', v.available_bytes === null ? 'unknown' : projectFilesSize(v.available_bytes)],
          ['in backups', v.in_backups ? 'yes' : 'no (setting backups.project_files)'],
          ['missing', v.missing ? `${v.missing} files lost their content on the master: add them again` : null],
        ]),
        ...copiesLines(v),
        ...v.uploads.map((u) =>
          line(`unfinished ${u.path}`, `${projectFilesSize(u.offset)} of ${projectFilesSize(u.size)}`, u.updated_at),
        ),
      ]);
    },
  },
  {
    path: ['files', 'rm'],
    summary: "remove a file or folder of the project's files; frees the space on the master and all nodes",
    args: [{ name: 'path', required: true }],
    options: { project: projectOpt },
    write: 'unversioned',
    async run(ctx) {
      const path = (ctx.arg('path') as string).replace(/^\/+|\/+$/g, '');
      const r = await ctx.call('removeProjectFiles', { params: { id: ctx.project() }, query: { path } });
      ctx.print(r, () => [
        `removed ${path} (${r.removed} entries, ${projectFilesSize(r.freed_bytes)} freed); ` +
          'the nodes follow, one in use by a run when that ends',
      ]);
    },
  },
];
