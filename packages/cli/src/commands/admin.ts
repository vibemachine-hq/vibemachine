// Project, repo, config, token and secret commands (task 194, API.md "Projects", "Global").
import type {
  ConfigDocument,
  DangerState,
  PausePoint,
  Project,
  Repo,
  RepoAccessResult,
  SecretInput,
  SshKeyGenerated,
} from '@vibem/shared';
import {
  ApiError,
  configKeysAt,
  configShapeAt,
  deployKeyPage,
  EXPLICIT_NULL,
  genericRemoteInfo,
  integrationAlias,
  isSshRemoteUrl,
  overrideAtPath,
  repoSshKeyName,
} from '@vibem/shared/light';
import { readAttachments } from '../attachments.js';
import { attachmentUploader } from '../raw.js';
import { UsageError, type Command } from '../command.js';
import { closest, didYouMean } from '../suggest.js';
import { rawValue, type Context } from '../context.js';
import { detail, line, oneLine, permissionLines } from '../output.js';
import { loadProjectSlugs, scopeLabel, scopeProject } from './slugs.js';
import { basename, resolve } from 'node:path';

/** `workshop` marks chat-first projects (SPEC §17.34); products print no kind (older masters send none). */
const kindTag = (p: Project) => (p.kind === 'workshop' ? 'workshop' : '');
const projectLine = (p: Project) =>
  line(p.slug, p.key_prefix, p.status, `P${p.priority}`, kindTag(p), oneLine(p.name, 60));
const projectDetail = (p: Project) =>
  detail([
    ['project', `${p.name} (${p.slug})`],
    ['id', p.id],
    ['status', p.status],
    ['kind', p.kind ?? 'product'],
    ...(p.dormant_since ? [['dormant since', p.dormant_since] as [string, unknown]] : []),
    ['key prefix', p.key_prefix],
    ['priority', p.priority],
    ['version', p.version],
    ['description', p.description],
    ['definition of done', (p as { definition_of_done?: string }).definition_of_done],
    ['git provider', p.git_provider ?? '—'],
  ]);
/** A live (not archived) project with this name, compared case-insensitively; undefined when none or not listable. */
async function sameNameProject(ctx: Context, name: string): Promise<Project | undefined> {
  const wanted = name.trim().toLowerCase();
  try {
    const page = await ctx.call('listProjects', { query: { limit: 500 } as never });
    return (page.items as Project[]).find((p) => p.status !== 'archived' && p.name.trim().toLowerCase() === wanted);
  } catch {
    return undefined; // a scoped token may not list projects; the master still creates a unique slug
  }
}
const providerCaps = (c: Record<string, boolean>) =>
  Object.entries(c)
    .filter(([, on]) => on)
    .map(([k]) => k.replace(/_/g, '-'))
    .join(',') || 'remotes only';
const repoLine = (r: Repo) =>
  line(
    r.name,
    r.role,
    r.path,
    r.default_branch,
    r.readonly && 'readonly',
    r.remote ? oneLine(r.remote, 80) : '(no remote)',
  );
const repoDetail = (r: Repo) =>
  detail([
    ['repo', `${r.name} (${r.role})`],
    ['id', r.id],
    ['path', r.path],
    ['remote', r.remote],
    ['default branch', r.default_branch],
    ['merge to', r.merge_to],
    ['integration', r.integration === 'pull_request' ? 'pull request' : 'direct merge'],
    ['issue sync', r.issue_sync ? 'on' : ''],
    ['credential', r.credential ? `vault ${r.credential}` : ''],
    // A remote without a provider integration (VM-833): how it authenticates and what it does not get.
    ...((): [string, string][] => {
      const g = genericRemoteInfo(r);
      return g
        ? [
            ['generic remote', g.auth],
            ['missing', g.missing.join(', ')],
          ]
        : [];
    })(),
    [
      'mirrors',
      r.mirrors.map(
        (m) => `${m.name} ${m.url}${m.credential ? ` (vault ${m.credential})` : ''}${m.auto ? ' auto' : ''}`,
      ),
    ],
    ['agent branches', r.agent_branch_pattern],
    ['readonly', r.readonly ? 'yes' : ''],
    ['push allow', r.push_allow],
    ['push deny', r.push_deny],
    ['version', r.version],
  ]);

/** `--name x` style options that map 1:1 onto body fields (only the given ones are sent). */
function pick(ctx: Context, fields: Record<string, 'string' | 'int' | 'bool' | 'list'>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [field, kind] of Object.entries(fields)) {
    const flag = field.replace(/_/g, '-');
    if (kind === 'bool') {
      if (ctx.flag(flag)) body[field] = true;
      if (ctx.flag(`no-${flag}`)) body[field] = false;
    } else if (kind === 'list') {
      const values = ctx.strs(flag);
      if (values.length > 0)
        body[field] = values
          .flatMap((v) => v.split(','))
          .map((v) => v.trim())
          .filter(Boolean);
    } else {
      const v = ctx.str(flag);
      if (v === undefined) continue;
      body[field] = kind === 'int' ? ctx.int(flag) : v;
    }
  }
  return body;
}

/** `-` reads stdin, `@file` reads a file, anything else is the text itself. */
async function textArg(ctx: Context, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (value === '-') return (await ctx.io.readStdin()).replace(/\r?\n$/, '');
  if (value.startsWith('@')) return ctx.io.readFile(value.slice(1));
  return value;
}

/** `--token`: a secret value pasted in place (task VM-65); `-` reads stdin, `@file` a file. */
const tokenOpt = {
  type: 'string',
  value: '<-|@file>',
  description: 'admin token read from stdin (-) or a file (@path), stored in the vault for you',
} as const;

/** `--token` (a value) or `--token-secret` (a vault secret name) as a `SecretInput`; both = usage error. */
async function tokenInput(ctx: Context): Promise<SecretInput | undefined> {
  const secret = ctx.str('token-secret');
  const raw = ctx.str('token');
  if (secret && raw !== undefined) throw new UsageError('give --token or --token-secret, not both', ctx.command);
  if (secret) return secret;
  // Like `secret set`: never a value on the command line (shell history, `ps`).
  if (raw !== undefined && raw !== '-' && !raw.startsWith('@')) {
    throw new UsageError('--token takes - (stdin) or @file, never the value itself', ctx.command);
  }
  const value = (await textArg(ctx, raw))?.trim();
  if (raw !== undefined && !value) throw new UsageError('--token is empty', ctx.command);
  return value ? { value } : undefined;
}

/** `--credential-value -|@file`: a repo credential pasted in place, stored in the vault for you (task VM-68). */
const credentialValueOpt = {
  type: 'string',
  value: '<-|@file>',
  description:
    'remote credential (https: user:password or token; ssh: a private key) from stdin (-) or a file, stored in the vault for you',
} as const;

const generateKeyOpt = {
  type: 'boolean',
  description:
    'ssh remotes: generate an ed25519 key pair for the repo (private key in the vault, prints the public key to add on the remote as a deploy key)',
} as const;

/**
 * The SSH key of a repo with an ssh remote (VM-2176): `--generate-key` generates one; with no key given on a terminal
 * the CLI asks — generate, an existing vault secret, a private key file, or none (the project deploy key). Scripts and
 * sessions are never asked: the master's `ssh_key_missing` warning says what to do.
 */
async function sshKeyFor(
  ctx: Context,
  remote: string | undefined,
  repo: string,
  given: boolean,
): Promise<{ credential?: SecretInput; generated?: SshKeyGenerated }> {
  const ssh = remote !== undefined && isSshRemoteUrl(remote);
  const generate = async () => ({
    generated: (await ctx.call('generateSshKey', {
      body: { name: repoSshKeyName(ctx.project(), repo) },
    })) as SshKeyGenerated,
  });
  if (ctx.flag('generate-key')) {
    if (!ssh) throw new UsageError('--generate-key needs an ssh remote (ssh://… or user@host:path)', ctx.command);
    if (given) throw new UsageError('give --generate-key or a credential, not both', ctx.command);
    return generate();
  }
  if (!ssh || given || !ctx.io.prompt || ctx.json) return {};
  ctx.io.err(`${remote} is an ssh remote and no key was given (without one, runs use the project deploy key).`);
  const answer = (await ctx.io.prompt('SSH key: [g]enerate a key pair, [e]xisting vault secret, [f]ile, [n]one? [g] '))
    .trim()
    .toLowerCase();
  switch (answer[0] ?? 'g') {
    case 'g':
      return generate();
    case 'e': {
      const name = (await ctx.io.prompt('Vault secret with the private key: ')).trim();
      if (!name) throw new UsageError('no secret name given', ctx.command);
      return { credential: name };
    }
    case 'f': {
      const path = (await ctx.io.prompt('Private key file: ')).trim().replace(/^~(?=\/)/, ctx.io.env.HOME ?? '~');
      const value = (await ctx.io.readFile(path)).trim();
      if (!value) throw new UsageError(`${path} is empty`, ctx.command);
      return { credential: { value } };
    }
    case 'n':
      return {};
    default:
      throw new UsageError(`unknown answer ${answer}: g, e, f or n`, ctx.command);
  }
}

/** `vibem repo test` as lines: ok or the error, the key used, an untrusted host's fingerprints and how to accept. */
function accessLines(r: RepoAccessResult, repo: string): string[] {
  const listed = `${r.remote} lists ${r.heads} branch${r.heads === 1 ? '' : 'es'}`;
  const out = [r.error ? `failed: ${r.error.message}` : r.ok ? `ok: ${listed}` : `failed: read ok (${listed})`];
  // Push rights and merge_to protection (VM-2184).
  if (r.write) out.push(`push: ${r.write.message}`);
  if (r.protection) out.push(`${r.protection.branch} on ${r.protection.provider}: ${r.protection.message}`);
  if (r.key) {
    out.push(`key: ${r.key.secret ?? 'the project deploy key'}${r.key.fingerprint ? ` (${r.key.fingerprint})` : ''}`);
    if ((r.error || r.write?.state === 'refused') && r.key.public_key) out.push(`public key: ${r.key.public_key}`);
  }
  if (r.host_key) {
    out.push(
      `host ${r.host_key.host} ${r.host_key.state === 'unknown' ? 'is not trusted yet' : 'changed its key'}; it offers:`,
      ...r.host_key.fingerprints.map((f) => `  ${f}`),
      `check the fingerprint with the server's owner, then: vibem repo test ${repo} --accept-host-key <fingerprint>`,
    );
  }
  return out;
}

/** What to do with a generated key: the public key and where it goes. */
function generatedKeyLines(g: SshKeyGenerated, remote: string): string[] {
  const page = deployKeyPage(remote);
  return [
    `SSH key ${g.name} generated (${g.fingerprint}). Add this public key on the remote as a deploy key with write access (for pushes)${page ? `: ${page.url}` : ''}`,
    g.public_key,
  ];
}

const mirrorCredentialOpts = {
  credential: { type: 'string', value: '<secret>', description: 'vault secret with the mirror credential' },
  'credential-value': {
    ...credentialValueOpt,
    description: 'mirror credential (user:password or token) from stdin (-) or a file, stored in the vault for you',
  },
} as const;

