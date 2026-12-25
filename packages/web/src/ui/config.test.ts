import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, valueAtPath } from '@vibem/shared';

import {
  draftFromJson,
  draftToJson,
  buildPatch,
  configFieldErrors,
  configIssueText,
  configLabel,
  numberRange,
  displayValue,
  editText,
  invalidEdits,
  invalidEditsMessage,
  isReadOnly,
  keyLabel,
  keyUnit,
  parseValue,
  rebaseLists,
  PROJECT_CONFIG_SECTIONS,
  sectionRows,
  showValue,
  type ConfigRow,
  type PendingEdit,
} from './config.js';

const row = (path: string, value: unknown, source: ConfigRow['source'] = 'default'): ConfigRow => ({
  path,
  value,
  source,
  overridden: [],
});

describe('config editing model (task 70)', () => {
  it('groups rows into sections; Other takes the unclaimed keys', () => {
    const rows = [
      row('modes.dev.model', 'x'),
      row('budget.daily_usd', null),
      row('network.policy', 'full'),
      row('gates', ['deploy']),
      row('git.poll_minutes', 5),
      row('limitsX', 1),
    ];
    const by = (k: string) =>
      sectionRows(
        rows,
        PROJECT_CONFIG_SECTIONS.find((s) => s.key === k)!,
        PROJECT_CONFIG_SECTIONS,
      ).map((r) => r.path);
    expect(by('models')).toEqual(['modes.dev.model']);
    expect(by('limits')).toEqual(['budget.daily_usd']);
    expect(by('placement')).toEqual(['network.policy']);
    expect(by('gates')).toEqual(['gates']);
    expect(by('other')).toEqual(['git.poll_minutes', 'limitsX']);
  });

  it('parses editor text by the current value kind', () => {
    expect(parseValue('false', true)).toEqual({ ok: true, value: false });
    expect(parseValue('yes', true).ok).toBe(false);
    expect(parseValue(' 12 ', 5)).toEqual({ ok: true, value: 12 });
    expect(parseValue('', 5).ok).toBe(false);
    expect(parseValue('claude-sonnet-5-5', 'claude-opus-5-5')).toEqual({ ok: true, value: 'claude-sonnet-5-5' });
    expect(parseValue('null', 'x')).toEqual({ ok: true, value: null });
    expect(parseValue('2.5', null)).toEqual({ ok: true, value: 2.5 });
    expect(parseValue('Europe/Lisbon', null)).toEqual({ ok: true, value: 'Europe/Lisbon' });
    expect(parseValue('  ', null).ok).toBe(false); // an unset key needs a value (task 342)
    expect(parseValue('["deploy"]', ['a'])).toEqual({ ok: true, value: ['deploy'] });
    expect(parseValue('{"a":1}', ['a']).ok).toBe(false);
    expect(parseValue('[1', ['a']).ok).toBe(false);
  });

  it('an unset key starts empty in the editor, not with the literal null (task 342)', () => {
    expect(editText(null)).toBe('');
    expect(editText(5)).toBe('5');
  });

  it('maps validation details of a failed save to config paths (task 342)', () => {
    const errors = configFieldErrors([
      { path: 'body.modes.dev.max_run_minutes', message: 'Too small: expected number to be >0' },
      { path: 'body.modes.dev.max_run_minutes', message: 'second' },
      { nope: 1 },
    ]);
    // In plain words (VM-2096), not the schema library's raw text.
    expect([...errors]).toEqual([['modes.dev.max_run_minutes', 'more than 0 min']]);
    expect(configFieldErrors(undefined).size).toBe(0);
  });

  it('names a refused number setting with its unit, and shows the allowed range (VM-2096)', () => {
    expect(configIssueText('attachments.file_max_mb', 'Too big: expected number to be <=24')).toBe('at most 24 MB');
    expect(configIssueText('attachments.file_max_mb', 'must be a whole file')).toBe('must be a whole file');
    expect(configLabel('attachments.file_max_mb')).toBe('Largest file');
    expect(configLabel('no.such.key')).toBe('no.such.key');
    expect(numberRange(0.1, 24)).toBe('0.1–24');
    expect(numberRange(undefined, 24)).toBe('at most 24');
    expect(numberRange(1, undefined)).toBe('at least 1');
    expect(numberRange(0, undefined)).toBeNull();
    expect(numberRange(undefined, undefined)).toBeNull();
  });

  it('builds one merge patch: nested sets and resets as null', () => {
    const pending = new Map<string, PendingEdit>([
      ['modes.dev.model', { kind: 'set', value: 'claude-sonnet-5-5' }],
      ['modes.dev.effort', { kind: 'reset' }],
      ['budget.daily_usd', { kind: 'set', value: 5 }],
      ['gates', { kind: 'set', value: ['deploy'] }],
    ]);
    expect(buildPatch(pending)).toEqual({
      modes: { dev: { model: 'claude-sonnet-5-5', effort: null } },
      budget: { daily_usd: 5 },
      gates: ['deploy'],
    });
  });

  it('a set null becomes the explicit-null marker, a reset stays null (task 463)', () => {
    const pending = new Map<string, PendingEdit>([
      ['schedule.quiet_hours', { kind: 'set', value: null }],
      ['notifications.digest', { kind: 'reset' }],
    ]);
    expect(buildPatch(pending)).toEqual({
      schedule: { quiet_hours: { $null: true } },
      notifications: { digest: null },
    });
  });

  it('danger switch keys are read-only in the table; values show compactly', () => {
    expect(isReadOnly('controllers.allow_approvals')).toBe(true);
    expect(isReadOnly('controller.model')).toBe(false);
    expect(showValue('x')).toBe('x');
    expect(showValue(null)).toBe('null');
    expect(showValue(['a', 1])).toBe('["a",1]');
  });

  it('readable labels and values from the key name (task 349)', () => {
    expect(keyLabel('inbox.auto_resolve_minutes.question.urgent')).toBe(
      'Inbox › auto resolve minutes › question › urgent',
    );
    expect(keyLabel('resources.limits.cpus')).toBe('Resources › limits › CPUs');
    // Free keys are one part, as written (VM-2998).
    expect(keyLabel('tools.pins.python312Packages.requests')).toBe('Tools › pins › python312Packages.requests');
    expect(keyLabel('tools.pins.php84Extensions.pdo_mysql')).toBe('Tools › pins › php84Extensions.pdo_mysql');
    expect(keyLabel('tools.exclude.pi.example.com')).toBe('Tools › exclude › pi.example.com');
    expect(keyUnit('inbox.auto_resolve_minutes.question.low')).toBe('minutes');
    expect(keyUnit('history.retention_days.task')).toBe('days');
    expect(keyUnit('schedule.items')).toBeNull();
    expect(displayValue('inbox.auto_resolve_minutes.question.low', 1440)).toBe('1 d');
    expect(displayValue('stall.cooldown_minutes', 90)).toBe('90 min');
    expect(displayValue('stall.cooldown_minutes', 120)).toBe('2 h');
    expect(displayValue('cluster.slice_hours', 4)).toBe('4 h');
    expect(displayValue('resources.limits.memory_mb', 3072)).toBe('3072 MB');
    // Automatic run limits (task VM-130) and other nullable keys say what null means.
    expect(displayValue('resources.limits.memory_mb', null)).toBe('node max (auto)');
    expect(displayValue('resources.limits.cpus', null)).toBe('node max (auto)');
    expect(displayValue('cluster.max_parallel_runs', 2)).toBe('2');
    expect(displayValue('schedule.timezone', null)).toBe('UTC — not set');
    expect(displayValue('x.unknown', null)).toBe('not set');
    expect(displayValue('integrations.roles.repo_host', 'builtin')).toBe('Built-in');
    expect(displayValue('schedule.work_windows', [])).toBe('none');
    expect(displayValue('gates', ['deploy', 'merge'])).toBe('deploy, merge');
    expect(displayValue('inbox.pause_in_quiet_hours', false)).toBe('off');
    expect(displayValue('schedule.quiet_hours', '23:00-08:00')).toBe('23:00-08:00');
    expect(displayValue('x', { a: 1 })).toBe('{"a":1}');
    // Issue intake rules in words, wherever a value shows as text (VM-2803); what is no such list stays JSON.
    const rules = 'integrations.issue_intake.rules';
    expect(displayValue(rules, valueAtPath(DEFAULT_CONFIG, rules))).toBe(
      'Collaborators: becomes a task at once; Everyone else: you are asked first',
    );
    expect(displayValue(rules, [{ trust: 'anyone', mode: 'ignore', labels: ['Spam'] }])).toBe(
      'Everyone: is ignored (only with the label Spam)',
    );
    expect(displayValue(rules, [{ x: 1 }])).toBe('[{"x":1}]');
  });
});

