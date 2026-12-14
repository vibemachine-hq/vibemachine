// Permission commands (task VM-897, part of VM-864): what each run type and controller may do — show the effective
// value of every capability with the layer that decided it, set one, apply a preset, list what differs from the shipped
// defaults. Writes go to the global layer (--global) or a project's layer; only the owner may change permissions.
import {
  CAPABILITIES,
  CAPABILITY_GROUPS,
  PERMISSION_PRESETS,
  PERMISSION_ROLES,
  PERMISSION_VALUES,
  presetDoc,
  replaceRoleDocPatch,
  type PermissionPreset,
  type PermissionRole,
  type PermissionRoleDoc,
} from '@vibem/shared/light';
import type { PermissionsView } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { line } from '../output.js';
import { parseDuration } from './admin.js';

const projectOpt: OptionSpec = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
};
const scope = {
  global: { type: 'boolean', description: 'the global layer instead of a project' },
  project: projectOpt,
} as const satisfies Record<string, OptionSpec>;
const roleOpt: OptionSpec = {
  type: 'string',
  value: '<role>',
  description: `one role (${PERMISSION_ROLES.join(', ')})`,
};

/** `--for`, `--until`, `--yes` of writes that grant (task VM-900). */
const grantOpts = {
  for: { type: 'string', value: '<duration>', description: 'expire the grant after this long (2h, 90m, 1h30m)' },
  until: { type: 'string', value: '<time>', description: 'expire the grant at this time (ISO 8601)' },
  yes: { type: 'boolean', description: 'confirm a dangerous grant (the master refuses it otherwise)' },
} as const satisfies Record<string, OptionSpec>;

/** The expiry of `--for`/`--until` as an ISO time; undefined = none. */
function expiry(ctx: Context): string | undefined {
  const forRaw = ctx.str('for');
  const untilRaw = ctx.str('until');
  if (forRaw !== undefined && untilRaw !== undefined) throw new UsageError('--for or --until, not both', ctx.command);
  if (forRaw !== undefined) {
    const minutes = parseDuration(forRaw);
    if (!minutes || minutes <= 0) throw new UsageError(`--for ${forRaw}: e.g. 2h, 90m, 1h30m`, ctx.command);
    return new Date(Date.now() + minutes * 60_000).toISOString();
  }
  if (untilRaw !== undefined) {
    const t = Date.parse(untilRaw);
    if (!Number.isFinite(t) || t <= Date.now()) {
      throw new UsageError(`--until ${untilRaw}: a future ISO 8601 time`, ctx.command);
    }
    return new Date(t).toISOString();
  }
  return undefined;
}

const DANGER_WARNING =
  'warning: this grants dangerous capabilities (secret values, host exec, push to main, danger switches, gates): ' +
  'a prompt-injected or misbehaving agent could act as you. Grant it for a short, supervised time only.';

function role(ctx: Context, raw: string | undefined): PermissionRole | undefined {
  if (raw === undefined) return undefined;
  const r = PERMISSION_ROLES.find((x) => x === raw);
  if (!r) throw new UsageError(`unknown role ${raw}: ${PERMISSION_ROLES.join(' | ')}`, ctx.command);
  return r;
}

/** `tasks.note`, `tasks.*` or `*` → the path inside the role's document. */
function capabilityPath(ctx: Context, raw: string): string[] {
  if (raw === '*') return ['*'];
  const [group, action, ...rest] = raw.split('.');
  if (!group || !action || rest.length > 0 || !CAPABILITY_GROUPS.includes(group)) {
    throw new UsageError(
      `unknown capability ${raw}: <group>.<action>, <group>.* or * (vibem permissions show)`,
      ctx.command,
    );
  }
  if (action !== '*' && !CAPABILITIES.some((c) => c.id === raw)) {
    const known = CAPABILITIES.filter((c) => c.group === group).map((c) => c.action);
    throw new UsageError(`unknown capability ${raw} (${group}: ${known.join(', ')}, *)`, ctx.command);
  }
  return [group, action];
}

/** The project to show: -p, else $VIBEM_PROJECT; --global shows the global layer alone. */
function shownProject(ctx: Context): string | undefined {
  if (ctx.flag('global')) return undefined;
  return ctx.str('project') ?? ctx.settings.project ?? undefined;
}

type ViewEntry = PermissionsView['roles'][number]['entries'][number];

/** Where an entry's value comes from: the shipped default or a layer's key (VM-897). */
function fromText(e: ViewEntry): string {
  return e.source === 'default' ? 'default' : `${e.source} ${e.key}`;
}

/** The danger preset that set it (VM-1928: `set by allow_all (global) until <t>`), or danger mode opening it. */
function widenedText(e: ViewEntry): string {
  const w = e.widened_by;
  if (!w) return '';
  // A preset's expiry is the entry's own (shown beside it).
  const until = w.until && w.until !== e.until ? ` until ${w.until}` : '';
  return `${w.switch === 'danger_mode' ? 'opened' : 'set'} by ${w.switch} (${w.layer})${until}`;
}