async function credentialValue(ctx: Context): Promise<{ value: string } | undefined> {
  const raw = ctx.str('credential-value');
  if (raw === undefined) return undefined;
  if (ctx.str('credential')) throw new UsageError('give --credential or --credential-value, not both', ctx.command);
  if (raw !== '-' && !raw.startsWith('@')) {
    throw new UsageError('--credential-value takes - (stdin) or @file, never the value itself', ctx.command);
  }
  const value = (await textArg(ctx, raw))?.trim();
  if (!value) throw new UsageError('--credential-value is empty', ctx.command);
  return { value };
}

const projectOpt = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
} as const;

const projectActions = (['pause', 'resume', 'archive', 'done'] as const).map((action): Command => ({
  path: ['project', action],
  summary:
    action === 'pause'
      ? 'pause the project (no automatic run starts); --after-cycle: take no new tasks, let the work in flight merge ' +
        'and get tested, then pause'
      : action === 'resume'
        ? 'resume the project, or cancel its pause after cycle while it drains'
        : `${action === 'done' ? 'mark the project done' : `${action} the project`}`,
  args: [{ name: 'project' }],
  options:
    action === 'pause'
      ? {
          project: projectOpt,
          'after-cycle': {
            type: 'boolean',
            description: 'pause after the cycle: no new tasks, active runs finish, their work is merged and tested',
          },
          fixups: {
            type: 'string',
            value: '<leave|include>',
            description:
              'with --after-cycle: fix-ups test runs send back stay ready (leave, default) or count (include)',
          },
        }
      : { project: projectOpt },
  write: true,
  async run(ctx) {
    const id = ctx.arg('project') ?? ctx.project();
    // Pause after cycle (VM-945): a pause point of kind cycle; the project drains, then pauses.
    if (action === 'pause' && ctx.flag('after-cycle')) {
      const pt = await ctx.call('createPausePoint', { params: { id }, body: { after_cycle: true, ...fixupsOpt(ctx) } });
      ctx.print(pt, () => drainLines(pt));
      return;
    }
    if (action === 'pause' && ctx.str('fixups') !== undefined) {
      throw new UsageError('--fixups belongs to --after-cycle', ctx.command);
    }
    const op = (
      { pause: 'pauseProject', resume: 'resumeProject', archive: 'archiveProject', done: 'completeProject' } as const
    )[action];
    const p = await ctx.call(op, { params: { id } });
    ctx.print(p, () => [projectLine(p)]);
  },
}));

/** `--fixups leave|include` of a pause after cycle (VM-945). */
export function fixupsOpt(ctx: Context): { fixups?: 'leave' | 'include' } {
  const v = ctx.str('fixups');
  if (v === undefined) return {};
  if (v !== 'leave' && v !== 'include') throw new UsageError('--fixups leave|include', ctx.command);
  return { fixups: v };
}

/** What a pause after cycle answered (VM-945): draining with what it waits for, or paused at once. */
export function drainLines(p: PausePoint): string[] {
  if (p.fired_at !== null) return [`nothing in flight: the project is paused (${p.label})`];
  const waiting = p.waiting ?? [];
  return [
    `draining ${p.label}: no new tasks; the project pauses when the cycle ends (cancel: vibem project resume)`,
    ...(waiting.length ? ['waits for:', ...waiting.map((w) => `  ${w}`)] : []),
  ];
}

/** Delete project with a trash (decision 65, task 452). */
const projectTrash: Command[] = [
  {
    path: ['project', 'rm'],
    summary:
      'move a project to the trash (restorable for trash.retention_days, then purged); without --confirm-name only shows the deletion plan',
    args: [{ name: 'project' }],
    options: {
      project: projectOpt,
      'confirm-name': {
        type: 'string',
        value: '<slug|name>',
        description: 'type the project slug or name to delete it',
      },
      'keep-repo': {
        type: 'string',
        multiple: true,
        value: '<repo>',
        description: 'keep this VibeMachine-created repo on the git provider (repeatable)',
      },
    },
    write: true,
    async run(ctx) {
      const id = ctx.arg('project') ?? ctx.project();
      const keep = ctx.strs('keep-repo');
      const typed = ctx.str('confirm-name');
      if (!typed) {
        const plan = await ctx.call('getDeletionPlan', {
          params: { id },
          query: keep.length ? { keep_repos: keep.join(',') } : {},
        });
        ctx.print(plan, () => [
          `Deleting ${plan.name} (${plan.slug}) moves it to the trash for ${plan.retention_days} days, then removes:`,
          ...plan.repos.map((r) =>
            line(
              `  repo ${r.name}`,
              r.action === 'delete'
                ? `deleted on the git provider (${r.provider_repo})`
                : r.action === 'keep'
                  ? `kept on the git provider (${r.provider_repo})`
                  : 'external remote — unlinked, not deleted',
            ),
          ),
          `  database: ${Object.entries(plan.db)
            .map(([k, v]) => `${v} ${k}`)
            .join(', ')}`,
          ...(plan.secrets.length ? [`  secrets: ${plan.secrets.join(', ')}`] : []),
          `  node data: ${plan.node_data.join(', ')}`,
          ...(plan.live_runs ? [`  ${plan.live_runs} live run(s) must end first`] : []),
          `Confirm with: vibem project rm ${plan.slug} --confirm-name ${plan.slug}${keep.map((k) => ` --keep-repo ${k}`).join('')}`,
        ]);
        return;
      }
      const p = await ctx.call('deleteProject', {
        params: { id },
        body: { confirm: typed, ...(keep.length ? { keep_repos: keep } : {}) },
      });
      ctx.print(p, () => [`${p.slug} is in the trash until ${p.purge_at ?? '?'} (vibem project restore ${p.slug})`]);
    },
  },
  {
    path: ['project', 'restore'],
    summary: 'restore a project from the trash',
    args: [{ name: 'project', required: true }],
    write: true,
    async run(ctx) {
      const p = await ctx.call('restoreProject', { params: { id: ctx.arg('project')! } });
      ctx.print(p, () => [projectLine(p)]);
    },
  },
  {
    path: ['project', 'purge'],
    summary: 'purge a project in the trash now (no restore afterwards)',
    args: [{ name: 'project', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('purgeProject', { params: { id: ctx.arg('project')! } });
      ctx.print(res, () => [`purge job ${res.job_id} queued (vibem job show ${res.job_id})`]);
    },
  },
];

function configLines(doc: ConfigDocument, ctx: Context): string[] {
  if (ctx.flag('explain') && doc.explain) {
    return doc.explain.map((e) =>
      line(
        e.path,
        JSON.stringify(e.value),
        e.source,
        e.overridden.length
          ? `(overrides ${e.overridden.map((o) => `${o.source}=${JSON.stringify(o.value)}`).join(', ')})`
          : '',
      ),
    );
  }
  const data = ctx.flag('effective') && doc.effective ? doc.effective : doc.data;
  const out: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
    } else if (path !== '') {
      out.push(`${path} = ${JSON.stringify(value)}`);
    }
  };
  walk(data, '');
  if (out.length === 0) out.push(`(no ${doc.layer} overrides)`);
  return out;
}

/**
 * A `config get <path>` the config schema knows (VM-1422): an unknown path is a usage error naming the closest keys
 * at its deepest known parent. Checked against the zod-free key tree (VM-1464: the CLI bundle must not load zod).
 */
function configKeyCheck(path: string, ctx: Context): void {
  if (configShapeAt(path)) return;
  const parts = path.split('.');
  let known = 0;
  while (known < parts.length && configShapeAt(parts.slice(0, known + 1).join('.'))) known++;
  const parent = parts.slice(0, known).join('.');
  const near = closest(parts[known]!, configKeysAt(parent)).map((k) => (parent ? `${parent}.${k}` : k));
  throw new UsageError(`unknown config key ${path}${didYouMean(near)}`, ctx.command);
}

/**
 * The defaults of a config document's `explain` (VM-1464): every leaf's `default` layer value as one object, so a
 * path below a leaf (a record entry) resolves too.
 */
function explainDefaults(doc: ConfigDocument): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of doc.explain ?? []) {
    const value = e.source === 'default' ? e.value : e.overridden.find((o) => o.source === 'default')?.value;
    if (value === undefined) continue;
    const parts = e.path.split('.');
    let cur = out;
    for (const part of parts.slice(0, -1)) {
      if (cur[part] === null || typeof cur[part] !== 'object') cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]!] = value;
  }
  return out;
}

