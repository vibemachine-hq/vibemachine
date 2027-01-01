// Platform settings by intent (task 548): Basic vs Advanced rows per group, dedicated keys left out, presets valid.
import { DEFAULT_CONFIG, settingsIndex, validateSetting, valueAtPath } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import type { ConfigRow } from '../../ui/config.js';
import {
  activePreset,
  autoTimeZone,
  CADENCE_PRESETS,
  OWNER_TIME_KEYS,
  scheduleZone,
  COLLAPSED_GROUP,
  groupOfKey,
  groupRows,
  metaLookup,
  splitBySubgroup,
} from './SettingsGroups.js';
import { cycleLiveLine, runLengthHint } from './WorkCycle.js';
import { SETTING_SUBGROUPS } from '@vibem/shared';

const rows: ConfigRow[] = settingsIndex().map((e) => ({
  path: e.path,
  value: e.default,
  source: 'default',
  overridden: [],
}));

describe('groupRows', () => {
  it('Basic shows the few basic keys, Advanced every key; dedicated sections are left out', () => {
    // The collapsed Advanced section lists all its rows in both views (VM-1731); the view counts leave it out.
    const view = (g: ReturnType<typeof groupRows>) => g.filter((x) => x.group !== COLLAPSED_GROUP);
    const basic = view(groupRows(rows, false));
    const adv = view(groupRows(rows, true));
    const count = (g: typeof basic) => g.reduce((n, x) => n + x.shown.length, 0);
    expect(count(basic)).toBeGreaterThan(5);
    // About ten controls (VM-1758); the ladder and notification table keys count one row each here.
    expect(count(basic)).toBeLessThanOrEqual(40);
    expect(count(adv)).toBe(count(basic) + basic.reduce((n, x) => n + x.hidden, 0));
    const all = adv.flatMap((g) => g.shown.map((r) => r.path));
    expect(all).toContain('stall.cooldown_minutes');
    // Dedicated keys are left out, except those a Work cycle subgroup lists (VM-1646).
    expect(all.some((p) => /^(mcp|skills)\./.test(p))).toBe(false);
    expect(all.filter((p) => p.startsWith('prompt_builder.')).sort()).toEqual([
      'prompt_builder.dev.subagents',
      'prompt_builder.dev.ui_checks',
      'prompt_builder.dev.verification',
      'prompt_builder.merge.ask_owner',
      'prompt_builder.merge.max_tasks',
      'prompt_builder.test.focus',
      'prompt_builder.test.may_write_tests',
      'prompt_builder.test.verification',
    ]);
    // VM-1758: Basic holds the work cycle switch and the verification level; the numbers are in the full section.
    expect(
      basic
        .find((g) => g.group === 'cadence')!
        .shown.map((r) => r.path)
        .sort(),
    ).toEqual(['verification.level', 'workflow.mode']);
    // Only these groups have Basic rows (the model, ladder and notification tables are cards of their groups).
    expect(basic.filter((g) => g.shown.length > 0).map((g) => g.group)).toEqual([
      'agents',
      'cadence',
      'limits',
      'safety',
      'schedule',
      'notifications',
    ]);
  });
});

describe('Advanced section (VM-1731)', () => {
  const INTERNAL =
    /^(db_health\.|doctor\.watch\.|placement\.memory_|git\.proxy_|integrations\.secret_cache_seconds$|context\.\w+_tokens$|vibem_mcp\.tools\.|permissions_until\.)/;
  const internal = rows.map((r) => r.path).filter((p) => INTERNAL.test(p));

  it('holds every internal tuning key, and no other group does', () => {
    expect(internal.length).toBeGreaterThan(30);
    for (const advanced of [false, true]) {
      const groups = groupRows(rows, advanced);
      const section = groups.find((g) => g.group === COLLAPSED_GROUP)!;
      // All of them, in both views: the section is closed instead of filtered.
      expect(section.hidden).toBe(0);
      expect(section.shown.map((r) => r.path)).toEqual(expect.arrayContaining(internal));
      const elsewhere = groups.filter((g) => g.group !== COLLAPSED_GROUP).flatMap((g) => g.shown.map((r) => r.path));
      expect(elsewhere.filter((p) => INTERNAL.test(p))).toEqual([]);
    }
    for (const p of internal) expect(groupOfKey(p)).toBe(COLLAPSED_GROUP);
  });

  it('leaves out the integration roles and issue intake; the scans are under Safety (VM-1757)', () => {
    const groups = groupRows(rows, true);
    const all = groups.flatMap((g) => g.shown.map((r) => r.path));
    expect(all.filter((p) => /^integrations\.(roles|issue_intake)\./.test(p))).toEqual([]);
    expect(all).toContain('integrations.poll_seconds');
    const safety = groups.find((g) => g.group === 'safety')!.shown.map((r) => r.path);
    expect(safety).toEqual(
      expect.arrayContaining([
        'security.secret_scan',
        'security.secret_scan_allow',
        'security.vuln_scan',
        'security.vuln_severity',
        'security.vuln_report',
      ]),
    );
    const advanced = groups.find((g) => g.group === COLLAPSED_GROUP)!.shown.map((r) => r.path);
    expect(advanced.filter((p) => p.startsWith('security.'))).toEqual([]);
  });

  it('places record leaves and unknown keys', () => {
    expect(groupOfKey('permissions_until.dev')).toBe(COLLAPSED_GROUP);
    expect(groupOfKey('schedule.timezone')).toBe('schedule');
    expect(groupOfKey('no.such.key')).toBeUndefined();
  });
});