function viewLines(view: PermissionsView, onlyChanged: boolean): string[] {
  const out: string[] = [];
  for (const r of view.roles) {
    const entries = onlyChanged ? r.entries.filter((e) => e.value !== e.default) : r.entries;
    if (onlyChanged && entries.length === 0) continue;
    out.push(`${r.role}  ${r.label}${r.changed ? `  (${r.changed} changed)` : ''}`);
    for (const e of entries) {
      out.push(
        `  ${line(
          e.capability,
          onlyChanged ? `${e.default} -> ${e.value}` : e.value,
          fromText(e),
          e.until ? `until ${e.until}` : '',
          widenedText(e),
          e.danger && (e.value !== 'deny' || e.widened_by) ? 'DANGER' : '',
        )}`,
      );
    }
  }
  if (out.length === 0) out.push(onlyChanged ? 'every role has the shipped defaults' : 'no roles');
  return out;
}

/** A cell's source mark in the table: default none, global `g`, project `p`, a danger switch `!`; `~` = expires. */
function cellText(e: ViewEntry): string {
  const value = e.widened_by ? 'allow' : e.value;
  const mark = e.widened_by ? '!' : e.source === 'global' ? 'g' : e.source === 'project' ? 'p' : '';
  const expires = (e.widened_by ? e.widened_by.until : e.until) ? '~' : '';
  return `${value}${mark}${expires}`;
}

/**
 * `--table` (VM-1927): one table role × capability — a row per capability, a column per role, each cell the value
 * with its source mark — then every cell not from the shipped default with its source and expiry.
 */
function tableLines(view: PermissionsView, onlyChanged: boolean): string[] {
  const roles = view.roles;
  const byRole = roles.map((r) => new Map(r.entries.map((e) => [e.capability, e])));
  const caps = CAPABILITIES.filter((c) =>
    byRole.some((m) => {
      const e = m.get(c.id);
      return !!e && (!onlyChanged || e.value !== e.default || !!e.widened_by);
    }),
  );
  if (caps.length === 0) return [onlyChanged ? 'every role has the shipped defaults' : 'no roles'];
  const rows = [
    ['capability', ...roles.map((r) => r.role)],
    ...caps.map((c) => [c.id, ...byRole.map((m) => (m.get(c.id) ? cellText(m.get(c.id)!) : '-'))]),
  ];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  const out = rows.map((row) =>
    row
      .map((cell, i) => cell.padEnd(widths[i]!))
      .join('  ')
      .trimEnd(),
  );
  out.push(
    '',
    'source: none = shipped default, g = global layer, p = project layer, ! = set by a danger preset (or opened by danger mode);',
  );
  out.push('~ = expires. Sources other than the default:');
  const notes: string[] = [];
  for (const r of roles) {
    for (const e of r.entries) {
      if (e.source === 'default' && !e.widened_by) continue;
      if (!caps.some((c) => c.id === e.capability)) continue;
      notes.push(
        `  ${line(r.role, e.capability, e.value, e.source === 'default' ? '' : fromText(e), e.until ? `until ${e.until}` : '', widenedText(e))}`,
      );
    }
  }
  out.push(...(notes.length ? notes : ['  none']));
  return out;
}

async function show(ctx: Context, onlyChanged: boolean, table = false): Promise<void> {
  const r = role(ctx, ctx.str('role'));
  const run = ctx.str('run');
  const project = run ? undefined : shownProject(ctx);
  const view = await ctx.call('getPermissions', {
    query: {
      ...(r && !run ? { role: r } : {}),
      ...(project ? { project } : {}),
      ...(run ? { run } : {}),
      ...(onlyChanged ? { changed: '1' } : {}),
    },
  } as never);
  const where = view.project_id ? `project ${project ?? view.project_id}` : 'global';
  const head = run
    ? `permissions of run ${run} (${view.fixed_at ? `fixed at its start, ${view.fixed_at}` : 'live: no snapshot'})`
    : `permissions (${where} layer over the shipped defaults)`;
  ctx.print(view, () => [head, ...(table ? tableLines(view, onlyChanged) : viewLines(view, onlyChanged))]);
}

async function patchLayer(ctx: Context, patch: Record<string, unknown>, ifVersion?: number) {
  const options = ifVersion !== undefined ? { ifVersion } : {};
  // A dangerous grant needs the owner's explicit confirmation (task VM-900).
  const query = ctx.flag('yes') ? { query: { confirm_danger: true } } : {};
  return ctx.flag('global')
    ? await ctx.call('patchConfig', { body: patch, ...query } as never, options)
    : await ctx.call('patchProjectConfig', { params: { id: ctx.project() }, body: patch, ...query } as never, options);
}

