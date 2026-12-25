/**
 * Platform settings by intent (task 548, owner feedback 531): the config keys in the metadata's intent groups
 * (`SETTING_GROUPS`: How agents work, Work cycle, Limits …), each key a `SettingField`. **Basic**
 * (default; VM-1758: about ten controls — work cycle, model table, limit policy, daily budget, run access ladder,
 * verification level, guard level, timezone and quiet hours, a line for the notifications) shows only the groups holding one,
 * each card linking to its full section (`?advanced=1&group=<id>`); **Advanced** (`?advanced=1`, so links and search
 * can open it) shows every key. Groups can carry presets (test cadence Balanced / Thorough / Cheap) and extra cards
 * (scheduler state, account priority, trusted networks). Keys with their own section (MCP, Skills, Prompt builder) link
 * there instead of repeating, except those a subgroup shows (VM-1646: the Work cycle section's Cycle, Tests, Dev,
 * Parallelism, Time, Review and merge — `SETTING_SUBGROUPS`), each subgroup with an optional note under its title.
 * The Internal tuning group (VM-1731, id `advanced`: database health, the self-test watch, memory placement, git proxy
 * limits, context budgets, vibem MCP tools, permission expiry) is a collapsed section at the end in both views, with
 * every key of it; a `?setting=` link to one of its keys opens it.
 * The Schedule block (VM-1736) holds the owner timezone and every time of day in it: the timezone row, its first, says
 * the zone of them all (an unset one is UTC) and offers this browser's; the first time staged while none is set fills
 * it in.
 */
import {
  isRunAccessKey,
  SCHEDULE_TIME_KEYS,
  SETTING_GROUPS,
  SETTING_SUBGROUPS,
  settingMeta,
  settingsIndex,
  type SettingGroup,
  type SettingMeta,
} from '@vibem/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import { Card, CardHeader, SCROLL_FADE } from '../../ui/kit.js';
import { GlossaryText } from '../../ui/Glossary.js';
import { flash, holdInView } from '../../ui/scroll.js';
import { Button, Segmented } from '../controls.js';
import { configValue, stageValue } from './GeneralSettings.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { onIntegrationsPage, settingHome } from '../../ui/settingHomes.js';
import { plainSetting, useCatalogText, useKitMode } from '../../ui/simple.js';
import { useSimple } from '../../ui/uiMode.js';
import { GateHooks } from './GateHooks.js';
import { isGateHookKey } from './gateHooksModel.js';
import { GuardLimits } from './GuardLimits.js';
import { isGuardLimitKey } from './guardLimitsModel.js';
import { ContextLimitsTable } from './ContextLimits.js';
import { MasterOnlyNote, MasterOnlyTarget, masterOnlyKey, storedMasterOnly } from './MasterOnlyNote.js';
import { RunAccessLadder } from './RunAccessLadder.js';
import { useStorageUseHints } from './StorageUse.js';
import { runLengthHint } from './WorkCycle.js';