describe('How agents work: the Task types block (VM-1841)', () => {
  const agents = groupRows(rows, true).find((g) => g.group === 'agents')!;
  const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));
  const parts = splitBySubgroup(SETTING_SUBGROUPS.agents!, agents.shown, (p) => meta.get(p)?.subgroup);
  const of = (id: string) => parts.find((p) => p.id === id)!.rows.map((r) => r.path);

  it('splits the section into models, model policy, context limits and task types; every key has its block', () => {
    expect(parts.map((p) => p.title)).toEqual(['Models and effort', 'Model rules', 'Context limits', 'Task types']);
    expect(of('task_types')).toEqual([
      'task_types.research.write_paths',
      'task_types.research.max_tasks',
      'task_types.research.test_verification',
      'task_types.test.test_verification',
      'task_types.design.write_paths',
      'task_types.design.max_tasks',
      'task_types.design.approval',
      'task_types.design.variants',
    ]);
    expect(parts.find((p) => p.id === 'task_types')!.note).toMatch(/^Research and design tasks are dev work/);
    // Research and design have no mode rows of their own; the model table has their task type rows (VM-1957).
    expect(of('models').filter((p) => /\.(research|design)\./.test(p) && !p.startsWith('models.'))).toEqual([]);
    expect(of('models')).toContain('models.research.claude.model');
    // The model table (VM-1675): every row and column in the Models block.
    expect(of('models')).toContain('models.dev.claude.model');
    expect(of('models')).toContain('models.controller.codex.effort');
    // No provider settings (VM-1906): the provider follows the account.
    expect(of('models').filter((p) => p.endsWith('.provider'))).toEqual([]);
    // Record leaves the index does not list take their parent's block, not the untitled rest after Task types.
    expect(metaLookup()('model_policy.rules.0.set')?.subgroup).toBe('policy');
    const leaf = { path: 'model_policy.rules.0.set', value: 'x', source: 'default', overridden: [] };
    const split = splitBySubgroup(SETTING_SUBGROUPS.agents!, [...agents.shown, leaf], (p) => metaLookup()(p)?.subgroup);
    expect(split.map((p) => p.id)).toEqual(['models', 'policy', 'context', 'task_types']);
  });
});