export const permissionCommands: Command[] = [
  {
    path: ['permissions', 'show'],
    summary:
      'effective permissions per run type and controller: value, the layer that decided it and a danger switch that opens it',
    options: {
      ...scope,
      role: roleOpt,
      run: { type: 'string', value: '<id>', description: 'a run’s permissions, as fixed at its start' },
      changed: { type: 'boolean', description: 'only what differs from the defaults' },
      table: {
        type: 'boolean',
        description: 'one table role x capability, with each value’s source and expiry (danger switches too)',
      },
    },
    async run(ctx) {
      await show(ctx, ctx.flag('changed'), ctx.flag('table'));
    },
  },
  {
    path: ['permissions', 'diff'],
    summary: 'what differs from the shipped defaults (default -> value, and where it is set)',
    options: { ...scope, role: roleOpt },
    async run(ctx) {
      await show(ctx, true);
    },
  },
  {
    path: ['permissions', 'set'],
    summary: 'set a capability of a role: allow | deny | ask | default (owner only; --global or a project layer)',
    args: [
      { name: 'role', required: true },
      { name: 'capability', required: true },
      { name: 'value', required: true },
    ],
    write: true,
    options: { ...scope, ...grantOpts },
    async run(ctx) {
      const r = role(ctx, ctx.arg('role') as string)!;
      const path = capabilityPath(ctx, ctx.arg('capability') as string);
      const raw = ctx.arg('value') as string;
      if (raw !== 'default' && !(PERMISSION_VALUES as readonly string[]).includes(raw)) {
        throw new UsageError(`value is ${PERMISSION_VALUES.join(', ')} or default`, ctx.command);
      }
      const value = raw === 'default' ? null : raw;
      const leaf = path.reduceRight<unknown>((acc, key) => ({ [key]: acc }), value);
      const dangerous =
        value === 'allow' &&
        CAPABILITIES.some(
          (c) => c.danger && (path[0] === '*' || (c.group === path[0] && (path[1] === '*' || c.action === path[1]))),
        );
      if (dangerous) ctx.io.err(DANGER_WARNING);
      if (dangerous && !ctx.flag('yes')) {
        throw new UsageError('a dangerous grant: add --yes to confirm (and --for 2h to let it expire)', ctx.command);
      }
      const until = expiry(ctx);
      if (until && value === null) throw new UsageError('--for/--until go with allow, deny or ask', ctx.command);
      const key = path.join('.');
      // Setting a value without an expiry drops an old one; default drops both.
      const patch = { permissions: { [r]: leaf }, permissions_until: { [r]: { [key]: until ?? null } } };
      const doc = await patchLayer(ctx, patch);
      ctx.print(doc, () => [
        `${r} ${key} = ${value ?? 'default'}${until ? ` until ${until}` : ''} (${doc.layer} config v${doc.version})`,
      ]);
    },
  },
  {
    path: ['permissions', 'preset'],
    summary: `apply a preset to a role's layer document: ${PERMISSION_PRESETS.join(' | ')} (owner only)`,
    args: [
      { name: 'role', required: true },
      { name: 'preset', required: true },
    ],
    write: true,
    options: { ...scope, ...grantOpts },
    async run(ctx) {
      const r = role(ctx, ctx.arg('role') as string)!;
      const preset = PERMISSION_PRESETS.find((p) => p === ctx.arg('preset')) as PermissionPreset | undefined;
      if (!preset) throw new UsageError(`unknown preset: ${PERMISSION_PRESETS.join(' | ')}`, ctx.command);
      const layer = ctx.flag('global')
        ? await ctx.call('getConfig', { query: {} } as never)
        : await ctx.call('getProjectConfig', { params: { id: ctx.project() }, query: {} } as never);
      const current = (layer.data as { permissions?: Partial<Record<PermissionRole, PermissionRoleDoc>> })
        .permissions?.[r];
      if (preset === 'full') ctx.io.err(DANGER_WARNING);
      if (preset === 'full' && !ctx.flag('yes')) {
        throw new UsageError('the full preset is dangerous: add --yes to confirm (and --for 2h)', ctx.command);
      }
      const until = expiry(ctx);
      if (until && preset !== 'full') throw new UsageError('--for/--until go with the full preset', ctx.command);
      // A preset replaces the role's document: its expiries go with it (the full preset's `*` may get one).
      const patch = {
        ...replaceRoleDocPatch(current, r, presetDoc(preset, r)),
        permissions_until: { [r]: until ? { '*': until } : null },
      };
      const doc = await patchLayer(ctx, patch, layer.version > 0 ? layer.version : undefined);
      ctx.print(doc, () => [
        `${r}: preset ${preset}${until ? ` until ${until}` : ''} (${doc.layer} config v${doc.version})`,
      ]);
    },
  },
];
