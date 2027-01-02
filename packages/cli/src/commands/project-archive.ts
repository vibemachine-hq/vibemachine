// Project export / import (SPEC §17.16, API.md "Projects"; task VM-23): `vibem project export <slug>` saves the
// archive (gzip-compressed when the file name ends in .gz, the default; `--repos` adds the repos' git history, task
// VM-774), `vibem project import <file>` creates a new project from one on this master. `vibem settings
// export|import` does the same for the master's settings (task VM-1543).
import { PROJECT_ARCHIVE_PARTS, SETTINGS_ARCHIVE_FORMAT, parseArchiveParts } from '@vibem/shared/light';
import type { ProjectArchive, ProjectImportResult, SettingsArchive, SettingsImportResult } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { bytes } from './containers.js';

const GZIP_MAGIC = [0x1f, 0x8b];

/** `name=url` pairs of `--remote`. */
export function parseRemotes(pairs: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i <= 0 || i === p.length - 1) throw new Error(`--remote needs <repo>=<url>, got "${p}"`);
    out[p.slice(0, i)] = p.slice(i + 1);
  }
  return out;
}

/** The archive file's bytes → the archive (gzip or plain JSON). */
export async function readArchive(data: Uint8Array): Promise<ProjectArchive> {
  let text: string;
  if (data[0] === GZIP_MAGIC[0] && data[1] === GZIP_MAGIC[1]) {
    const { gunzipSync } = await import('node:zlib');
    text = gunzipSync(data).toString('utf8');
  } else text = Buffer.from(data).toString('utf8');
  try {
    return JSON.parse(text) as ProjectArchive;
  } catch {
    throw new Error('not a project archive (neither JSON nor gzip-compressed JSON)');
  }
}

/** `provisioned` + history = bundled (task VM-1519); `kept` = connected to its remote. */
function repoAction(x: ProjectImportResult['repos'][number]): string {
  if (x.action === 'provisioned')
    return x.history ? 'bundled (history pushed into a new repo)' : 'provisioned (new repo)';
  if (x.action === 'kept') return 'connected';
  // The global controller's workspace (VM-1542).
  if (x.action === 'internal') {
    return x.history ? "the global controller's workspace (history replaces it)" : "the global controller's workspace";
  }
  if (x.action === 'skipped') return 'not imported (the project keeps its own)';
  return 'connected to the given remote';
}