/** The value at a dotted path of a config object; undefined when a segment is missing. */
function valueAtPath(data: unknown, path: string): unknown {
  let cur = data;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const configScope = {
  global: { type: 'boolean', description: 'the global layer instead of a project' },
  project: projectOpt,
} as const;

const DANGER_SWITCH_NAMES = ['allow_approvals', 'allow_security_changes', 'allow_all'] as const;

function dangerSwitchArg(ctx: Context): (typeof DANGER_SWITCH_NAMES)[number] {
  const sw = ctx.arg('switch') as string;
  const found = DANGER_SWITCH_NAMES.find((n) => n === sw);
  if (!found) throw new UsageError(`unknown switch ${sw}: ${DANGER_SWITCH_NAMES.join(' | ')}`, ctx.command);
  return found;
}

function dangerLines(st: DangerState): string[] {
  if (st.active.length === 0) return ['no danger switch is on'];
  return st.active.map((a) =>
    line(
      'DANGER',
      a.switch,
      a.project_name ? `project ${a.project_name}` : 'global',
      a.until ? `until ${a.until}` : 'until turned off',
      ...(a.switch === 'danger_mode' ? [a.node ? `node ${a.node.name}` : "the master's host"] : []),
    ),
  );
}

/** `2h`, `90m`, `1h30m`, `45` (minutes) → minutes; null when unparsable (task VM-471). */
export function parseDuration(text: string): number | null {
  const t = text.trim().toLowerCase();
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?$/.exec(t);
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

async function patchConfig(ctx: Context, patch: Record<string, unknown>): Promise<void> {
  // `--force` saves run limits no online node fits (task VM-117); the answer carries the warning.
  const query = ctx.flag('force') ? { query: { force: true } } : {};
  // A write never falls back to the global layer: name both ways (task VM-854).
  if (!ctx.flag('global') && (ctx.str('project') ?? ctx.settings.project) === undefined) {
    throw new UsageError('no project: pass --project <slug>, or --global for the global layer', ctx.command);
  }
  const doc = ctx.flag('global')
    ? await ctx.call('patchConfig', { body: patch, ...query } as never)
    : await ctx.call('patchProjectConfig', { params: { id: ctx.project() }, body: patch, ...query } as never);
  for (const w of doc.warnings ?? []) ctx.io.err(`warning: ${w}`);
  for (const line of deprecatedLines(doc)) ctx.io.err(line);
  ctx.print(doc, () => [`${doc.layer} config v${doc.version}`, ...configLines(doc, ctx)]);
}

/** Retired keys a patch named (VM-1601): applied as their mapping for one release; each with what to use now. */
export function deprecatedLines(doc: Pick<ConfigDocument, 'deprecated'>): string[] {
  return (doc.deprecated ?? []).map((d) => `deprecated: ${d.note}${d.use ? ` — use ${d.use}` : ''}`);
}

/**
 * `true`, `5`, `null`, `["a"]` are JSON; anything else (or with --string) is a string. `null` is stored as an explicit
 * null (turns e.g. quiet hours off, task 463); `vibem config unset` removes the override instead.
 */
function configValue(raw: string, asString: boolean): unknown {
  if (asString) return raw;
  try {
    const v = JSON.parse(raw) as unknown;
    return v === null ? EXPLICIT_NULL : v;
  } catch {
    return raw;
  }
}

export const adminCommands: Command[] = [
  // ── Projects ────────────────────────────────────────────────────────────
  {
    path: ['project', 'ls'],
    summary: 'list projects',
    list: true,
    async run(ctx) {
      await ctx.list((query) => ctx.call('listProjects', { query: query as never }), projectLine);
    },
  },
  {
    path: ['project', 'show'],
    summary: 'show a project',
    args: [{ name: 'project' }],
    options: { project: projectOpt },
    async run(ctx) {
      const p = await ctx.call('getProject', { params: { id: ctx.arg('project') ?? ctx.project() } });
      // Missing secrets hold its runs (VM-1517); an older master has no such route.
      const needs = await ctx.call('getProjectSecretNeeds', { params: { id: p.id } }).catch(() => null);
      ctx.print(p, () => [
        ...projectDetail(p),
        ...(needs?.missing.length
          ? [
              'needs secrets (runs held until added):',
              ...needs.missing.map(
                (m) => `  ${m.kind === 'git_provider' ? 'git provider ' : ''}${m.name}: ${m.where.join(', ')}`,
              ),
            ]
          : []),
      ]);
    },
  },
  {
    path: ['project', 'new'],
    summary: 'create a project (repos are provisioned in the git provider)',
    args: [{ name: 'name', required: true }],
    options: {
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'description' },
      template: {
        type: 'string',
        value: '<name>',
        description: 'project template (vibem template ls; default generic): workspace files, settings, milestones, …',
      },
      'key-prefix': { type: 'string', value: '<KEY>', description: 'task key prefix (derived from the name)' },
      'git-provider': {
        type: 'string',
        value: '<name>',
        description: 'git provider hosting its repos (owner; default: the default provider, vibem git provider ls)',
      },
      workshop: { type: 'boolean', description: 'a chat-first workshop without the autonomous loop (SPEC §17.34)' },
      chat: {
        type: 'string',
        value: '<text|-|@file>',
        description: 'open the first chat with this message right after creating it (quick create)',
      },
      attach: {
        type: 'string',
        multiple: true,
        value: '<file>',
        description: 'attach a file to the first chat message (with --chat; repeatable)',
      },
    },
    async run(ctx) {
      const description = await textArg(ctx, ctx.str('description'));
      const message = await textArg(ctx, ctx.str('chat'));
      if (message !== undefined && !message.trim()) throw new UsageError('--chat needs a message', ctx.command);
      const files = ctx.strs('attach');
      if (files.length && message === undefined) throw new UsageError('--attach needs --chat', ctx.command);
      // Read before anything is created: a missing file must not leave a project behind.
      const attachments = files.length ? await readAttachments(ctx.io, files, attachmentUploader(ctx)) : [];
      const name = ctx.arg('name') as string;
      // Quick create is retried after a failed first chat (task 444): reuse the hint instead of piling up `-2` copies.
      if (message !== undefined) {
        const twin = await sameNameProject(ctx, name);
        if (twin) {
          throw new Error(
            `project "${twin.name}" already exists (${twin.slug}) — open a chat in it: vibem chat new -p ${twin.slug} "<text>"`,
          );
        }
      }
      const p = await ctx.call('createProject', {
        body: {
          name,
          ...(description !== undefined ? { description } : {}),
          ...(ctx.flag('workshop') ? { kind: 'workshop' as const } : {}),
          ...pick(ctx, { template: 'string', key_prefix: 'string', git_provider: 'string' }),
        },
      });
      if (message === undefined) {
        ctx.print(p, () => [`created ${projectLine(p)}`]);
        return;
      }
      let chat;
      try {
        chat = await ctx.call('startChat', {
          params: { id: p.id },
          body: { text: message, ...(attachments.length ? { attachments } : {}) },
        });
      } catch (err) {
        // The project stays (API.md): say so, and how to retry the chat without creating it again.
        ctx.io.err(`created ${projectLine(p)}`);
        ctx.io.err(`vibem: its first chat did not start — retry: vibem chat new -p ${p.slug} "<text>"`);
        throw err;
      }
      ctx.print({ project: p, chat }, () => [
        `created ${projectLine(p)}`,
        `chat ${chat.id} ${chat.status} — vibem run say ${chat.id} <text> · vibem run stop ${chat.id}`,
      ]);
    },
  },
  {
    path: ['project', 'import-folder'],
    summary:
      'import a plain folder as a new workshop (SPEC §17.34): .gitignore applies, big and secret-looking files are skipped, the folder is never changed; --dry-run lists what would be imported',
    args: [{ name: 'folder', required: true }],
    options: {
      name: { type: 'string', value: '<name>', description: 'workshop name (default: the folder name)' },
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'description' },
      'max-file-mb': { type: 'string', value: '<n>', description: 'skip files larger than this (default 10)' },
      'dry-run': { type: 'boolean', description: 'only list what would be imported and skipped' },
      'git-provider': { type: 'string', value: '<name>', description: 'git provider hosting its repos (owner)' },
    },
    async run(ctx) {
      const folder = resolve(ctx.arg('folder') as string);
      const maxRaw = ctx.str('max-file-mb') ?? '10';
      const maxFileMb = Number(maxRaw);
      if (!Number.isFinite(maxFileMb) || maxFileMb <= 0 || maxFileMb > 100) {
        throw new UsageError('--max-file-mb must be a number from 0 to 100', ctx.command);
      }
      // Loaded on use: git/child_process stay out of every other command's start-up (perf budget cli_cold_ms).
      const { commitAndPush, disposePlan, planImport, summaryOf } = await import('../import-folder.js');
      const plan = await planImport(folder, { maxFileMb }).catch((err: unknown) => {
        throw new UsageError((err as Error).message, ctx.command);
      });
      try {
        const report = () => [
          `${plan.included.length} files, ${(plan.bytes / 1048576).toFixed(1)} MB to import from ${folder}`,
          ...(plan.skipped.length ? [`skipped ${plan.skipped.length}:`] : []),
          ...plan.skipped.map((x) => `  ${x.path}  ${x.reason}`),
        ];
        if (ctx.flag('dry-run')) {
          ctx.print(
            { folder, files: plan.included.length, bytes: plan.bytes, included: plan.included, skipped: plan.skipped },
            report,
          );
          return;
        }
        if (plan.included.length === 0) throw new Error(`nothing to import in ${folder}`);
        const description = await textArg(ctx, ctx.str('description'));
        const name = ctx.str('name') ?? (basename(folder) || 'Imported folder');
        const p = await ctx.call('createProject', {
          body: {
            name,
            kind: 'workshop',
            description: description ?? `Imported from the folder ${basename(folder)}.`,
            ...pick(ctx, { git_provider: 'string' }),
          },
        });
        const workspace = (await ctx.call('listRepos', { params: { id: p.id } })).items.find(
          (r) => r.role === 'workspace',
        );
        if (!workspace) throw new Error(`workshop ${p.slug} has no workspace repo`);
        const params = { id: p.id, repo: workspace.name };
        const token = await ctx.call('createRepoPushToken', { params });
        let merged;
        try {
          await commitAndPush(
            plan,
            {
              remote: token.remote,
              username: token.username,
              token: token.token,
              base: token.branch,
              branch: token.push_branch,
              ...(token.identity ? { identity: token.identity } : {}),
            },
            `Import ${basename(folder)} (${plan.included.length} files)`,
          );
          merged = await ctx.call('deleteRepoPushToken', { params, query: { merge: token.push_branch } });
        } catch (err) {
          await ctx.call('deleteRepoPushToken', { params }).catch(() => undefined);
          ctx.io.err(`created ${projectLine(p)}`);
          throw err;
        }
        const status = merged.merge?.status ?? 'unknown';
        if (!['fast_forward', 'merged'].includes(status)) {
          throw new Error(`created ${p.slug}, but merging ${token.push_branch} into ${token.branch} said: ${status}`);
        }
        await ctx.call('createMemory', {
          params: { id: p.id },
          body: {
            kind: 'state',
            title: `Imported folder ${basename(folder)}`,
            body: await summaryOf(plan),
            tags: ['import'],
          },
        });
        ctx.print({ project: p, files: plan.included.length, bytes: plan.bytes, skipped: plan.skipped }, () => [
          `created ${projectLine(p)}`,
          ...report(),
          `next: vibem chat new -p ${p.slug} "<what to do>"`,
        ]);
      } finally {
        await disposePlan(plan);
      }
    },
  },
  {
    path: ['project', 'set'],
    summary: 'change name, description, priority or definition of done',
    args: [{ name: 'project' }],
    write: true,
    options: {
      project: projectOpt,
      name: { type: 'string', value: '<name>', description: 'new name' },
      description: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'description' },
      priority: { type: 'string', value: '<n>', description: 'priority' },
      dod: { type: 'string', value: '<text|-|@file>', description: 'definition of done' },
    },
    async run(ctx) {
      const body: Record<string, unknown> = pick(ctx, { name: 'string', priority: 'int' });
      const description = await textArg(ctx, ctx.str('description'));
      if (description !== undefined) body.description = description;
      const dod = await textArg(ctx, ctx.str('dod'));
      if (dod !== undefined) body.definition_of_done = dod;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const p = await ctx.call('updateProject', { params: { id: ctx.arg('project') ?? ctx.project() }, body });
      ctx.print(p, () => [projectLine(p)]);
    },
  },
  ...projectActions,
  ...projectTrash,
  {
    path: ['project', 'move-git'],
    summary:
      'switch a project to another git provider after its repos were moved there by hand (owner, VM-1355): push each repo to the new provider and point its remote there first (vibem repo set <repo> --remote …); --dry-run shows what it would do',
    args: [{ name: 'project' }],
    options: {
      project: projectOpt,
      to: { type: 'string', value: '<provider>', description: 'the git provider to move to (vibem git provider ls)' },
      'dry-run': { type: 'boolean', description: 'only report which repos the new provider hosts' },
    },
    write: true,
    async run(ctx) {
      const to = ctx.str('to');
      if (!to) throw new UsageError('--to <provider> is required', ctx.command);
      const r = await ctx.call('moveProjectGitProvider', {
        params: { id: ctx.arg('project') ?? ctx.project() },
        body: { provider: to, ...(ctx.flag('dry-run') ? { dry_run: true } : {}) },
      });
      ctx.print(r, () => [
        `${r.dry_run ? 'would move' : 'moved'} ${r.project.slug}: ${r.from} → ${r.to}`,
        ...r.repos.map(
          (x) =>
            `  ${x.name}  ${x.remote || '(no remote)'}  ${x.hosted ? 'hosted' : 'not hosted'}` +
            (x.provider_access_before && !x.hosted ? '  BLOCKS the move' : ''),
        ),
        `  provider links ${r.dry_run ? 'to drop' : 'dropped'}: ${r.links_removed}`,
        ...(r.blocking.length ? [`blocking: ${r.blocking.join(', ')} (not hosted by ${r.to})`] : []),
      ]);
    },
  },
  {
    path: ['project', 'promote'],
    summary: 'turn a workshop into a product (the autonomous loop starts working on it)',
    args: [{ name: 'project' }],
    options: { project: projectOpt },
    write: true,
    async run(ctx) {
      const p = await ctx.call('promoteProject', { params: { id: ctx.arg('project') ?? ctx.project() } });
      ctx.print(p, () => [`promoted ${projectLine(p)}`]);
    },
  },

  // ── Repos ───────────────────────────────────────────────────────────────
  {
    path: ['repo', 'ls'],
    summary: 'list the repos of a project',
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listRepos', { params: { id }, query: query as never }), repoLine);
    },
  },
  {
    path: ['repo', 'show'],
    summary: 'show a repo',
    args: [{ name: 'repo', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const r = await ctx.call('getRepo', { params: { id: ctx.project(), repo: ctx.arg('repo') as string } });
      ctx.print(r, () => repoDetail(r));
    },
  },
  {
    path: ['repo', 'add'],
    summary: 'add a repo (created in the git provider unless --remote is given)',
    args: [{ name: 'name', required: true }],
    options: {
      project: projectOpt,
      role: { type: 'string', value: '<code|reference>', description: 'role (default code)' },
      remote: { type: 'string', value: '<url>', description: 'existing remote (required for reference repos)' },
      path: { type: 'string', value: '<dir>', description: 'path in the workspace (default the name)' },
      'default-branch': { type: 'string', value: '<branch>', description: 'default branch' },
      readonly: { type: 'boolean', description: 'agents may not push' },
      'push-allow': { type: 'string', multiple: true, value: '<target>', description: 'allowed push targets' },
      'push-deny': { type: 'string', multiple: true, value: '<target>', description: 'denied push targets' },
      'agent-branch-pattern': { type: 'string', value: '<pattern>', description: 'agent branch name, with {run}' },
      'merge-to': { type: 'string', value: '<branch>', description: 'branch run branches merge into' },
      credential: {
        type: 'string',
        value: '<secret>',
        description: 'vault secret with the remote credential (https: user:password or token; ssh: a private key)',
      },
      'credential-value': credentialValueOpt,
      'generate-key': generateKeyOpt,
    },
    async run(ctx) {
      const pasted = await credentialValue(ctx);
      const name = ctx.arg('name') as string;
      const key = await sshKeyFor(ctx, ctx.str('remote'), name, Boolean(pasted || ctx.str('credential')));
      const body = {
        name: ctx.arg('name') as string,
        ...pick(ctx, {
          role: 'string',
          remote: 'string',
          path: 'string',
          default_branch: 'string',
          readonly: 'bool',
          push_allow: 'list',
          push_deny: 'list',
          agent_branch_pattern: 'string',
          merge_to: 'string',
          credential: 'string',
        }),
        ...(pasted ? { credential: pasted } : {}),
        ...(key.credential ? { credential: key.credential } : {}),
        ...(key.generated ? { credential: key.generated.name } : {}),
      };
      let r: Repo;
      try {
        r = await ctx.call('createRepo', { params: { id: ctx.project() }, body: body as never });
      } catch (err) {
        // The key generated for it would be left unused.
        if (key.generated) {
          await ctx.call('deleteSecret', { params: { name: key.generated.name } }).catch(() => undefined);
        }
        throw err;
      }
      for (const w of r.warnings ?? []) ctx.io.err(`warning: ${w.message}`);
      const g = key.generated;
      ctx.print(g ? { ...r, ssh_key: g } : r, () => [
        `added ${repoLine(r)}`,
        ...(g ? generatedKeyLines(g, r.remote) : []),
      ]);
    },
  },
  {
    path: ['repo', 'set'],
    summary: 'change a repo',
    args: [{ name: 'repo', required: true }],
    write: true,
    options: {
      project: projectOpt,
      name: { type: 'string', value: '<name>', description: 'new name' },
      remote: { type: 'string', value: '<url>', description: 'remote' },
      path: { type: 'string', value: '<dir>', description: 'path in the workspace' },
      'default-branch': { type: 'string', value: '<branch>', description: 'default branch' },
      readonly: { type: 'boolean', description: 'agents may not push' },
      'no-readonly': { type: 'boolean', description: 'agents may push' },
      'push-allow': {
        type: 'string',
        multiple: true,
        value: '<target>',
        description: 'allowed push targets (replaces)',
      },
      'push-deny': { type: 'string', multiple: true, value: '<target>', description: 'denied push targets (replaces)' },
      'agent-branch-pattern': { type: 'string', value: '<pattern>', description: 'agent branch name, with {run}' },
      'merge-to': { type: 'string', value: '<branch>', description: 'branch run branches merge into' },
      credential: {
        type: 'string',
        value: '<secret>',
        description: 'vault secret with the remote credential (https: user:password or token; ssh: a private key)',
      },
      'credential-value': credentialValueOpt,
      'no-credential': { type: 'boolean', description: 'remove the remote credential' },
      'generate-key': generateKeyOpt,
      mirror: {
        type: 'string',
        multiple: true,
        value: '<name=url[,credential=S][,auto][,private]>',
        description: 'push-only mirror remote (replaces the list; owner only)',
      },
      'no-mirrors': { type: 'boolean', description: 'remove every mirror remote' },
      integration: {
        type: 'string',
        value: '<direct|pull_request>',
        description: 'merge run branches directly or open a pull request (needs a provider with pull requests)',
      },
      'issue-sync': { type: 'boolean', description: "turn the repo's provider issues into tasks" },
      'no-issue-sync': { type: 'boolean', description: 'stop syncing issues' },
    },
    async run(ctx) {
      const body: Record<string, unknown> = pick(ctx, {
        integration: 'string',
        name: 'string',
        remote: 'string',
        path: 'string',
        default_branch: 'string',
        readonly: 'bool',
        push_allow: 'list',
        push_deny: 'list',
        agent_branch_pattern: 'string',
        merge_to: 'string',
        credential: 'string',
      });
      const pasted = await credentialValue(ctx);
      if (pasted) body.credential = pasted;
      if (ctx.flag('no-credential')) body.credential = null;
      const ref = ctx.arg('repo') as string;
      // A change to an ssh remote asks for its key too; --generate-key alone keys the repo's current remote.
      const remote =
        ctx.str('remote') ??
        (ctx.flag('generate-key')
          ? (await ctx.call('getRepo', { params: { id: ctx.project(), repo: ref } })).remote
          : undefined);
      const key = await sshKeyFor(ctx, remote, ctx.str('name') ?? ref, body.credential !== undefined);
      if (key.credential) body.credential = key.credential;
      if (key.generated) body.credential = key.generated.name;
      const mirrors = ctx.strs('mirror');
      if (mirrors.length) body.mirrors = mirrors.map((m) => parseMirror(m, ctx.command));
      if (ctx.flag('no-mirrors')) body.mirrors = [];
      if (ctx.flag('issue-sync')) body.issue_sync = true;
      if (ctx.flag('no-issue-sync')) body.issue_sync = false;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      let r: Repo;
      try {
        r = await ctx.call('updateRepo', { params: { id: ctx.project(), repo: ref }, body: body as never });
      } catch (err) {
        if (key.generated) {
          await ctx.call('deleteSecret', { params: { name: key.generated.name } }).catch(() => undefined);
        }
        throw err;
      }
      // E.g. the old host's credential dropped with a remote change (VM-1380), an empty remote (VM-69).
      for (const w of r.warnings ?? []) ctx.io.err(`warning: ${w.message}`);
      const g = key.generated;
      ctx.print(g ? { ...r, ssh_key: g } : r, () => [repoLine(r), ...(g ? generatedKeyLines(g, r.remote) : [])]);
    },
  },
  {
    path: ['repo', 'test'],
    summary: "test a repo's remote from the master: git ls-remote with the repo's key or credential (owner; VM-2176)",
    args: [{ name: 'repo', required: true }],
    options: {
      project: projectOpt,
      'accept-host-key': {
        type: 'string',
        value: '<SHA256:…>',
        description:
          'trust this fingerprint of the SSH host first (from the last answer; check it with the server owner)',
      },
    },
    async run(ctx) {
      const fp = ctx.str('accept-host-key');
      const r = (await ctx.call('testRepoAccess', {
        params: { id: ctx.project(), repo: ctx.arg('repo') as string },
        body: fp ? { accept_host_key: fp } : {},
      })) as RepoAccessResult;
      ctx.print(r, () => accessLines(r, ctx.arg('repo') as string));
      return r.ok ? 0 : 1;
    },
  },
  {
    path: ['git', 'links'],
    summary: 'pull requests VibeMachine opened and issues it synced into tasks (SPEC §17.13)',
    options: {
      project: projectOpt,
      kind: { type: 'string', value: '<pull_request|issue>', description: 'only this kind' },
      state: { type: 'string', value: '<open|merged|closed>', description: 'only this state' },
    },
    async run(ctx) {
      const filter: Record<string, string> = {};
      if (ctx.str('kind')) filter.kind = ctx.str('kind')!;
      if (ctx.str('state')) filter.state = ctx.str('state')!;
      const res = await ctx.call('listGitLinks', {
        params: { id: ctx.project() },
        query: (Object.keys(filter).length ? { filter } : {}) as never,
      });
      ctx.print(res, () =>
        res.items.length
          ? res.items.map(
              (l) =>
                `${l.kind === 'pull_request' ? 'PR' : 'issue'} #${l.number}  ${l.state.padEnd(6)}  ${oneLine(l.title, 60)}  ${l.url}`,
            )
          : ['no pull requests or synced issues'],
      );
    },
  },
  {
    path: ['git', 'sync'],
    summary: 'sync pull requests and issues with the git provider now (comments → task notes, merged → done)',
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const r = await ctx.call('syncGitLinks', { params: { id: ctx.project() } });
      return ctx.printOutcome(r, r.errors.length > 0, () => [
        `${r.pull_requests} pull requests, ${r.issues} issues: ${r.comments} new comments, ${r.merged} merged, ` +
          `${r.closed} closed; tasks ${r.tasks_created} created, ${r.tasks_done} done, ${r.tasks_reopened} reopened, ` +
          `${r.tasks_cancelled} cancelled; ${r.issues_closed} issues closed`,
        ...r.errors.map((e) => `error: ${e}`),
      ]);
    },
  },
  {
    path: ['git', 'webhooks', 'install'],
    summary:
      "install the project's webhooks on its git provider repos: issues and reviews sync at once, CI failures become tasks (owner)",
    write: true,
    options: {
      project: projectOpt,
      'base-url': {
        type: 'string',
        value: '<url>',
        description: 'URL the git server reaches the master at (default VIBEM_GIT_BASE_URL)',
      },
    },
    async run(ctx) {
      const r = await ctx.call('installGitWebhooks', {
        params: { id: ctx.project() },
        body: (ctx.str('base-url') ? { base_url: ctx.str('base-url') } : {}) as never,
      });
      const failed = r.repos.some((x) => x.status === 'failed');
      return ctx.printOutcome(r, failed, () => [
        `webhook URL ${r.url}`,
        ...r.repos.map((x) => `${x.repo}: ${x.status}${x.message ? ` — ${x.message}` : ''}`),
      ]);
    },
  },
  {
    path: ['git', 'key', 'show'],
    summary: "the project's SSH deploy key: add the public key on every SSH remote (generated on first use)",
    options: { project: projectOpt },
    async run(ctx) {
      const k = await ctx.call('getDeployKey', { params: { id: ctx.project() } });
      ctx.print(k, () => [k.public_key, `fingerprint ${k.fingerprint} (created ${k.created_at})`]);
    },
  },
  {
    path: ['git', 'key', 'rotate'],
    summary: "replace the project's SSH deploy key (add the new public key on the remotes, remove the old one)",
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const k = await ctx.call('rotateDeployKey', { params: { id: ctx.project() } });
      ctx.print(k, () => [k.public_key, `fingerprint ${k.fingerprint}`]);
    },
  },
  {
    path: ['git', 'account', 'show'],
    summary: "the project's machine account on its git provider and its per-run token state (task VM-795)",
    options: { project: projectOpt },
    async run(ctx) {
      const a = await ctx.call('getGitAccount', { params: { id: ctx.project() } });
      ctx.print(a, () => gitAccountLines(a));
    },
  },
  {
    path: ['git', 'account', 'reissue'],
    summary:
      "revoke every token of the project's machine account after a suspected leak (refused while runs are live; the next run gets fresh tokens)",
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const r = await ctx.call('reissueGitAccount', { params: { id: ctx.project() } });
      ctx.print(r, () => [
        r.revoked ? 'machine account deleted with every token it held' : 'no machine account to revoke',
        ...gitAccountLines(r.account),
      ]);
    },
  },
  {
    path: ['git', 'known-hosts', 'ls'],
    summary: 'pinned SSH host keys of git remotes, with pending changes',
    async run(ctx) {
      const res = await ctx.call('listKnownHosts', {});
      ctx.print(res, () =>
        res.items.length === 0
          ? ['(no SSH hosts pinned)']
          : res.items.map(
              (h) =>
                `${h.host}  ${h.fingerprints.join(' ')}` +
                (h.pending_fingerprints
                  ? `  CHANGED → ${h.pending_fingerprints.join(' ')} (vibem git known-hosts accept ${h.host})`
                  : ''),
            ),
      );
    },
  },
  {
    path: ['git', 'known-hosts', 'accept'],
    summary: 'pin the changed host key of an SSH host (check the fingerprint with the server owner first)',
    args: [{ name: 'host', required: true }],
    write: true,
    async run(ctx) {
      const h = await ctx.call('acceptKnownHost', { params: { host: ctx.arg('host') as string } });
      ctx.print(h, () => [`${h.host} pinned: ${h.fingerprints.join(' ')}`]);
    },
  },
  {
    path: ['git', 'known-hosts', 'rm'],
    summary: 'forget a pinned SSH host (the next connect pins whatever it offers)',
    args: [{ name: 'host', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteKnownHost', { params: { host: ctx.arg('host') as string } });
      ctx.print(res, () => [`forgot ${ctx.arg('host') as string}`]);
    },
  },
  {
    path: ['git', 'provider', 'ls'],
    deprecated: integrationAlias('vibem integration ls --kind git'),
    summary: 'configured git providers: kind, URL, default, projects, capabilities (decision 59)',
    async run(ctx) {
      const res = await ctx.call('listGitProviders', { query: { limit: 200 } as never });
      ctx.print(res, () =>
        res.items.map((g) =>
          line(
            `${g.is_default ? '*' : ' '} ${g.name}`,
            g.kind,
            g.url ?? '—',
            `${g.projects} project${g.projects === 1 ? '' : 's'}`,
            providerCaps(g.capabilities),
            g.env ? 'env' : '',
          ),
        ),
      );
    },
  },
  {
    path: ['git', 'provider', 'add'],
    deprecated: integrationAlias('vibem integration add'),
    summary:
      'add a Gitea, GitHub or GitLab instance as git provider (owner): [--kind gitea|github|gitlab], --url (GitHub/GitLab default to github.com/gitlab.com), --token - (stdin) or --token-secret <vault secret>, [--owner org]',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      kind: { type: 'string', value: '<kind>', description: 'gitea (default), github or gitlab' },
      url: {
        type: 'string',
        value: '<url>',
        description: 'base URL, e.g. http://gitea.lan:3000 (default https://github.com / https://gitlab.com)',
      },
      owner: {
        type: 'string',
        value: '<org>',
        description: 'organisation/user owning project repos (GitLab: group path)',
      },
      token: tokenOpt,
      'token-secret': { type: 'string', value: '<secret>', description: 'existing vault secret with an admin token' },
      default: { type: 'boolean', description: 'make it the default for new projects' },
    },
    async run(ctx) {
      const kind = ctx.str('kind') ?? 'gitea';
      if (kind !== 'gitea' && kind !== 'github' && kind !== 'gitlab') {
        throw new UsageError('--kind must be gitea, github or gitlab', ctx.command);
      }
      const url =
        ctx.str('url') ??
        (kind === 'github' ? 'https://github.com' : kind === 'gitlab' ? 'https://gitlab.com' : undefined);
      const token = await tokenInput(ctx);
      if (!url || !token) throw new UsageError('--url and --token (or --token-secret) are required', ctx.command);
      const name = ctx.arg('name') as string;
      let g = await ctx.call('addGitProvider', {
        body: { name, kind, url, token_secret: token, ...(ctx.str('owner') ? { owner: ctx.str('owner') } : {}) },
      });
      if (ctx.flag('default')) g = await ctx.call('setDefaultGitProvider', { params: { name } });
      ctx.print(g, () => [
        `added ${g.kind === 'gitea' ? 'git' : g.kind} provider ${g.name} (${g.url ?? ''})${g.is_default ? ', the default' : ''}`,
        ...(g.token_secret ? [`token stored in vault as ${g.token_secret}`] : []),
      ]);
    },
  },
  {
    path: ['git', 'provider', 'set'],
    deprecated: integrationAlias('vibem integration set'),
    summary:
      'change an added provider: --name (rename; projects follow), --url, --owner, --token - (a new value rotates its secret), --token-secret',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      name: { type: 'string', value: '<new>', description: 'rename (projects using it follow)' },
      url: { type: 'string', value: '<url>', description: 'base URL' },
      owner: { type: 'string', value: '<org>', description: 'organisation/user ("" = the token user)' },
      token: tokenOpt,
      'token-secret': { type: 'string', value: '<secret>', description: 'existing vault secret with an admin token' },
    },
    async run(ctx) {
      const owner = ctx.str('owner');
      const token = await tokenInput(ctx);
      const ref = ctx.arg('name') as string;
      const rename = ctx.str('name');
      const body = {
        ...(rename ? { name: rename } : {}),
        ...(ctx.str('url') ? { url: ctx.str('url') } : {}),
        ...(owner !== undefined ? { owner: owner === '' ? null : owner } : {}),
        ...(token ? { token_secret: token } : {}),
      };
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const g = await ctx.call('patchGitProvider', { params: { name: ref }, body });
      if (!rename) ctx.renamedHint('git provider', ref, g.name);
      ctx.print(g, () => [
        rename && rename !== ref
          ? `renamed ${ref} → ${g.name}: version ${g.version}`
          : `${g.name}: version ${g.version}`,
      ]);
    },
  },
  {
    path: ['git', 'provider', 'rm'],
    deprecated: integrationAlias('vibem integration rm'),
    summary: 'remove an added provider (not the default, not while projects use it)',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      'delete-secret': {
        type: 'boolean',
        description: 'also delete its token secret when it was created from a pasted value and nothing else uses it',
      },
    },
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const r = await ctx.call('deleteGitProvider', {
        params: { name },
        ...(ctx.flag('delete-secret') ? { query: { delete_secret: true } } : {}),
      });
      ctx.print(r, () => [
        `removed git provider ${name}`,
        ...r.deleted_secrets.map((s) => `deleted secret ${s}`),
        ...r.unused_secrets.map((s) => `secret ${s} is now unused: vibem secret rm ${s}`),
      ]);
    },
  },
  {
    path: ['git', 'provider', 'test'],
    summary: 'check a provider now: reachable, version, capabilities',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const r = await ctx.call('testGitProvider', { params: { name: ctx.arg('name') as string } });
      ctx.print(r, () => [
        `${r.ok ? 'ok' : 'FAILED'} ${r.kind}${r.url ? ` ${r.url}` : ''}${r.version ? ` (version ${r.version})` : ''}`,
        ...(r.error ? [`error: ${r.error}`] : []),
        `capabilities: ${providerCaps(r.capabilities)}`,
        ...permissionLines(r),
      ]);
      return r.ok ? undefined : 1;
    },
  },
  {
    path: ['git', 'provider', 'default'],
    deprecated: integrationAlias('vibem integration use <name> --role repo_host --global'),
    summary: 'make a provider the default for new projects (existing projects keep theirs)',
    args: [{ name: 'name', required: true }],
    write: true,
    async run(ctx) {
      const g = await ctx.call('setDefaultGitProvider', { params: { name: ctx.arg('name') as string } });
      ctx.renamedHint('git provider', ctx.arg('name') as string, g.name);
      ctx.print(g, () => [`${g.name} is the default git provider for new projects`]);
    },
  },
  {
    path: ['repo', 'clone'],
    summary:
      "clone a project's repo read-only through the master's git proxy (inside runs; fetch later with plain git fetch or vibem repo fetch)",
    args: [{ name: 'repo', required: true }, { name: 'dir' }],
    options: {
      project: projectOpt,
      branch: { type: 'string', value: '<branch>', description: 'branch to check out (default the remote HEAD)' },
      depth: { type: 'string', value: '<n>', description: 'shallow clone with n commits per branch' },
    },
    details: () => [
      "Every run type reads its own project's repos (all branches, also ones pushed after it started); the global",
      "controller reads every project's. The token comes from the session env and is never written to disk; pushes",
      'from the clone go to a dead URL (runs never push; their node pushes the run branch of the session repos).',
    ],
    async run(ctx) {
      const { cloneRepo, gitRunner, proxyAccess } = await import('../repo-git.js');
      const access = proxyAccess(ctx.io.env);
      if (typeof access === 'string') throw new Error(access);
      const repo = ctx.arg('repo') as string;
      const project = ctx.project();
      const depth = ctx.str('depth') !== undefined ? ctx.int('depth', { min: 1, max: 100000 }) : undefined;
      const dir = (ctx.arg('dir') as string | undefined) ?? repo.replace(/\.git$/, '');
      const branch = ctx.str('branch');
      const res = await cloneRepo(gitRunner(ctx.io.env), access, {
        project,
        repo,
        dir,
        ...(branch ? { branch } : {}),
        ...(depth ? { depth } : {}),
      });
      ctx.print({ project, repo, dir: resolve(res.dir), url: res.url }, () => [
        `cloned ${project}/${repo} into ${res.dir} (read-only, through the git proxy)`,
      ]);
    },
  },
  {
    path: ['repo', 'fetch'],
    summary: "fetch a clone's remote through the master's git proxy (all branches, prune); inside runs",
    args: [{ name: 'refs', rest: true }],
    options: {
      dir: { type: 'string', value: '<dir>', description: 'the clone (default the current directory)' },
      remote: { type: 'string', value: '<name>', description: 'remote (default origin)' },
    },
    async run(ctx) {
      const { fetchRepo, gitRunner, proxyAccess } = await import('../repo-git.js');
      const access = proxyAccess(ctx.io.env);
      if (typeof access === 'string') throw new Error(access);
      const dir = ctx.str('dir') ?? '.';
      const remote = ctx.str('remote') ?? 'origin';
      const refs = (ctx.args.refs as string[] | undefined) ?? [];
      const out = await fetchRepo(gitRunner(ctx.io.env), access, { dir, remote, refs });
      ctx.print({ dir: resolve(dir), remote, output: out }, () => [out || `fetched ${remote} in ${dir}: up to date`]);
    },
  },
  {
    path: ['repo', 'heads'],
    summary:
      "branch heads of a project's repo through the master's git proxy, newest state, no clone: <repo> [pattern…] " +
      '[--tags] (a pattern is a substring or a * glob)',
    args: [
      { name: 'repo', required: true },
      { name: 'patterns', rest: true },
    ],
    options: {
      project: projectOpt,
      tags: { type: 'boolean', description: 'tags too (annotated ones as their commit)' },
    },
    async run(ctx) {
      const { gitRunner, proxyAccess, repoHeads } = await import('../repo-git.js');
      const access = proxyAccess(ctx.io.env);
      if (typeof access === 'string') throw new Error(access);
      const project = ctx.project();
      const repo = ctx.arg('repo') as string;
      const patterns = (ctx.args.patterns as string[] | undefined) ?? [];
      const heads = await repoHeads(gitRunner(ctx.io.env), access, { project, repo, tags: ctx.flag('tags'), patterns });
      ctx.print({ project, repo, items: heads }, () =>
        heads.length
          ? heads.map((h) => line(h.sha, h.kind === 'tag' ? `tag ${h.name}` : h.name))
          : [
              `no ${ctx.flag('tags') ? 'branches or tags' : 'branches'}${patterns.length ? ` matching ${patterns.join(' ')}` : ''}`,
            ],
      );
    },
  },
  {
    path: ['repo', 'cat'],
    summary:
      "print a file of a project's repo at a branch, tag or commit without cloning: <repo> [<ref>:]<path> (default " +
      'ref: the remote HEAD); a directory lists its entries',
    args: [
      { name: 'repo', required: true },
      { name: 'spec', required: true },
    ],
    options: {
      project: projectOpt,
      ref: { type: 'string', value: '<ref>', description: 'branch, tag or commit (instead of <ref>: in the path)' },
      'no-fetch': { type: 'boolean', description: 'read the cached copy as it is (no fetch)' },
    },
    details: () => [
      "Reads through the master's git read proxy like vibem repo clone: a bare copy per repo under",
      '$VIBEM_REPO_CACHE (default ~/.cache/vibem/repos) fetches all branches and tags once, later calls only what is new.',
      'Examples: vibem repo cat workspace develop:package.json · vibem repo cat -p other app v1.2.0:docs/ ·',
      'vibem repo cat internal HEAD~1:README.md · vibem repo cat workspace --ref 1a2b3c4 docs/API.md',
    ],
    async run(ctx) {
      const { gitRunner, proxyAccess, repoCacheDir, repoCat } = await import('../repo-git.js');
      const access = proxyAccess(ctx.io.env);
      if (typeof access === 'string') throw new Error(access);
      const project = ctx.project();
      const repo = ctx.arg('repo') as string;
      const spec = ctx.arg('spec') as string;
      const colon = spec.indexOf(':');
      const fromSpec = colon > 0 ? spec.slice(0, colon) : undefined;
      const ref = ctx.str('ref') ?? fromSpec ?? 'HEAD';
      if (ctx.str('ref') && fromSpec) throw new UsageError('give the ref once: --ref or <ref>:<path>', ctx.command);
      const path = colon >= 0 ? spec.slice(colon + 1) : spec;
      const res = await repoCat(gitRunner(ctx.io.env), access, {
        project,
        repo,
        ref,
        path,
        cacheDir: repoCacheDir(ctx.io.env),
        fetch: !ctx.flag('no-fetch'),
      });
      if (ctx.json) {
        ctx.print({ project, repo, ref, path, ...res }, () => []);
        return;
      }
      if (res.type === 'tree') {
        for (const e of res.entries ?? []) ctx.out(e);
        return;
      }
      // The file as it is: no line added or trimmed.
      const content = res.content ?? '';
      if (ctx.io.writeStdout) await ctx.io.writeStdout(new TextEncoder().encode(content));
      else ctx.out(content.replace(/\n$/, ''));
    },
  },
  {
    path: ['repo', 'push-mirror'],
    summary: "push a branch (default merge_to) to one of the repo's mirrors, as a job (owner)",
    args: [
      { name: 'repo', required: true },
      { name: 'mirror', required: true },
    ],
    write: true,
    options: {
      project: projectOpt,
      branch: { type: 'string', value: '<branch>', description: 'branch to push (default merge_to)' },
      reset: {
        type: 'string',
        value: '<mirror sha>',
        description:
          'overwrite a diverged mirror branch that is still at this commit (the failed push lists it and the commits it drops; VM-1561)',
      },
    },
    async run(ctx) {
      const branch = ctx.str('branch');
      const reset = ctx.str('reset');
      if (reset !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(reset)) {
        throw new UsageError('--reset needs the full commit hash of the mirror head', ctx.command);
      }
      const res = await ctx.call('pushRepoMirror', {
        params: { id: ctx.project(), repo: ctx.arg('repo') as string, mirror: ctx.arg('mirror') as string },
        body: { ...(branch ? { branch } : {}), ...(reset ? { reset_from: reset } : {}) },
      });
      ctx.print(res, () => [`queued ${res.job.kind} job ${res.job_id} (vibem job show ${res.job_id})`]);
    },
  },
  {
    path: ['repo', 'mirror', 'ls'],
    summary: "list a repo's push-only mirrors",
    args: [{ name: 'repo', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const r = await ctx.call('getRepo', { params: { id: ctx.project(), repo: ctx.arg('repo') as string } });
      ctx.print(r.mirrors, () => (r.mirrors.length ? r.mirrors.map(mirrorLine) : [`${r.name} has no mirrors`]));
    },
  },
  {
    path: ['repo', 'mirror', 'add'],
    summary: 'add one push-only mirror to a repo, keeping the others (owner)',
    args: [
      { name: 'repo', required: true },
      { name: 'mirror', required: true },
    ],
    write: true,
    options: {
      project: projectOpt,
      url: { type: 'string', value: '<url>', description: 'http(s) URL of the mirror (required)' },
      ...mirrorCredentialOpts,
      auto: { type: 'boolean', description: 'push merge_to after every merge (through the push_public gate)' },
      private: {
        type: 'boolean',
        description: 'a private backup mirror: auto pushes skip the push_public gate (still scanned; VM-1365)',
      },
      force: {
        type: 'boolean',
        description: 'a one-way mirror: a diverged branch is overwritten, the dropped commits logged (VM-1561)',
      },
    },
    async run(ctx) {
      const name = ctx.arg('mirror') as string;
      const url = ctx.str('url');
      if (!url) throw new UsageError('--url <url> is required', ctx.command);
      const credential = await mirrorCredential(ctx);
      const r = await editMirrors(ctx, (mirrors) => {
        if (mirrors.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
          throw new UsageError(`mirror ${name} exists; change it with vibem repo mirror set`, ctx.command);
        }
        const mirror = {
          name,
          url,
          credential: credential ?? null,
          auto: ctx.flag('auto'),
          ...(ctx.flag('private') ? { public: false } : {}),
          ...(ctx.flag('force') ? { force: true } : {}),
        };
        return [...mirrors, mirror];
      });
      ctx.print(r, () => [`added mirror ${name} to ${r.name}`, ...r.mirrors.map(mirrorLine)]);
    },
  },
  {
    path: ['repo', 'mirror', 'set'],
    summary: 'change one mirror of a repo without retyping it or the others (owner)',
    args: [
      { name: 'repo', required: true },
      { name: 'mirror', required: true },
    ],
    write: true,
    options: {
      project: projectOpt,
      name: { type: 'string', value: '<name>', description: 'new name' },
      url: { type: 'string', value: '<url>', description: 'new http(s) URL' },
      ...mirrorCredentialOpts,
      'no-credential': { type: 'boolean', description: 'push anonymously' },
      auto: { type: 'boolean', description: 'push merge_to after every merge (through the push_public gate)' },
      'no-auto': { type: 'boolean', description: 'push only on request (vibem repo push-mirror)' },
      private: { type: 'boolean', description: 'a private backup mirror: auto pushes skip the push_public gate' },
      public: { type: 'boolean', description: 'a public mirror: auto pushes go through the push_public gate' },
      force: {
        type: 'boolean',
        description: 'a one-way mirror: a diverged branch is overwritten, the dropped commits logged (VM-1561)',
      },
      'no-force': { type: 'boolean', description: 'a diverged branch fails the push and asks the owner (default)' },
    },
    async run(ctx) {
      const name = ctx.arg('mirror') as string;
      const credential = await mirrorCredential(ctx);
      if (credential !== undefined && ctx.flag('no-credential')) {
        throw new UsageError('give --credential or --no-credential, not both', ctx.command);
      }
      if (ctx.flag('auto') && ctx.flag('no-auto')) throw new UsageError('give --auto or --no-auto', ctx.command);
      if (ctx.flag('private') && ctx.flag('public')) throw new UsageError('give --private or --public', ctx.command);
      if (ctx.flag('force') && ctx.flag('no-force')) throw new UsageError('give --force or --no-force', ctx.command);
      const change: Record<string, unknown> = {};
      if (ctx.str('name')) change.name = ctx.str('name');
      if (ctx.str('url')) change.url = ctx.str('url');
      if (credential !== undefined) change.credential = credential;
      if (ctx.flag('no-credential')) change.credential = null;
      if (ctx.flag('auto')) change.auto = true;
      if (ctx.flag('no-auto')) change.auto = false;
      if (ctx.flag('private')) change.public = false;
      if (ctx.flag('public')) change.public = true;
      if (ctx.flag('force')) change.force = true;
      if (ctx.flag('no-force')) change.force = false;
      if (Object.keys(change).length === 0) throw new UsageError('nothing to change', ctx.command);
      const r = await editMirrors(ctx, (mirrors) => {
        const at = mirrorIndex(mirrors, name, ctx);
        return mirrors.map((m, i) => (i === at ? { ...m, ...change } : m));
      });
      ctx.print(r, () => [`changed mirror ${name} of ${r.name}`, ...r.mirrors.map(mirrorLine)]);
    },
  },
  {
    path: ['repo', 'mirror', 'rm'],
    summary: 'remove one mirror of a repo, keeping the others (owner; the remote itself is kept)',
    args: [
      { name: 'repo', required: true },
      { name: 'mirror', required: true },
    ],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const name = ctx.arg('mirror') as string;
      const r = await editMirrors(ctx, (mirrors) => {
        const at = mirrorIndex(mirrors, name, ctx);
        return mirrors.filter((_, i) => i !== at);
      });
      ctx.print(r, () => [`removed mirror ${name} from ${r.name}`, ...r.mirrors.map(mirrorLine)]);
    },
  },
  {
    path: ['repo', 'rm'],
    summary: 'remove a repo from the project (the remote is kept)',
    args: [{ name: 'repo', required: true }],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const res = await ctx.call('deleteRepo', { params: { id: ctx.project(), repo: ctx.arg('repo') as string } });
      ctx.print(res, () => [`removed ${ctx.arg('repo') as string}`]);
    },
  },

  // ── Config ──────────────────────────────────────────────────────────────
  {
    path: ['config', 'get'],
    summary:
      'config overrides of a project (or --global; no project given = global); --effective merged, --explain with sources',
    args: [{ name: 'path' }],
    options: {
      ...configScope,
      effective: { type: 'boolean', description: 'the merged effective config' },
      explain: { type: 'boolean', description: 'every effective value with its source layer' },
      raw: {
        type: 'boolean',
        description: 'print the bare value at <path> (= --field value; with --effective the merged value)',
      },
    },
    async run(ctx) {
      if (ctx.flag('raw') && (ctx.str('field') !== undefined || ctx.str('fields') !== undefined)) {
        throw new UsageError('--raw is --field value: use one of them', ctx.command);
      }
      const prefix = ctx.arg('path');
      const wantsValue =
        ctx.flag('raw') ||
        ctx.str('field') === 'value' ||
        (ctx.str('fields') ?? '').split(',').some((f) => f.trim() === 'value');
      if (wantsValue && !prefix) throw new UsageError('--raw / --field value need a <path>', ctx.command);
      // VM-1422: a path the config schema does not know is an error with the closest keys, before any call.
      if (prefix) configKeyCheck(prefix, ctx);
      const query = {
        ...(ctx.flag('effective') ? { effective: true } : {}),
        ...(ctx.flag('explain') ? { explain: true } : {}),
      };
      // No project anywhere (the global controller, an owner without a default; task VM-854): the global layer.
      const global = ctx.flag('global') || (ctx.str('project') ?? ctx.settings.project) === undefined;
      if (global && !ctx.flag('global'))
        ctx.io.err('note: no project given: the global layer (--project <slug> for one)');
      const doc = global
        ? await ctx.call('getConfig', { query })
        : await ctx.call('getProjectConfig', { params: { id: ctx.project() }, query });
      // `--field value` / `--raw` (task VM-808): the bare value at <path> of the layer, or of the merged config.
      const virtual: Record<string, unknown> = {};
      if (prefix) {
        const value = valueAtPath(
          ctx.flag('effective') || ctx.flag('explain') ? (doc.effective ?? doc.data) : doc.data,
          prefix,
        );
        virtual.value = value;
        if (wantsValue && value === undefined) {
          ctx.io.err(
            `note: ${prefix} is not set in the ${doc.layer} layer${ctx.flag('effective') ? '' : ' (--effective for the merged value)'}`,
          );
        }
      }
      if (ctx.flag('raw')) {
        ctx.out(rawValue(virtual.value));
        return;
      }
      // VM-1422: an unset key says so (and its default) instead of printing nothing.
      const shows = !ctx.json && ctx.str('field') === undefined && ctx.str('fields') === undefined;
      if (prefix && shows && virtual.value === undefined) {
        // The default from the master's explain (VM-1464: DEFAULT_CONFIG lives with the zod schemas).
        const explained = doc.explain
          ? doc
          : global
            ? await ctx.call('getConfig', { query: { explain: true } })
            : await ctx.call('getProjectConfig', { params: { id: ctx.project() }, query: { explain: true } });
        const fallback = valueAtPath(explainDefaults(explained), prefix);
        ctx.out(`${prefix}: not set (${doc.layer})`);
        if (fallback !== undefined) ctx.out(`  default: ${JSON.stringify(fallback)}`);
        return;
      }
      ctx.print(
        doc,
        () => {
          const lines = configLines(doc, ctx);
          return prefix
            ? lines.filter((l) => l === prefix || l.startsWith(`${prefix}.`) || l.startsWith(`${prefix} `))
            : lines;
        },
        virtual,
      );
    },
  },
  {
    path: ['config', 'set'],
    summary: 'set a config value at a dotted path (JSON values: true, 5, null = off, ["a"]; else a string)',
    args: [
      { name: 'path', required: true },
      { name: 'value', required: true },
    ],
    write: true,
    options: {
      ...configScope,
      string: { type: 'boolean', description: 'treat the value as a string' },
      force: { type: 'boolean', description: 'save run limits even if no online node fits them (warns)' },
    },
    async run(ctx) {
      const path = ctx.arg('path') as string;
      await patchConfig(ctx, overrideAtPath(path, configValue(ctx.arg('value') as string, ctx.flag('string'))));
    },
  },
  {
    path: ['config', 'unset'],
    summary: 'remove an override (the lower layer applies again)',
    args: [{ name: 'path', required: true }],
    write: true,
    options: configScope,
    async run(ctx) {
      await patchConfig(ctx, overrideAtPath(ctx.arg('path') as string, null));
    },
  },

  {
    path: ['config', 'check'],
    summary: 'settings in any layer that name a missing account, secret, MCP server or skill (task VM-124)',
    async run(ctx) {
      const res = await ctx.call('checkConfig', {});
      ctx.print(res, () =>
        res.dangling.length === 0
          ? ['no setting names a missing account, secret, MCP server or skill']
          : res.dangling.map((d) => `${d.layer}  ${d.path}  missing ${d.kind}: ${d.names.join(', ')}`),
      );
    },
  },
  {
    path: ['config', 'danger'],
    summary: 'danger switches that are on now (controllers may approve / change security settings)',
    async run(ctx) {
      const st = await ctx.call('getDangerSwitches', {});
      ctx.print(st, () => dangerLines(st));
    },
  },
  {
    path: ['config', 'danger', 'on'],
    summary:
      'turn a danger switch on (allow_approvals | allow_security_changes | allow_all): a preset that writes ' +
      'permissions for the controllers until it reverts; owner password on stdin; --minutes (default 60, ' +
      '--until-off = the longest, 7 days)',
    args: [{ name: 'switch', required: true }],
    write: true,
    options: {
      ...configScope,
      minutes: { type: 'string', value: '<n>', description: 'auto-revert after n minutes (default 60)' },
      'until-off': { type: 'boolean', description: 'the longest window (7 days): presets always revert' },
    },
    async run(ctx) {
      const sw = dangerSwitchArg(ctx);
      const password = (await ctx.io.readStdin()).replace(/\r?\n$/, '');
      if (!password) {
        throw new UsageError(
          'pipe the owner password on stdin: vibem config danger on <switch> < password-file',
          ctx.command,
        );
      }
      const minutes = ctx.int('minutes', { min: 1, max: 7 * 24 * 60 });
      if (minutes !== undefined && ctx.flag('until-off')) {
        throw new UsageError('give either --minutes or --until-off', ctx.command);
      }
      const st = await ctx.call('setDangerSwitch', {
        body: {
          switch: sw,
          on: true,
          password,
          ...(ctx.flag('global') ? {} : { project: ctx.project() }),
          ...(ctx.flag('until-off')
            ? { revert_after_minutes: null }
            : minutes
              ? { revert_after_minutes: minutes }
              : {}),
        },
      });
      ctx.print(st, () => [...dangerLines(st), st.warning]);
    },
  },
  {
    path: ['config', 'danger', 'off'],
    summary: 'turn a danger switch off (allow_approvals | allow_security_changes | allow_all)',
    args: [{ name: 'switch', required: true }],
    write: true,
    options: configScope,
    async run(ctx) {
      const st = await ctx.call('setDangerSwitch', {
        body: { switch: dangerSwitchArg(ctx), on: false, ...(ctx.flag('global') ? {} : { project: ctx.project() }) },
      });
      ctx.print(st, () => dangerLines(st));
    },
  },

  // ── Danger mode (task VM-471) ───────────────────────────────────────────
  {
    path: ['danger'],
    summary: 'danger mode and the other danger switches that are on now, with the time left',
    async run(ctx) {
      const st = await ctx.call('getDangerSwitches', {});
      ctx.print(st, () => dangerLines(st));
    },
  },
  {
    path: ['danger', 'on'],
    summary:
      'turn danger mode on: the global controller acts as you on a host (owner password on stdin; --for 2h by ' +
      "default, at most 24h; --node <node> = its host, default the master's)",
    write: true,
    options: {
      for: { type: 'string', value: '<2h|90m>', description: 'how long (default 2h, at most 24h)' },
      node: {
        type: 'string',
        value: '<node>',
        description: "the node whose host the session runs on (default: the master's)",
      },
    },
    async run(ctx) {
      const text = ctx.str('for');
      const minutes = text === undefined ? undefined : parseDuration(text);
      if (minutes === null || (minutes !== undefined && (minutes < 1 || minutes > 24 * 60))) {
        throw new UsageError('--for takes a duration up to 24h, e.g. 2h, 90m, 1h30m', ctx.command);
      }
      const password = (await ctx.io.readStdin()).replace(/\r?\n$/, '');
      if (!password)
        throw new UsageError('pipe the owner password on stdin: vibem danger on < password-file', ctx.command);
      const node = ctx.str('node');
      const st = await ctx.call('setDangerSwitch', {
        body: {
          switch: 'danger_mode',
          on: true,
          password,
          ...(minutes !== undefined ? { revert_after_minutes: minutes } : {}),
          ...(node ? { node } : {}),
        },
      });
      ctx.print(st, () => [...dangerLines(st), st.warning]);
    },
  },
  {
    path: ['danger', 'off'],
    summary: 'stop danger mode now',
    write: true,
    async run(ctx) {
      const st = await ctx.call('setDangerSwitch', { body: { switch: 'danger_mode', on: false } });
      ctx.print(st, () => dangerLines(st));
    },
  },

  // ── Tokens ──────────────────────────────────────────────────────────────
  {
    path: ['token', 'ls'],
    summary: 'list API tokens (never their secrets)',
    list: true,
    async run(ctx) {
      const slugs = new Map<string, string>();
      await ctx.list(
        async (query) => {
          const page = await ctx.call('listTokens', { query: query as never });
          await loadProjectSlugs(
            ctx,
            page.items.some((t) => scopeProject(t.scope) !== undefined),
            slugs,
          );
          return page;
        },
        (t) =>
          line(
            t.id,
            scopeLabel(t.scope, slugs),
            oneLine(t.name ?? '', 40),
            t.expires_at ? `expires ${t.expires_at}` : '',
            t.last_used_at ? `used ${t.last_used_at}` : 'never used',
          ),
      );
    },
  },
  {
    path: ['token', 'new'],
    summary: 'create a token; the secret is printed once',
    args: [{ name: 'scope', required: true }],
    options: {
      name: { type: 'string', value: '<name>', description: 'token name' },
      expires: { type: 'string', value: '<iso-time>', description: 'expiry' },
    },
    async run(ctx) {
      const created = await ctx.call('createToken', {
        body: {
          scope: ctx.arg('scope') as string,
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(ctx.str('expires') ? { expires_at: ctx.str('expires') } : {}),
        },
      });
      const scope = created.token.scope;
      const slugs = await loadProjectSlugs(ctx, scopeProject(scope) !== undefined);
      ctx.print(created, () => [
        line(created.token.id, scopeLabel(scope, slugs), created.token.name ?? ''),
        created.secret,
      ]);
    },
  },
  {
    path: ['token', 'rename'],
    summary: "change a token's display name (its secret and scope stay)",
    args: [
      { name: 'id', required: true },
      { name: 'name', required: true },
    ],
    write: true,
    async run(ctx) {
      const t = await ctx.call('patchToken', {
        params: { id: ctx.arg('id') as string },
        body: { name: ctx.arg('name') as string },
      });
      ctx.print(t, () => [`${t.id}: renamed to "${t.name}" (version ${t.version})`]);
    },
  },
  {
    path: ['token', 'rm'],
    summary: 'revoke a token',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('deleteToken', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`revoked ${ctx.arg('id') as string}`]);
    },
  },

  // ── Secrets ─────────────────────────────────────────────────────────────
  {
    path: ['secret', 'ls'],
    summary: 'list secrets (names and projects, never values)',
    list: true,
    async run(ctx) {
      const slugs = new Map<string, string>();
      await ctx.list(
        async (query) => {
          const page = await ctx.call('listSecrets', { query: query as never });
          await loadProjectSlugs(
            ctx,
            page.items.some((s) => s.project_ids.length > 0),
            slugs,
          );
          return page;
        },
        (s) =>
          line(
            s.name,
            `v${s.version}`,
            s.project_ids.length ? `projects ${s.project_ids.map((id) => slugs.get(id) ?? id).join(',')}` : 'global',
            s.used_by?.length ? `used by ${s.used_by.map((u) => u.label).join(', ')}` : s.created_for ? 'unused' : '',
            s.created_for ? 'auto' : '',
            `updated ${s.updated_at}`,
          ),
      );
    },
  },
  {
    path: ['secret', 'cleanup'],
    summary: 'delete auto-created secrets (from pasted values) that nothing uses any more',
    write: true,
    options: { 'dry-run': { type: 'boolean', description: 'only list them' } },
    async run(ctx) {
      const r = await ctx.call('cleanupSecrets', { body: ctx.flag('dry-run') ? { dry_run: true } : {} });
      ctx.print(r, () =>
        ctx.flag('dry-run')
          ? r.unused_secrets.length
            ? r.unused_secrets.map((s) => `would delete ${s}`)
            : ['no unused auto-created secrets']
          : r.deleted_secrets.length
            ? r.deleted_secrets.map((s) => `deleted ${s}`)
            : ['no unused auto-created secrets'],
      );
    },
  },
  {
    path: ['secret', 'set'],
    summary: 'create or replace a secret; the value is read from stdin (or --file), never from the command line',
    args: [{ name: 'name', required: true }],
    options: {
      file: { type: 'string', value: '<path>', description: 'read the value from a file' },
      projects: {
        type: 'string',
        multiple: true,
        value: '<slug,…>',
        description: "projects allowed to use it (kept when omitted; '' = none, by name only)",
      },
    },
    async run(ctx) {
      const file = ctx.str('file');
      const raw = file ? await ctx.io.readFile(file) : await ctx.io.readStdin();
      const value = raw.replace(/\r?\n$/, '');
      if (!value) throw new UsageError('empty value: pipe it on stdin or use --file', ctx.command);
      const given = ctx.strs('projects');
      const projects = given
        .flatMap((p) => p.split(','))
        .map((p) => p.trim())
        .filter(Boolean);
      const s = await ctx.call('putSecret', {
        body: {
          name: ctx.arg('name') as string,
          value,
          // Named but empty takes the secret away from every project; left out keeps them (VM-2464).
          ...(given.length ? { project_ids: projects } : {}),
        },
      });
      ctx.print(s, () => [`stored ${s.name} v${s.version}`]);
    },
  },
  {
    path: ['secret', 'export'],
    summary:
      'export every vault secret (values, projects) into one passphrase-encrypted file for a new master (owner only); the passphrase is read from stdin or --passphrase-file',
    options: {
      output: {
        type: 'string',
        short: 'o',
        value: '<file>',
        description: `target file (default secrets.vibem-secrets, written 0600)`,
      },
      'passphrase-file': { type: 'string', value: '<path>', description: 'read the passphrase from a file' },
      force: { type: 'boolean', description: 'overwrite an existing file' },
    },
    async run(ctx) {
      const target = ctx.str('output') ?? 'secrets.vibem-secrets';
      if (!ctx.flag('force') && (await fileExists(ctx, target))) {
        throw new UsageError(`${target} exists: pass --force or -o <file>`, ctx.command);
      }
      const passphrase = await readPassphrase(ctx);
      const r = await ctx.call('exportSecrets', { body: { passphrase } });
      await ctx.io.writeFile(target, `${JSON.stringify(r.file)}\n`, 0o600);
      const { file: _file, ...summary } = r;
      ctx.print({ ...summary, output: target }, () => [
        `exported ${r.count} secret${r.count === 1 ? '' : 's'} to ${target} (encrypted; keep the passphrase apart from the file)`,
        ...(r.skipped.length ? [`left out (the new master generates its own): ${r.skipped.join(', ')}`] : []),
        ...(r.unreadable.length
          ? [`left out (cannot be decrypted with this master key): ${r.unreadable.join(', ')}`]
          : []),
      ]);
    },
  },
  {
    path: ['secret', 'import'],
    summary:
      'import a file of `vibem secret export` (passphrase on stdin or --passphrase-file); existing names are skipped unless --replace, projects matched by slug',
    args: [{ name: 'file', required: true }],
    write: true,
    options: {
      'dry-run': { type: 'boolean', description: 'only show the plan' },
      replace: { type: 'boolean', description: 'overwrite secrets that exist on this master' },
      'passphrase-file': { type: 'string', value: '<path>', description: 'read the passphrase from a file' },
    },
    async run(ctx) {
      const path = ctx.arg('file') as string;
      let file: unknown;
      try {
        file = JSON.parse(await ctx.io.readFile(path));
      } catch (err) {
        throw new UsageError(`${path} is not a secrets file: ${(err as Error).message}`, ctx.command);
      }
      const passphrase = await readPassphrase(ctx);
      const r = await ctx.call('importSecrets', {
        body: {
          file: file as never,
          passphrase,
          ...(ctx.flag('dry-run') ? { dry_run: true } : {}),
          ...(ctx.flag('replace') ? { replace: true } : {}),
        },
      });
      const verb = (a: string) =>
        r.dry_run ? `would ${a}` : { create: 'created', replace: 'replaced', skip: 'skipped' }[a];
      ctx.print(r, () => [
        ...r.items.map((i) =>
          line(
            verb(i.action) ?? i.action,
            i.name,
            i.reason
              ? `(${i.reason === 'exists' ? 'exists here; --replace overwrites it' : 'generated by the master'})`
              : '',
            i.projects.length ? `projects ${i.projects.join(',')}` : 'global',
            i.missing_projects.length
              ? `missing projects ${i.missing_projects.join(',')} (import them first, then --replace)`
              : '',
          ),
        ),
        `${r.dry_run ? 'plan: ' : ''}${r.created} created, ${r.replaced} replaced, ${r.skipped} skipped`,
      ]);
    },
  },
  {
    path: ['secret', 'rename'],
    summary:
      'rename a secret; settings, accounts, git providers, repos, automations and MCP servers using it follow (or nothing changes)',
    args: [
      { name: 'name', required: true },
      { name: 'new', required: true },
    ],
    write: true,
    async run(ctx) {
      const ref = ctx.arg('name') as string;
      const s = await ctx.call('patchSecret', { params: { name: ref }, body: { name: ctx.arg('new') as string } });
      const users = s.used_by?.map((u) => u.label) ?? [];
      ctx.print(s, () => [
        `renamed ${ref} → ${s.name} v${s.version}`,
        ...(users.length ? [`follow: ${users.join(', ')}`] : []),
        ...(s.project_ids.length ? [`runs of its projects now get $${s.name} instead of $${ref}`] : []),
      ]);
    },
  },
  {
    path: ['secret', 'rm'],
    summary: 'delete a secret',
    args: [{ name: 'name', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteSecret', { params: { name: ctx.arg('name') as string } });
      ctx.print(res, () => [`deleted ${ctx.arg('name') as string}`]);
    },
  },
];