describe('invalid staged edits (task VM-282)', () => {
  const pending = new Map<string, PendingEdit>([
    ['notifications.digest_inbox', { kind: 'set', value: true }],
    ['notifications.ui_url', { kind: 'set', value: 'vm.example.com', invalid: 'Invalid URL' }],
    ['notifications.digest', { kind: 'set', value: 'утро', invalid: 'expected HH:MM' }],
    ['notifications.quiet_hours', { kind: 'reset' }],
  ]);
  it('lists the edits the schema refused', () => {
    expect(invalidEdits(pending)).toEqual([
      ['notifications.ui_url', 'Invalid URL'],
      ['notifications.digest', 'expected HH:MM'],
    ]);
    expect(invalidEdits(new Map([['notifications.digest_inbox', { kind: 'set', value: true }]]))).toEqual([]);
  });
  it('names the first invalid field by its label and counts the rest', () => {
    expect(invalidEditsMessage(invalidEdits(pending))).toBe(
      'VibeMachine address (notifications.ui_url) is not valid: Invalid URL (+1 more). Fix it or undo it to save.',
    );
    expect(invalidEditsMessage([['notifications.digest', 'expected HH:MM']])).toBe(
      'Morning digest (notifications.digest) is not valid: expected HH:MM. Fix it or undo it to save.',
    );
    expect(invalidEditsMessage([])).toBeNull();
  });
});