export function importLines(r: ProjectImportResult): string[] {
  const counts = Object.entries(r.counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  return [
    r.project?.internal
      ? `imported into the global controller (${r.project.slug}, ${r.project.key_prefix})`
      : r.project && r.changes
        ? `imported into ${r.project.slug} (${r.project.key_prefix})`
        : r.project
          ? `imported ${r.project.slug} (${r.project.key_prefix}, ${r.project.status})`
          : 'dry run: nothing created',
    `entities: ${counts || 'none'}`,
    ...(r.parts ? [`parts: ${r.parts.join(', ')}`] : []),
    ...(r.changes
      ? [
          r.changes.config.length ? 'config changes:' : 'config: unchanged',
          ...r.changes.config.map((c) => `  ${c}`),
          ...(r.changes.definition_of_done ? ['definition of done: replaced'] : []),
        ]
      : []),
    ...r.repos.map((x) => `repo ${x.name} (${x.role}): ${repoAction(x)}${x.remote ? ` ${x.remote}` : ''}`),
    ...(r.missing_secret_uses?.length
      ? [
          'missing secrets (add them with vibem secret set or vibem secret import):',
          ...r.missing_secret_uses.map((s) => `  ${s.name}: ${(s.where ?? s.used_as).join(', ')}`),
        ]
      : r.missing_secrets.length
        ? [`missing secrets (add them with vibem secret set): ${r.missing_secrets.join(', ')}`]
        : []),
    ...(r.missing_refs.git_providers?.length
      ? [`missing git providers (integrations): ${r.missing_refs.git_providers.join(', ')}`]
      : []),
    ...(r.missing_refs.mcp_servers.length ? [`missing MCP servers: ${r.missing_refs.mcp_servers.join(', ')}`] : []),
    ...(r.missing_refs.skills.length ? [`missing skills: ${r.missing_refs.skills.join(', ')}`] : []),
    ...r.notes.map((n) => `note: ${n}`),
  ];
}

export const projectArchiveCommands: readonly Command[] = [
  {
    path: ['project', 'export'],
    summary:
      'export a project as an archive (SPEC §17.16): tasks, milestones, memory, prompts with versions, config, skills, MCP, automations, history; secret names only (owner)',
    args: [{ name: 'project', required: true }],
    options: {
      output: {
        type: 'string',
        short: 'o',
        value: '<file>',
        description: 'target file (default <slug>.vibem-project.json.gz; .gz = compressed), - for stdout',
      },
      artifacts: { type: 'boolean', description: 'add the artifact manifest (metadata only)' },
      transcripts: { type: 'boolean', description: 'add the finished runs with their transcripts' },
      repos: {
        type: 'boolean',
        description: 'add the git history (bundles) of the repos the git provider hosts; import pushes it',
      },
      force: { type: 'boolean', description: 'overwrite an existing file' },
      only: {
        type: 'string',
        value: '<parts>',
        description: `only these parts, comma-separated (${PROJECT_ARCHIVE_PARTS.join(', ')}; default all)`,
      },
      skip: { type: 'string', value: '<parts>', description: 'every part but these, comma-separated' },
      'open-tasks': { type: 'boolean', description: 'only the open tasks (not done, verified or cancelled)' },
    },
    async run(ctx) {
      for (const flag of ['only', 'skip'] as const) {
        try {
          parseArchiveParts(ctx.str(flag) ?? '');
        } catch (err) {
          throw new UsageError(`--${flag}: ${(err as Error).message}`, ctx.command);
        }
      }
      const archive = await ctx.call('exportProject', {
        params: { id: ctx.arg('project') as string },
        query: {
          ...(ctx.str('only') ? { only: ctx.str('only') } : {}),
          ...(ctx.str('skip') ? { skip: ctx.str('skip') } : {}),
          ...(ctx.flag('open-tasks') ? { open_tasks: true } : {}),
          ...(ctx.flag('artifacts') ? { artifacts: true } : {}),
          ...(ctx.flag('transcripts') ? { transcripts: true } : {}),
          ...(ctx.flag('repos') ? { repos: true } : {}),
        },
      });
      const target = ctx.str('output') ?? `${archive.source.slug}.vibem-project.json.gz`;
      const json = JSON.stringify(archive);
      if (target === '-') {
        ctx.io.out(json);
        return;
      }
      let data: Uint8Array = Buffer.from(json, 'utf8');
      if (target.endsWith('.gz')) {
        const { gzipSync } = await import('node:zlib');
        data = gzipSync(data);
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
      const counts = Object.entries(archive.counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ');
      ctx.print({ file: target, size: data.byteLength, counts: archive.counts, secrets: archive.secrets }, () => [
        `saved ${target} (${bytes(data.byteLength)})${archive.parts && archive.parts.length < PROJECT_ARCHIVE_PARTS.length ? `: ${archive.parts.join(', ')}` : ''}`,
        `entities: ${counts || 'none'}`,
        ...(archive.secrets.length
          ? [`secrets used (names only, values not exported): ${archive.secrets.map((s) => s.name).join(', ')}`]
          : []),
      ]);
    },
  },
  {
    path: ['project', 'import'],
    summary:
      "import a project archive as a new project (SPEC §17.16): new ids, repos re-linked to this master's git provider; an archive of the global controller's workspace goes into this master's global controller; --dry-run shows the plan (owner)",
    args: [{ name: 'file', required: true }],
    options: {
      name: { type: 'string', value: '<name>', description: 'project name (default: the archived one)' },
      'key-prefix': {
        type: 'string',
        value: '<PREFIX>',
        description: 'task key prefix (default: the archived one when free)',
      },
      'git-provider': {
        type: 'string',
        value: '<name>',
        description: 'git host of its repos (vibem integration ls --kind git)',
      },
      remote: {
        type: 'string',
        value: '<repo>=<url>',
        multiple: true,
        description: 'link a repo to this remote instead of provisioning it (repeatable)',
      },
      'dry-run': { type: 'boolean', description: 'only check the archive and show the plan' },
      into: {
        type: 'string',
        value: '<project>',
        description:
          'into this existing project: config merged, rows it has (same name, key or title) kept, the rest added',
      },
      settings: {
        type: 'string',
        value: 'merge|replace',
        description: 'with --into: merge the archived config into the project’s (default) or replace it',
      },
    },
    async run(ctx) {
      const file = ctx.arg('file') as string;
      if (!ctx.io.readBytes) throw new UsageError('this CLI build cannot read binary files', ctx.command);
      const data = file === '-' ? Buffer.from(await ctx.io.readStdin(), 'utf8') : await ctx.io.readBytes(file);
      let archive: ProjectArchive;
      let remotes: Record<string, string>;
      try {
        archive = await readArchive(data);
        remotes = parseRemotes(ctx.strs('remote'));
      } catch (err) {
        throw new UsageError((err as Error).message, ctx.command);
      }
      const settings = ctx.str('settings');
      if (settings !== undefined && settings !== 'merge' && settings !== 'replace') {
        throw new UsageError('--settings is merge or replace', ctx.command);
      }
      if (settings && !ctx.str('into')) throw new UsageError('--settings needs --into', ctx.command);
      const result = await ctx.call('importProject', {
        body: {
          archive,
          ...(ctx.str('into') ? { into: ctx.str('into') } : {}),
          ...(settings ? { settings } : {}),
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(ctx.str('key-prefix') ? { key_prefix: ctx.str('key-prefix') } : {}),
          ...(ctx.str('git-provider') ? { git_provider: ctx.str('git-provider') } : {}),
          ...(Object.keys(remotes).length ? { remotes } : {}),
          ...(ctx.flag('dry-run') ? { dry_run: true } : {}),
        },
      });
      ctx.print(result, () => importLines(result));
    },
  },
  {
    path: ['settings', 'export'],
    summary:
      "export the master's settings for a new install (SPEC §17.16.1): global config, integrations, global prompts, skills, MCP servers, automations, schedules, pipelines, node settings; secret names only (owner)",
    options: {
      output: {
        type: 'string',
        short: 'o',
        value: '<file>',
        description: 'target file (default vibemachine.vibem-settings.json; - for stdout)',
      },
      force: { type: 'boolean', description: 'overwrite an existing file' },
    },
    async run(ctx) {
      const archive = await ctx.call('exportSettings', {});
      const target = ctx.str('output') ?? 'vibemachine.vibem-settings.json';
      const json = JSON.stringify(archive, null, 2);
      if (target === '-') {
        ctx.io.out(json);
        return;
      }
      if (!ctx.io.writeBytes) throw new UsageError('this CLI build cannot write files', ctx.command);
      try {
        await ctx.io.writeBytes(target, Buffer.from(json, 'utf8'), { overwrite: ctx.flag('force') });
      } catch (err) {
        if (/EEXIST/.test((err as Error).message)) {
          throw new UsageError(`${target} exists: pass --force or -o <file>`, ctx.command);
        }
        throw err;
      }
      const counts = Object.entries(archive.counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ');
      ctx.print({ file: target, counts: archive.counts, secrets: archive.secrets }, () => [
        `saved ${target}`,
        `entities: ${counts || 'none'}`,
        ...(archive.secrets.length
          ? [`secrets used (names only): ${archive.secrets.map((s) => s.name).join(', ')}`]
          : []),
      ]);
    },
  },
  {
    path: ['settings', 'import'],
    summary:
      'import a settings archive (SPEC §17.16.1): creates what this master lacks, keeps what it has; import the secrets file first; --dry-run shows the plan (owner)',
    args: [{ name: 'file', required: true }],
    options: { 'dry-run': { type: 'boolean', description: 'only show what would change' } },
    async run(ctx) {
      const file = ctx.arg('file') as string;
      if (!ctx.io.readBytes) throw new UsageError('this CLI build cannot read binary files', ctx.command);
      const data = file === '-' ? Buffer.from(await ctx.io.readStdin(), 'utf8') : await ctx.io.readBytes(file);
      let archive: SettingsArchive;
      try {
        archive = (await readArchive(data)) as unknown as SettingsArchive;
      } catch (err) {
        throw new UsageError((err as Error).message.replace('project archive', 'settings archive'), ctx.command);
      }
      if ((archive as { format?: string }).format !== SETTINGS_ARCHIVE_FORMAT) {
        throw new UsageError(`${file} is not a settings archive (vibem settings export)`, ctx.command);
      }
      const result = await ctx.call('importSettings', {
        body: { archive, ...(ctx.flag('dry-run') ? { dry_run: true } : {}) },
      });
      ctx.print(result, () => settingsLines(result));
    },
  },
];

/** `vibem settings import` in words. */
export function settingsLines(r: SettingsImportResult): string[] {
  return [
    r.dry_run ? 'dry run: nothing changed' : 'settings imported',
    ...(r.config.length ? ['config changes:', ...r.config.map((c) => `  ${c}`)] : ['config: unchanged']),
    ...r.items.map(
      (i) => `${i.entity} ${i.name}: ${i.action}${i.disabled ? ' (disabled)' : ''}${i.reason ? ` — ${i.reason}` : ''}`,
    ),
    ...(r.missing_secrets.length
      ? [`missing secrets (import the secrets file first): ${r.missing_secrets.join(', ')}`]
      : []),
    ...r.notes.map((n) => `note: ${n}`),
  ];
}