const mirrorLine = (m: Repo['mirrors'][number]) =>
  line(
    m.name,
    m.url,
    m.credential ? `vault ${m.credential}` : 'anonymous',
    m.auto ? 'auto' : 'manual',
    ...(m.public === false ? ['private'] : []),
    ...(m.force ? ['one-way (force)'] : []),
  );

/** `--credential S` / `--credential-value -|@file` → the mirror's `SecretInput`; undefined = not given. */
async function mirrorCredential(ctx: Context): Promise<SecretInput | undefined> {
  return (await credentialValue(ctx)) ?? ctx.str('credential');
}

function mirrorIndex(mirrors: readonly { name: string }[], name: string, ctx: Context): number {
  const at = mirrors.findIndex((m) => m.name.toLowerCase() === name.toLowerCase());
  if (at < 0) {
    const known = mirrors.map((m) => m.name).join(', ') || 'none';
    throw new UsageError(`no mirror ${name} (mirrors: ${known})`, ctx.command);
  }
  return at;
}

/**
 * Per-mirror edits (task VM-870): reads the repo, edits its mirror list and writes the whole list back with If-Match,
 * so the other mirrors keep their URL, credential (by vault name) and auto flag. A concurrent change of the repo
 * (409) is read again and the edit reapplied, at most three times.
 */