describe('Work cycle section (VM-1646)', () => {
  const cycle = groupRows(rows, true).find((g) => g.group === 'cadence')!;
  const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));
  const parts = splitBySubgroup(SETTING_SUBGROUPS.cadence!, cycle.shown, (p) => meta.get(p)?.subgroup);
  const of = (id: string) => parts.find((p) => p.id === id)!.rows.map((r) => r.path);

  it('holds the keys of the proposal §7 table in its subgroups (subgroups in order, keys in schema order, `first` leads)', () => {
    expect(parts.map((p) => p.title)).toEqual([
      'Cycle',
      'Verification',
      'Small actions of runs',
      'Parallelism',
      'Run limits',
      'Review and merge',
      'Stalls and housekeeping',
    ]);
    // VM-1724: the direct/parallel switch and its numbers (the dev phase's limit is under Run limits, VM-1739); the
    // review-queue limit beside them (VM-2126).
    expect(of('cycle')).toEqual([
      'workflow.mode',
      'workflow.max_dev_runs',
      'workflow.max_merge_test_runs',
      'workflow.max_review_tasks',
    ]);
    // VM-3161: what runs may do themselves.
    expect(of('run_rights')).toEqual([
      'run_rights.ci_workflows',
      'run_rights.limits.memory_edits',
      'run_rights.limits.inbox_withdrawals',
      'run_rights.limits.ci_starts',
      'run_rights.limits.unblocks',
      'run_rights.limits.raises',
      'run_rights.limits.owner_tasks',
    ]);
    // VM-1756: the verification level, then the keys it stands for (shown as its exceptions).
    expect(of('tests')).toEqual([
      'verification.level',
      // VM-1745: the checks by touched path, always shown (project data, not a level exception).
      'verification.paths',
      'prompt_builder.dev.verification',
      'prompt_builder.dev.ui_checks',
      'prompt_builder.test.verification',
      'prompt_builder.test.may_write_tests',
      'prompt_builder.dev.subagents',
      'prompt_builder.test.focus',
      'require_test_verification',
      'merge.pre_gate.commands',
      'merge.pre_gate.shared_paths',
      'merge.pre_gate.max_packages',
      'merge.pre_gate.max_tasks',
    ]);
    expect(of('parallelism')).toEqual(['task_types.design.concurrency']);
    // VM-1739: every time limit in one block: run lengths, the finish limit (one value once folded), the dev phase,
    // the fair share slice and the stuck-in-review alert.
    expect(of('run_limits')).toEqual([
      'modes.dev.max_run_minutes',
      'modes.test.max_run_minutes',
      'modes.merge.max_run_minutes',
      'modes.dev.finish_timeout_minutes',
      'modes.test.finish_timeout_minutes',
      'modes.merge.finish_timeout_minutes',
      'cycle.max_hours',
      'cluster.slice_hours',
      'review.stale_after_hours',
    ]);
    expect(of('review').sort()).toEqual([
      // The pre-merge gate (VM-1696) moved under the verification level (VM-1756).
      'prompt_builder.merge.ask_owner',
      'prompt_builder.merge.max_tasks',
      'review.complete_parent_on',
    ]);
  });

  it('the old sections no longer show the cycle keys', () => {
    const elsewhere = groupRows(rows, true)
      .filter((g) => g.group !== 'cadence')
      .flatMap((g) => g.shown.map((r) => r.path));
    for (const k of [
      'workflow.mode',
      'workflow.max_dev_runs',
      'workflow.max_review_tasks',
      'modes.dev.max_run_minutes',
      'task_types.design.concurrency',
    ]) {
      expect(elsewhere).not.toContain(k);
    }
    // The cluster cap stays under Resources (the Parallelism note links it, read-only).
    expect(elsewhere).toContain('cluster.max_parallel_runs');
    expect(elsewhere).toContain('sessions.auto_sleep_minutes.chat');
  });

  it('derives the run-length line and the live cycle line', () => {
    expect(runLengthHint(120)).toBe('No new task in the last 30 min, time warning 15 min before the end.');
    expect(runLengthHint(30)).toBe('No new task in the last 7 min, time warning 7 min before the end.');
    expect(runLengthHint(null)).toBeNull();
    const view = (seq: number, state: 'filling' | 'full' | 'testing', total: number, ip: number, rv: number) => ({
      id: `c${seq}`,
      project_id: 'p',
      seq,
      state,
      size: 10,
      opened_at: '2026-12-12T00:00:00Z',
      full_at: null,
      test_started_at: null,
      done_at: null,
      closed_by: null,
      tasks: { in_progress: ip, review: rv, verified: total - ip - rv, total },
    });
    expect(cycleLiveLine({ filling: view(14, 'filling', 6, 3, 3), testing: view(13, 'testing', 10, 0, 10) })).toBe(
      'Cycle 14 · filling 6/10 (3 in progress, 3 in review) · cycle 13 testing',
    );
    expect(cycleLiveLine({ filling: null, testing: view(2, 'full', 4, 0, 4) })).toBe(
      'Cycle 2 waits for a test pass (4/10 tasks)',
    );
    expect(cycleLiveLine({ filling: null, testing: null })).toBeNull();
  });
});