/** Keys edited in their own settings section, with where. */
export const DEDICATED: readonly { prefix: string; section: string; label: string }[] = [
  { prefix: 'mcp', section: 'mcp', label: 'MCP' },
  { prefix: 'skills', section: 'skills', label: 'Skills' },
  { prefix: 'prompt_builder', section: 'prompts', label: 'Prompt builder' },
];

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}.`);

export interface Preset {
  id: string;
  label: string;
  hint: string;
  values: Readonly<Record<string, unknown>>;
}

/** Test cadence presets (the cadence group). Balanced = the defaults. */
export const CADENCE_PRESETS: readonly Preset[] = [
  {
    id: 'balanced',
    label: 'Balanced',
    hint: 'direct mode: a dev phase of at most 4 h',
    values: {
      'cycle.max_hours': 4,
      require_test_verification: true,
    },
  },
  {
    id: 'thorough',
    label: 'Thorough',
    hint: 'direct mode: dev phases of at most 2 h — faster feedback, more test passes',
    values: {
      'cycle.max_hours': 2,
      require_test_verification: true,
    },
  },
  {
    id: 'cheap',
    label: 'Cheap',
    hint: 'direct mode: dev phases of up to 12 h — fewer, fuller test passes',
    values: {
      'cycle.max_hours': 12,
      require_test_verification: true,
    },
  },
];

const GROUP_PRESETS: Partial<Record<SettingGroup, readonly Preset[]>> = { cadence: CADENCE_PRESETS };

/** The preset whose values all match, or null (custom). */
export function activePreset(presets: readonly Preset[], valueOf: (path: string) => unknown): Preset | null {
  return (
    presets.find((p) => Object.entries(p.values).every(([k, v]) => JSON.stringify(valueOf(k)) === JSON.stringify(v))) ??
    null
  );
}

/** This browser's IANA timezone, or null when it has none. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** The Schedule block's keys holding a time of day (in the owner timezone, VM-1736). */
export const OWNER_TIME_KEYS: readonly string[] = SCHEDULE_TIME_KEYS.filter((k) => {
  const kind = settingMeta(k)?.control.kind;
  return kind === 'time' || kind === 'time_range';
});

/** The zone a Schedule time is in: the timezone set (or staged), else UTC — what the master reads (VM-1736). */
export function scheduleZone(tz: unknown): { zone: string; set: boolean } {
  return typeof tz === 'string' && tz ? { zone: tz, set: true } : { zone: 'UTC', set: false };
}

/**
 * The timezone to stage with an edit (VM-1736: filled from the browser on first save): a time of the Schedule block
 * set to a value while no timezone is set or staged gets this browser's zone; else null.
 */
export function autoTimeZone(
  path: string,
  edit: PendingEdit,
  current: { tz: unknown; staged: boolean },
  browser: string | null,
): string | null {
  if (!browser || current.staged || scheduleZone(current.tz).set) return null;
  if (!OWNER_TIME_KEYS.includes(path) || edit.kind !== 'set' || edit.invalid) return null;
  const v = edit.value;
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) return null;
  return browser;
}

/** The group whose keys show only in the collapsed Internal tuning section (VM-1731). */
export const COLLAPSED_GROUP: SettingGroup = 'advanced';

/** The intent group of a key (record leaves take their nearest indexed parent); undefined for an unknown key. */
export function groupOfKey(path: string): SettingGroup | undefined {
  const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));
  const parts = path.split('.');
  for (let i = parts.length; i > 0; i--) {
    const m = meta.get(parts.slice(0, i).join('.'));
    if (m) return m.group;
  }
  return undefined;
}

/** The rows below a key that is no setting itself (`history.retention_days` → `….task`, …); none for a setting. */
export function settingsBelow(key: string, rows: readonly Pick<ConfigRow, 'path'>[]): string[] {
  if (settingMeta(key) || settingsIndex().some((e) => e.path === key) || rows.some((r) => r.path === key)) return [];
  return rows.filter((r) => r.path.startsWith(`${key}.`)).map((r) => r.path);
}

/**
 * A row's metadata: its own, else its nearest indexed parent's (record leaves such as `notifications.routes.x.y` or
 * `model_policy.rules.0` — their group and subgroup too, VM-1841).
 */
export function metaLookup(): (path: string) => SettingMeta | undefined {
  const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));
  return (path) => {
    if (meta.has(path)) return meta.get(path);
    const parts = path.split('.');
    for (let i = parts.length - 1; i > 0; i--) {
      const m = meta.get(parts.slice(0, i).join('.'));
      if (m) return m;
    }
    return undefined;
  };
}

/**
 * Metadata groups → the rows shown in each (Basic or all), in registry order; dedicated keys left out. The collapsed
 * Advanced group always lists all its rows: its section is closed instead (VM-1731).
 */
export function groupRows(
  rows: readonly ConfigRow[],
  advanced: boolean,
): { group: SettingGroup; shown: ConfigRow[]; hidden: number }[] {
  const metaOf = metaLookup();
  const by = new Map<SettingGroup, { shown: ConfigRow[]; hidden: number }>();
  for (const r of rows) {
    const m = metaOf(r.path);
    // A dedicated section's key shows here only when a subgroup lists it (VM-1646).
    if (!m?.subgroup && DEDICATED.some((d) => under(r.path, d.prefix))) continue;
    // Integration roles and issue intake are edited on the Integrations page (VM-1757).
    if (onIntegrationsPage(r.path)) continue;
    const g: SettingGroup = m?.group ?? 'advanced';
    const slot = by.get(g) ?? { shown: [], hidden: 0 };
    if (advanced || m?.basic || g === COLLAPSED_GROUP) slot.shown.push(r);
    else slot.hidden++;
    by.set(g, slot);
  }
  return SETTING_GROUPS.map((g) => ({ group: g.id, ...(by.get(g.id) ?? { shown: [], hidden: 0 }) }));
}

export function SettingsGroups({
  rows,
  editing,
  extras = {},
  replaced = [],
  hints,
  subgroupNotes = {},
  subgroupLeads = {},
  advancedByDefault = false,
  layer = 'global',
  wholeMaster = layer === 'global',
  sectionHref = (section: string) => `/settings/${section}`,
  dangerHref,
  inheritHref,
}: {
  /** The layer this page edits (task 550: project settings use the same groups). */
  layer?: 'global' | 'project';
  /** Whether the layer may hold the keys that work only for the whole master (VM-2840): not an ordinary project's. */
  wholeMaster?: boolean;
  /** Link to a dedicated settings section (MCP, Skills, Prompt builder) of this page. */
  sectionHref?: (section: string) => string;
  dangerHref?: string;
  inheritHref?: (path: string) => string;
  /** Advanced unless `?advanced=0` (old "All keys" links). */
  advancedByDefault?: boolean;
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  /** A line under a key's control (e.g. the scheduler's effective state). */
  hints?: Readonly<Record<string, ReactNode>>;
  /** Cards shown under a group: a node in both views, a function for the view (`advanced`: Advanced is shown). */
  extras?: Partial<Record<SettingGroup, ReactNode | ((advanced: boolean) => ReactNode)>>;
  /** Keys an `extras` card edits (VM-361): their generic row is left out, so a key has one editor. */
  replaced?: readonly string[];
  /** A line under a subgroup's title, by subgroup id (VM-1646: the live cycle line, the parallelism note). */
  subgroupNotes?: Readonly<Record<string, ReactNode>>;
  /** Advanced: an editor at the top of a subgroup, by subgroup id (VM-2780: the model table). */
  subgroupLeads?: Readonly<Record<string, ReactNode>>;
}) {
  const [params, setParams] = useLiveSearchParams();
  // The key whose provenance is open under its row (VM-405).
  const [explained, setExplained] = useState<string | null>(null);
  // The Advanced view a link opens in simple mode reads in its words too (VM-3049).
  const mode = useKitMode();
  const words = useCatalogText();
  const flag = params.get('advanced');
  // `?setting=<key>` (search results, "Platform setting" links) jumps to the key, opening Advanced if needed.
  const asked = params.get('setting');
  // A parent key (`history.retention_days`, the About page's database table) means the settings below it (VM-2518).
  const below = asked ? settingsBelow(asked, rows) : [];
  const target = below[0] ?? asked;
  // A key no setting has (a stale link from History/Activity, a renamed key) gets a note and leaves Basic/Advanced
  // as they were (VM-413). Judged once the rows are there: the index has every key of the schema, rows the values.
  // A per-mode group's default (`network.default.allow`, VM-1923) is a setting too: the folded row the page shows.
  const targetMeta = target ? settingMeta(target) : undefined;
  // A whole-master key (VM-2840) has no row in a project: a stored one is in the note, another gets a link.
  const targetMaster = !!target && !wholeMaster && masterOnlyKey(target) !== null;
  // A key edited on the Integrations page (VM-1757) or in its own section (VM-2595): a note links there instead of a row.
  const targetHome =
    target &&
    !targetMaster &&
    (onIntegrationsPage(target) || replaced.includes(target) || !rows.some((r) => r.path === target))
      ? settingHome(target)
      : null;
  const unknownTarget =
    !!target &&
    rows.length > 0 &&
    !targetMeta &&
    !settingsIndex().some((e) => e.path === target) &&
    !rows.some((r) => r.path === target);
  // A key of the Internal tuning section opens that section, not the Advanced view (VM-1731).
  const targetCollapsed =
    !!target &&
    !unknownTarget &&
    !targetHome &&
    !targetMaster &&
    (targetMeta?.group ?? groupOfKey(target)) === COLLAPSED_GROUP;
  const targetHidden =
    !!target &&
    !unknownTarget &&
    !targetHome &&
    !targetMaster &&
    !targetCollapsed &&
    !(targetMeta?.basic ?? settingsIndex().some((e) => e.path === target && e.meta.basic));
  const advanced = flag === '1' || (flag !== '0' && (advancedByDefault || targetHidden));
  const [collapsedOpen, setCollapsedOpen] = useState(targetCollapsed);
  // `?group=<id>` (a Basic card's "All … settings" link, VM-1758): the group's section in the Advanced view.
  const groupTarget = params.get('group');
  // A second click on the same link of the group list jumps again.
  const [jumps, setJumps] = useState(0);
  // Simple mode (VM-1779): the Basic keys only, no Basic/Advanced switch and no Internal tuning; a link that opens
  // Advanced (`?advanced=1`, a hidden key) or a key of Internal tuning still shows it.
  const simple = useSimple() && !advanced && !targetCollapsed;
  useEffect(() => {
    if (targetCollapsed) setCollapsedOpen(true);
  }, [targetCollapsed, target]);
  useEffect(() => {
    if (!target || rows.length === 0) return;
    const found = (below.length ? below : [target]).flatMap((key) => [
      ...document.querySelectorAll(`[data-setting="${CSS.escape(key)}"]`),
    ]);
    const el = found[0];
    if (!el) return;
    // Held in view while the groups above it still load (VM-1374): a single jump could end off screen.
    const release = holdInView(el, { block: 'center' });
    for (const e of below.length ? found : [el]) flash(e);
    return release;
    // `below` follows from `asked` and the rows.
  }, [asked, target, rows.length, collapsedOpen]);
  useEffect(() => {
    if (!groupTarget || target || rows.length === 0) return;
    // The closed section opens on the way (VM-2780).
    if (groupTarget === COLLAPSED_GROUP) setCollapsedOpen(true);
    const el = document.getElementById(`group-${groupTarget}`);
    return el ? holdInView(el, { block: 'start' }) : undefined;
  }, [groupTarget, target, rows.length, jumps]);
  const setAdvanced = (on: boolean) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('setting');
        next.delete('group');
        if (on) next.set('advanced', '1');
        else if (advancedByDefault) next.set('advanced', '0');
        else next.delete('advanced');
        return next;
      },
      { replace: true },
    );
  };
  // Run access (VM-1755): its keys are edited by the ladder at the top of the Safety group, not as rows there.
  const ladder = rows.some((r) => isRunAccessKey(r.path));
  const groups = groupRows(
    rows.filter(
      (r) =>
        !replaced.includes(r.path) &&
        (wholeMaster || masterOnlyKey(r.path) === null) &&
        !(ladder && isRunAccessKey(r.path)) &&
        // Edited by their own blocks in the Safety group (VM-2824).
        !isGateHookKey(r.path) &&
        !isGuardLimitKey(r.path),
    ),
    advanced,
  );
  // The counts are of the Basic/Advanced view; the collapsed section says its own.
  const viewGroups = groups.filter((g) => g.group !== COLLAPSED_GROUP);
  const total = viewGroups.reduce((n, g) => n + g.shown.length + g.hidden, 0);
  const valueOf = (path: string) => configValue(rows, editing, path);
  // What each Storage and retention row holds now (VM-1737): master-wide, so on the global settings only.
  const retentionOf = metaLookup();
  const storageHints = useStorageUseHints(
    layer === 'global' && rows.some((r) => retentionOf(r.path)?.group === 'retention'),
  );
  // Each run length says what it means for the end of a run (VM-1646), next to the hints the page passes.
  const allHints: Record<string, ReactNode> = { ...storageHints, ...hints };
  for (const r of rows) {
    if (!/^modes\.[^.]+\.max_run_minutes$/.test(r.path) || allHints[r.path]) continue;
    const line = runLengthHint(valueOf(r.path));
    if (line) allHints[r.path] = <span className="text-[12px] text-tx3">{line}</span>;
  }
  // The Schedule block (VM-1736): its first row, the timezone, says once which zone every time is in (VM-2814) and
  // offers this browser's.
  const tz = scheduleZone(valueOf('schedule.timezone'));
  const browser = browserTimeZone();
  const tzStaged = editing.pending.has('schedule.timezone');
  if (!allHints['schedule.timezone']) {
    allHints['schedule.timezone'] = (
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx3">
        <span>
          {tz.set
            ? tzStaged
              ? `Every time in this block will be in ${tz.zone}.`
              : `Every time in this block is in ${tz.zone}.`
            : 'Not set: every time in this block is UTC.'}
        </span>
        {browser && browser !== tz.zone ? (
          <Button onClick={() => stageValue(rows, editing, 'schedule.timezone', browser)}>
            {`Use ${browser} (this browser)`}
          </Button>
        ) : null}
      </span>
    );
  }
  const onEdit = (path: string, e: PendingEdit) => {
    editing.edit(path, e);
    const auto = autoTimeZone(path, e, { tz: valueOf('schedule.timezone'), staged: tzStaged }, browser);
    if (auto) editing.edit('schedule.timezone', { kind: 'set', value: auto });
  };
  const table = (list: ConfigRow[]) => (
    <ConfigTable
      rows={list}
      allRows={rows}
      layer={layer}
      dangerHref={dangerHref}
      inheritHref={inheritHref}
      pending={editing.pending}
      // The label opens the key's provenance under its row (VM-405): no button that does nothing.
      selected={explained}
      onSelect={setExplained}
      explainInline
      reveal={target}
      onEdit={onEdit}
      onUndo={editing.undo}
      errors={editing.fieldErrors}
      saving={editing.saving}
      hints={allHints}
    />
  );
  // The Safety rows with the gate webhooks after the gated actions and the guard limits after the level (VM-2824).
  const safetyTable = (list: ConfigRow[]) => {
    const parts: ReactNode[] = [];
    let from = 0;
    const cut = (path: string, block: ReactNode) => {
      const at = list.findIndex((r) => r.path === path) + 1;
      if (at === 0) return;
      parts.push(
        <div key={path} className={from ? 'border-t border-bd' : ''}>
          {table(list.slice(from, at))}
        </div>,
        block,
      );
      from = at;
    };
    cut('gates', <GateHooks key="gate_hooks" rows={rows} editing={editing} layer={layer} inheritHref={inheritHref} />);
    cut('guards.level', <GuardLimits key="guard_limits" rows={rows} editing={editing} layer={layer} />);
    const rest = list.slice(from);
    return (
      <>
        {parts}
        {rest.length ? <div className={from ? 'border-t border-bd' : ''}>{table(rest)}</div> : null}
      </>
    );
  };
  const metaByPath = metaLookup();
  // A Basic card's link to its group in the Advanced view (VM-1758).
  const fullHref = (group: SettingGroup) => {
    const next = new URLSearchParams(params);
    next.delete('setting');
    next.set('advanced', '1');
    next.set('group', group);
    return `?${next.toString()}`;
  };
  const fullLink = (group: SettingGroup, title: string) => (
    <Link
      className="text-[12px] whitespace-nowrap text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
      to={fullHref(group)}
      aria-label={`All ${title} settings`}
      data-testid={`full-section-${group}`}
    >
      All settings ›
    </Link>
  );
  const extraFor = (group: SettingGroup): ReactNode => {
    const e = extras[group];
    return typeof e === 'function' ? e(advanced) : e;
  };
  // Basic leaves out the groups with no Basic control (VM-1758); one line at the end leads to them.
  const hiddenGroups = groups.filter(
    (g) =>
      g.group !== COLLAPSED_GROUP &&
      g.shown.length === 0 &&
      g.hidden > 0 &&
      !extraFor(g.group) &&
      !(g.group === 'safety' && ladder),
  ).length;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {simple ? (
        <p className="text-[12px] text-tx3" data-testid="settings-simple-note">
          The settings most owners change. Expert mode shows every setting.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label="Settings shown"
            value={advanced ? 'advanced' : 'basic'}
            options={['basic', 'advanced'] as const}
            labels={{ basic: 'Basic', advanced: 'Advanced' }}
            onChange={(v) => setAdvanced(v === 'advanced')}
          />
          <span className="text-[12px] text-tx3">
            {advanced
              ? layer === 'project'
                ? `All ${total} settings. A value set here wins over the platform value.`
                : `All ${total} settings. Global values apply to every project unless it overrides them.`
              : `The settings most owners change, each with a link to its full section; all ${total} under Advanced.`}
          </span>
        </div>
      )}
      {advanced ? (
        <nav
          aria-label="Groups of settings"
          className={`flex min-w-0 gap-1.5 md:flex-wrap max-md:overflow-x-auto max-md:pb-1 ${SCROLL_FADE}`}
        >
          {groups
            .filter((g) => g.shown.length > 0 || extraFor(g.group) || (g.group === 'safety' && ladder))
            .map((g) => (
              <Link
                key={g.group}
                to={fullHref(g.group)}
                replace
                onClick={() => setJumps((n) => n + 1)}
                className="inline-flex h-7 shrink-0 items-center rounded-full border border-bd bg-s1 px-3 text-[12px] whitespace-nowrap text-tx2 hover:bg-s2 hover:text-tx max-md:h-11"
              >
                {SETTING_GROUPS.find((x) => x.id === g.group)!.title}
              </Link>
            ))}
        </nav>
      ) : null}
      {wholeMaster || simple ? null : <MasterOnlyNote rows={rows} editing={editing} />}
      {targetMaster && rows.length > 0 && !storedMasterOnly(rows).some((s) => s.key === masterOnlyKey(target)) ? (
        <MasterOnlyTarget path={target} />
      ) : null}
      {targetHome ? (
        // The notes carry the key like a row, so the jump lands on them (VM-2519): they are below the page's cards.
        <p
          role="status"
          data-setting={target}
          className="rounded-lg border border-dashed border-bd bg-s1 px-4 py-2.5 text-[13px] text-tx2"
        >
          {`Edit “${targetMeta ? plainSetting(target!, targetMeta, mode).label : target}” `}
          {layer === 'project' ? (
            <Link className="text-blue hover:underline" to={sectionHref(targetHome.project)}>
              {targetHome.where.project}
            </Link>
          ) : (
            <Link className="text-blue hover:underline" to={targetHome.global}>
              {targetHome.where.global}
            </Link>
          )}
          .
        </p>
      ) : null}
      {unknownTarget ? (
        <div
          role="status"
          data-setting={target}
          className="flex items-center gap-3 rounded-lg border border-dashed border-bd bg-s1 px-4 py-2.5"
        >
          <span className="min-w-0 flex-1 text-[13px] text-tx2">
            There is no setting “<span className="font-mono text-[12px] break-all">{target}</span>” — it may have been
            renamed or removed. Search the settings above.
          </span>
          <button
            type="button"
            onClick={() => {
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.delete('setting');
                  return next;
                },
                { replace: true },
              );
            }}
            className="shrink-0 text-[12px] text-blue hover:underline"
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {groups.map(({ group, shown: list, hidden }) => {
        const info = SETTING_GROUPS.find((g) => g.id === group)!;
        const plain = simple ? PLAIN_DESCRIPTIONS[group] : undefined;
        const description = plain === undefined ? words(info.description) : plain;
        // Presets set keys of the full section: Advanced only (VM-1758).
        const presets = advanced ? GROUP_PRESETS[group] : undefined;
        const extra = extraFor(group);
        const lead =
          group === 'safety' && ladder ? (
            <RunAccessLadder
              rows={rows}
              editing={editing}
              layer={layer}
              details={table}
              open={!!target && isRunAccessKey(target)}
            />
          ) : null;
        const links = DEDICATED.filter(
          (d, i, all) =>
            all.findIndex((x) => x.section === d.section) === i &&
            settingsIndex().some((e) => e.meta.group === group && under(e.path, d.prefix)),
        );
        if (list.length === 0 && hidden === 0 && !extra && !lead) return null;
        if (simple && group === COLLAPSED_GROUP) return null;
        if (group === COLLAPSED_GROUP) {
          return (
            <section key={group} id={`group-${group}`} aria-label={info.title} className="flex min-w-0 flex-col gap-3">
              <Card>
                <button
                  type="button"
                  aria-expanded={collapsedOpen}
                  aria-controls="settings-advanced-body"
                  onClick={() => setCollapsedOpen((o) => !o)}
                  className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-start hover:bg-s2"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-semibold text-tx">
                      <GlossaryText>{info.title}</GlossaryText>
                    </span>
                    <span className="block text-[12px] text-tx3">
                      {`${list.length} setting${list.length === 1 ? '' : 's'} most installations never change`}
                    </span>
                  </span>
                  <span className="shrink-0 text-[12px] text-blue">{collapsedOpen ? 'Hide' : 'Show'}</span>
                </button>
                {collapsedOpen ? (
                  <div id="settings-advanced-body" className="border-t border-bd">
                    <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
                      <span className="block max-w-[72ch]">{words(info.description)}</span>
                    </p>
                    {list.length ? table(list) : null}
                  </div>
                ) : null}
              </Card>
              {extra}
            </section>
          );
        }
        // Basic shows only the groups holding a Basic control (VM-1758); one whose controls are cards of their own
        // (the model table, the run access ladder) gets a title line instead of an empty card. The notifications are one
        // line that names itself (VM-2804).
        if (!advanced && list.length === 0) {
          if (group === 'notifications' && extra) {
            return (
              <section key={group} id={`group-${group}`} aria-label={info.title} className="min-w-0">
                {extra}
              </section>
            );
          }
          return lead || extra ? (
            <section key={group} id={`group-${group}`} aria-label={info.title} className="flex min-w-0 flex-col gap-3">
              <div className="flex min-w-0 items-center justify-between gap-3 px-1">
                <h2 className="text-[14px] font-semibold text-tx">
                  <GlossaryText>{info.title}</GlossaryText>
                </h2>
                {simple ? null : fullLink(group, info.title)}
              </div>
              {lead}
              {extra}
            </section>
          ) : null;
        }
        return (
          <section key={group} id={`group-${group}`} aria-label={info.title} className="flex min-w-0 flex-col gap-3">
            {lead}
            <Card>
              <CardHeader
                title={<GlossaryText>{info.title}</GlossaryText>}
                right={!advanced && !simple ? fullLink(group, info.title) : undefined}
              />
              {description === null ? null : (
                <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
                  <span className="block max-w-[72ch]">
                    {description}
                    {links.length && !simple ? (
                      <>
                        {' '}
                        Also:{' '}
                        {links.map((l, i) => (
                          <span key={l.section}>
                            {i ? ', ' : ''}
                            <Link className="text-blue hover:underline" to={sectionHref(l.section)}>
                              {l.label}
                            </Link>
                          </span>
                        ))}
                        .
                      </>
                    ) : null}
                  </span>
                </p>
              )}
              {presets ? (
                <PresetBar
                  presets={presets}
                  active={activePreset(presets, valueOf)}
                  onPick={(p) => {
                    for (const [k, v] of Object.entries(p.values)) stageValue(rows, editing, k, v);
                  }}
                />
              ) : null}
              {list.length && SETTING_SUBGROUPS[group] ? (
                <Subgroups
                  subgroups={SETTING_SUBGROUPS[group]}
                  list={list}
                  subgroupOf={(path) => metaByPath(path)?.subgroup}
                  notes={subgroupNotes}
                  leads={advanced ? subgroupLeads : {}}
                  table={(id, part) =>
                    id === 'context' ? <ContextLimitsTable rows={part} editing={editing} layer={layer} /> : table(part)
                  }
                  plain={simple}
                />
              ) : list.length ? (
                advanced && group === 'safety' ? (
                  safetyTable(list)
                ) : (
                  table(list)
                )
              ) : null}
            </Card>
            {extra}
          </section>
        );
      })}
      {!advanced && !simple && hiddenGroups > 0 ? (
        <button
          type="button"
          onClick={() => setAdvanced(true)}
          data-testid="settings-more-groups"
          className="flex items-center justify-between rounded-lg border border-dashed border-bd px-4 py-2.5 text-start text-[13px] text-tx2 hover:bg-s2"
        >
          <span>{`${hiddenGroups} more section${hiddenGroups === 1 ? '' : 's'} without a Basic setting`}</span>
          <span className="text-[12px] text-blue">Show all</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * A group's rows split by subgroup in the subgroups' order (VM-1646); rows without one come last. A subgroup with no
 * row shown is left out (Basic shows only a few keys). A subgroup's `first` paths lead it in that order (VM-1724), the
 * other rows follow in schema order.
 */
export function splitBySubgroup<R extends { path: string }>(
  subgroups: readonly { id: string; title: string; first?: readonly string[]; note?: string }[],
  list: readonly R[],
  subgroupOf: (path: string) => string | undefined,
  /** Subgroups kept without a row: they have an editor of their own. */
  keep: readonly string[] = [],
): { id: string | null; title: string | null; note?: string; rows: R[] }[] {
  const known = new Set(subgroups.map((g) => g.id));
  const parts = subgroups.map((g) => ({
    id: g.id as string | null,
    title: g.title as string | null,
    ...(g.note ? { note: g.note } : {}),
    rows: [] as R[],
  }));
  const rest: R[] = [];
  for (const r of list) {
    const id = subgroupOf(r.path);
    if (id && known.has(id)) parts.find((p) => p.id === id)!.rows.push(r);
    else rest.push(r);
  }
  subgroups.forEach((g, i) => {
    const first = g.first;
    if (!first?.length) return;
    const rank = (path: string) => {
      const n = first.indexOf(path);
      return n < 0 ? first.length : n;
    };
    // Stable: rows not named keep their schema order after the named ones.
    parts[i]!.rows = parts[i]!.rows.map((r, n) => ({ r, n }))
      .sort((a, b) => rank(a.r.path) - rank(b.r.path) || a.n - b.n)
      .map((x) => x.r);
  });
  return [...parts, { id: null, title: null, rows: rest }].filter(
    (p) => p.rows.length > 0 || (p.id !== null && keep.includes(p.id)),
  );
}

/**
 * Groups whose description names settings simple mode does not show (VM-2206: Work cycle lists ten of them, Safety
 * network access, gates and scans; VM-2512: Schedule four): what is there in simple mode, null = no description.
 */
const PLAIN_DESCRIPTIONS: Partial<Record<SettingGroup, string | null>> = {
  cadence: null,
  safety: null,
  schedule: 'Your timezone and quiet hours. Every time is in your timezone.',
};

function Subgroups({
  subgroups,
  list,
  subgroupOf,
  notes,
  leads,
  table,
  plain = false,
}: {
  subgroups: readonly { id: string; title: string; first?: readonly string[]; note?: string }[];
  list: ConfigRow[];
  subgroupOf: (path: string) => string | undefined;
  notes: Readonly<Record<string, ReactNode>>;
  /** Editors at the top of a subgroup; one without rows shows for its editor. */
  leads: Readonly<Record<string, ReactNode>>;
  table: (id: string | null, rows: ConfigRow[]) => ReactNode;
  /** Simple mode's Basic view (VM-2206): no subgroup titles or notes (each holds one or two rows there). */
  plain?: boolean;
}) {
  // The Advanced view a link opens in simple mode has the notes, in its words (VM-3035).
  const words = useCatalogText();
  return (
    <>
      {splitBySubgroup(subgroups, list, subgroupOf, Object.keys(leads)).map((p) => (
        <div
          key={p.id ?? 'other'}
          data-subgroup={p.id ?? 'other'}
          className="min-w-0 border-b border-bd last:border-b-0"
        >
          {p.title && !plain ? (
            // Phones: room under the note, so the first row's label does not cover its links' hit areas (VM-1900).
            <div className="bg-s1 px-4 pt-2.5 pb-1.5 max-md:pb-3">
              <h3 className="text-[12px] font-semibold tracking-wide text-tx2 uppercase">
                <GlossaryText>{p.title}</GlossaryText>
              </h3>
              {p.id && (notes[p.id] ?? p.note) ? (
                <p className="mt-0.5 max-w-[72ch] text-[12px] text-tx3" data-testid={`subgroup-note-${p.id}`}>
                  {notes[p.id] ?? <GlossaryText>{words(p.note!)}</GlossaryText>}
                </p>
              ) : null}
            </div>
          ) : null}
          {p.id ? leads[p.id] : null}
          {p.rows.length ? table(p.id, p.rows) : null}
        </div>
      ))}
    </>
  );
}

function PresetBar({
  presets,
  active,
  onPick,
}: {
  presets: readonly Preset[];
  active: Preset | null;
  onPick: (p: Preset) => void;
}) {
  const words = useCatalogText();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-bd px-4 py-2.5">
      <span className="text-[13px] text-tx">Preset</span>
      <Segmented
        label="Preset"
        value={active?.id ?? 'custom'}
        options={[...presets.map((p) => p.id), ...(active ? [] : ['custom'])]}
        labels={Object.fromEntries([...presets.map((p) => [p.id, p.label]), ['custom', 'Custom']])}
        onChange={(id) => {
          const p = presets.find((x) => x.id === id);
          if (p) onPick(p);
        }}
      />
      <span className="text-[12px] text-tx3">{active ? words(active.hint) : 'your own values'}</span>
    </div>
  );
}