async function editMirrors(ctx: Context, edit: (mirrors: Repo['mirrors']) => Record<string, unknown>[]): Promise<Repo> {
  const params = { id: ctx.project(), repo: ctx.arg('repo') as string };
  for (let attempt = 0; ; attempt++) {
    const repo = await ctx.call('getRepo', { params });
    try {
      return await ctx.call(
        'updateRepo',
        { params, body: { mirrors: edit(repo.mirrors) } as never },
        { ifVersion: repo.version },
      );
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'version_conflict' || attempt >= 2) throw err;
    }
  }
}

/** `name=url[,credential=SECRET][,auto][,private]` → a mirror body (task 335, `private` VM-1365). */
function parseMirror(spec: string, command?: Command): Record<string, unknown> {
  const [head, ...flags] = spec.split(',');
  const eq = head?.indexOf('=') ?? -1;
  if (!head || eq <= 0) {
    throw new UsageError(`--mirror ${spec}: expected name=url[,credential=S][,auto][,private]`, command);
  }
  const mirror: Record<string, unknown> = { name: head.slice(0, eq), url: head.slice(eq + 1) };
  for (const f of flags) {
    if (f === 'auto') mirror.auto = true;
    else if (f === 'private') mirror.public = false;
    else if (f.startsWith('credential=')) mirror.credential = f.slice('credential='.length);
    else throw new UsageError(`--mirror ${spec}: unknown option ${f}`, command);
  }
  return mirror;
}