describe('cadence presets', () => {
  it('every preset value passes the schema; Balanced is the defaults', () => {
    for (const p of CADENCE_PRESETS) {
      for (const [k, v] of Object.entries(p.values)) expect(validateSetting(k, v), `${p.id} ${k}`).toBeNull();
    }
    const dflt = (path: string) => valueAtPath(DEFAULT_CONFIG, path);
    expect(activePreset(CADENCE_PRESETS, dflt)?.id).toBe('balanced');
    expect(activePreset(CADENCE_PRESETS, (p) => (p === 'cycle.max_hours' ? 3 : dflt(p)))).toBeNull();
  });
});

describe('Schedule block (VM-1736)', () => {
  const KEYS = [
    'schedule.timezone',
    'schedule.work_windows',
    'schedule.quiet_hours',
    'notifications.urgent_bypass_quiet',
    'inbox.pause_in_quiet_hours',
    'notifications.digest',
    'notifications.weekly_report.day',
    'notifications.weekly_report.time',
  ];
  const meta = new Map(settingsIndex().map((e) => [e.path, e.meta]));

  it('holds the timezone and every time of day in one group, timezone first; no other group shows them', () => {
    for (const k of KEYS) expect(groupOfKey(k)).toBe('schedule');
    const schedule = groupRows(rows, true).find((g) => g.group === 'schedule')!;
    const parts = splitBySubgroup(SETTING_SUBGROUPS.schedule!, schedule.shown, (p) => meta.get(p)?.subgroup);
    expect(parts[0]!.title).toBe('Times of day');
    expect(parts[0]!.rows.map((r) => r.path)).toEqual(KEYS);
    const elsewhere = groupRows(rows, true)
      .filter((g) => g.group !== 'schedule')
      .flatMap((g) => g.shown.map((r) => r.path));
    expect(elsewhere.filter((p) => KEYS.includes(p))).toEqual([]);
    // Basic shows the timezone with the times.
    const basic = groupRows(rows, false)
      .find((g) => g.group === 'schedule')!
      .shown.map((r) => r.path);
    expect(basic.sort()).toEqual(['schedule.quiet_hours', 'schedule.timezone']);
  });

  it('every time field is a Schedule time; an unset timezone reads UTC', () => {
    expect([...OWNER_TIME_KEYS].sort()).toEqual([
      'notifications.digest',
      'notifications.weekly_report.time',
      'schedule.quiet_hours',
      'schedule.work_windows',
    ]);
    expect(scheduleZone(null)).toEqual({ zone: 'UTC', set: false });
    expect(scheduleZone('')).toEqual({ zone: 'UTC', set: false });
    expect(scheduleZone('Europe/Lisbon')).toEqual({ zone: 'Europe/Lisbon', set: true });
  });

  it('the first time set while no timezone is set stages the browser zone', () => {
    const none = { tz: null, staged: false };
    const set = (value: unknown) => ({ kind: 'set' as const, value });
    expect(autoTimeZone('schedule.quiet_hours', set('23:00-07:00'), none, 'Europe/Berlin')).toBe('Europe/Berlin');
    expect(autoTimeZone('notifications.digest', set('09:30'), none, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(autoTimeZone('schedule.work_windows', set(['09:00-18:00']), none, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    // Not when a zone is set or staged, the time is cleared or invalid, the key is no time, or the browser has none.
    expect(
      autoTimeZone('schedule.quiet_hours', set('23:00-07:00'), { tz: 'UTC', staged: false }, 'Asia/Tokyo'),
    ).toBeNull();
    expect(
      autoTimeZone('schedule.quiet_hours', set('23:00-07:00'), { tz: null, staged: true }, 'Asia/Tokyo'),
    ).toBeNull();
    expect(autoTimeZone('schedule.quiet_hours', set(null), none, 'Asia/Tokyo')).toBeNull();
    expect(autoTimeZone('schedule.work_windows', set([]), none, 'Asia/Tokyo')).toBeNull();
    expect(autoTimeZone('schedule.quiet_hours', { kind: 'reset' }, none, 'Asia/Tokyo')).toBeNull();
    expect(
      autoTimeZone('schedule.quiet_hours', { kind: 'set', value: '25:00', invalid: 'bad' }, none, 'Asia/Tokyo'),
    ).toBeNull();
    expect(autoTimeZone('inbox.pause_in_quiet_hours', set(true), none, 'Asia/Tokyo')).toBeNull();
    expect(autoTimeZone('schedule.quiet_hours', set('23:00-07:00'), none, null)).toBeNull();
  });
});
