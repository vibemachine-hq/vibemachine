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

function viewLines(view: PermissionsView, onlyChanged: boolean): string[] {
  const out: string[] = [];
  for (const r of view.roles) {
    const entries = onlyChanged ? r.entries.filter((e) => e.value !== e.default) : r.entries;
    if (onlyChanged && entries.length === 0) continue;
    out.push(`${r.role}  ${r.label}${r.changed ? `  (${r.changed} changed)` : ''}`);
    for (const e of entries) {
      const from = e.source === 'default' ? 'default' : `${e.source} ${e.key}`;
      out.push(
        `  ${line(
          e.capability,
          onlyChanged ? `${e.default} -> ${e.value}` : e.value,
          from,
          e.danger && e.value !== 'deny' ? 'DANGER' : '',
        )}`,
      );
    }
  }
  if (out.length === 0) out.push(onlyChanged ? 'every role has the shipped defaults' : 'no roles');
  return out;
}

async function show(ctx: Context, onlyChanged: boolean): Promise<void> {
  const r = role(ctx, ctx.str('role'));
  const project = shownProject(ctx);
  const view = await ctx.call('getPermissions', {
    query: {
      ...(r ? { role: r } : {}),
      ...(project ? { project } : {}),
      ...(onlyChanged ? { changed: '1' } : {}),
    },
  } as never);
  const where = view.project_id ? `project ${project}` : 'global';
  ctx.print(view, () => [`permissions (${where} layer over the shipped defaults)`, ...viewLines(view, onlyChanged)]);
}

async function patchLayer(ctx: Context, patch: Record<string, unknown>, ifVersion?: number) {
  const options = ifVersion !== undefined ? { ifVersion } : {};
  return ctx.flag('global')
    ? await ctx.call('patchConfig', { body: patch } as never, options)
    : await ctx.call('patchProjectConfig', { params: { id: ctx.project() }, body: patch } as never, options);
}

export const permissionCommands: Command[] = [
  {
    path: ['permissions', 'show'],
    summary: 'effective permissions per run type and controller: value and the layer that decided it',
    options: {
      ...scope,
      role: roleOpt,
      changed: { type: 'boolean', description: 'only what differs from the defaults' },
    },
    async run(ctx) {
      await show(ctx, ctx.flag('changed'));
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
    options: scope,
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
      const doc = await patchLayer(ctx, { permissions: { [r]: leaf } });
      ctx.print(doc, () => [`${r} ${path.join('.')} = ${value ?? 'default'} (${doc.layer} config v${doc.version})`]);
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
    options: scope,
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
      const patch = replaceRoleDocPatch(current, r, presetDoc(preset, r));
      const doc = await patchLayer(ctx, patch, layer.version > 0 ? layer.version : undefined);
      ctx.print(doc, () => [`${r}: preset ${preset} (${doc.layer} config v${doc.version})`]);
    },
  },
];