describe('rebaseLists (VM-2591)', () => {
  const staged = (value: string[], base?: string[]) =>
    new Map<string, PendingEdit>([['tools.project', { kind: 'set', value, ...(base ? { base } : {}) }]]);
  const after = (pending: Map<string, PendingEdit>, now: unknown) => {
    const e = rebaseLists(pending, [row('tools.project', now, 'project')]).get('tools.project');
    return e?.kind === 'set' ? e.value : undefined;
  };

  it('keeps what others added and removed since the list was staged', () => {
    expect(after(staged(['jq', 'scc'], ['jq']), ['jq', 'imagemagick'])).toEqual(['jq', 'imagemagick', 'scc']);
    expect(after(staged(['scc'], ['jq', 'scc']), ['jq', 'scc', 'imagemagick'])).toEqual(['scc', 'imagemagick']);
    expect(after(staged(['jq', 'fd', 'scc'], ['jq', 'fd']), ['fd'])).toEqual(['fd', 'scc']);
    // Both added the same one, or the save has landed already: once.
    expect(after(staged(['jq', 'scc'], ['jq']), ['jq', 'scc'])).toEqual(['jq', 'scc']);
    expect(after(staged(['scc'], []), ['imagemagick'])).toEqual(['imagemagick', 'scc']);
  });

  it('leaves everything else as staged', () => {
    const same = staged(['jq', 'scc'], ['jq']);
    expect(rebaseLists(same, [row('tools.project', ['jq'])])).toBe(same);
    const plain = staged(['jq']);
    expect(rebaseLists(plain, [row('tools.project', ['fd'])])).toBe(plain);
    expect(rebaseLists(same, [])).toBe(same);
    // A draft kept over a reload is replayed the same way.
    expect(after(draftFromJson(draftToJson(same)), ['jq', 'fd'])).toEqual(['jq', 'fd', 'scc']);
  });
});

describe('unsaved edits kept as a draft (VM-2073)', () => {
  it('round-trips set and reset edits; nothing pending is no draft', () => {
    const pending = new Map<string, PendingEdit>([
      ['cluster.max_parallel_runs', { kind: 'set', value: 7 }],
      ['limits.context_warn', { kind: 'reset' }],
      ['modes.dev.max_run_minutes', { kind: 'set', value: 'x', invalid: 'a number' }],
    ]);
    expect(draftFromJson(draftToJson(pending))).toEqual(pending);
    expect(draftToJson(new Map())).toBeNull();
  });

  it('never keeps a pasted secret; a broken draft reads as none', () => {
    const pending = new Map<string, PendingEdit>([
      ['notifications.ntfy.token_secret', { kind: 'set', value: { value: 'tk_live_123' } }], // secret-scan: allow (fake)
      ['pipelines.hooks', { kind: 'set', value: [{ name: 'a', secret: { value: 'x' } }] }],
      ['cluster.max_parallel_runs', { kind: 'set', value: 3 }],
    ]);
    const text = draftToJson(pending)!;
    expect(text).not.toContain('tk_live_123');
    expect([...draftFromJson(text).keys()]).toEqual(['cluster.max_parallel_runs']);
    expect(draftToJson(new Map([['s', { kind: 'set', value: { value: 'only' } }]]))).toBeNull();
    expect(draftFromJson('{oops').size).toBe(0);
    expect(draftFromJson('[[1,{"kind":"set","value":1}],["a",{"kind":"nope"}]]').size).toBe(0);
  });
});