function gitAccountLines(a: {
  mode: string;
  provider: string | null;
  kind: string;
  user: string | null;
  exists: boolean | null;
  tokens: number | null;
  live_runs: number;
  error: string | null;
}): string[] {
  const provider = `${a.kind}${a.provider && a.provider !== a.kind ? ` (${a.provider})` : ''}`;
  const lines =
    a.mode === 'machine'
      ? [
          `machine account ${a.user ?? '?'} on ${provider}: ${a.exists === null ? 'state unknown' : a.exists ? 'exists' : 'not created yet (the next run creates it)'}`,
          `${a.tokens === null ? '' : `${a.tokens} token(s) held · `}${a.live_runs} live run(s)`,
        ]
      : a.mode === 'regular'
        ? [`${provider}: no machine account (regular mode: the node uses the provider token)`]
        : ['no git provider'];
  return a.error ? [...lines, `error: ${a.error}`] : lines;
}

/** The passphrase of a secrets file (VM-1481): `--passphrase-file`, else all of stdin; one trailing newline dropped. */
async function readPassphrase(ctx: Context): Promise<string> {
  const file = ctx.str('passphrase-file');
  const raw = file ? await ctx.io.readFile(file) : await ctx.io.readStdin();
  const passphrase = raw.replace(/\r?\n$/, '');
  if (!passphrase) throw new UsageError('empty passphrase: pipe it on stdin or use --passphrase-file', ctx.command);
  return passphrase;
}

async function fileExists(ctx: Context, path: string): Promise<boolean> {
  try {
    await ctx.io.readFile(path);
    return true;
  } catch {
    return false;
  }
}
