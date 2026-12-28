// Schema-driven setting controls (task 547): every registry key renders its control, never a raw text field unless
// the metadata says text; help, reset, provenance and the pure helpers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  DEFAULT_CONFIG,
  PROVIDER_NAMES,
  providerOptions,
  settingMeta,
  settingNullable,
  settingsIndex,
  validateSetting,
  valueAtPath,
} from '@vibem/shared';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { EDITABLE_CONTROLLER_KEYS, isReadOnly, type ConfigRow } from './config.js';
import { PROJECTS_KEY } from './projects.js';
import { renderBothModes } from './renderModes.js';
import {
  builtInValue,
  derivedHint,
  featureOff,
  firstValue,
  labelKey,
  leftField,
  resolveSetting,
  secretBeforePaste,
  settingProblem,
  SettingField,
  contextLimitText,
  parseContextLimit,
  ruleConditionText,
  SettingInput,
  splitDuration,
  TimeRanges,
  triStateValue,
  typeNumber,
  type NumberDraft,
} from './SettingField.js';
import { describeCron } from './cronText.js';

describe('issue intake rules in words (VM-2803)', () => {
  const path = 'integrations.issue_intake.rules';
  const show = (value: unknown) =>
    renderBothModes(<SettingInput path={path} meta={settingMeta(path)!} value={value} onChange={() => undefined} />);
  const chosen = (html: string) => [...html.matchAll(/<option[^>]*selected=""[^>]*>([^<]*)</g)].map((m) => m[1]);

  it('one line per rule with two selects; JSON is a link in expert mode only', () => {
    const { simple, expert } = show(valueAtPath(DEFAULT_CONFIG, path));
    for (const html of [simple, expert]) {
      expect(chosen(html)).toEqual(['Collaborators', 'becomes a task at once', 'Everyone else', 'you are asked first']);
      expect(html).not.toContain('&quot;trust&quot;');
      expect(html).not.toContain('ignored.');
    }
    expect(expert).toContain('Edit as JSON');
    expect(simple).not.toContain('Edit as JSON');
  });

  it('names conditions the selects cannot show, and what happens to everybody no rule matches', () => {
    const { simple } = show([
      {
        trust: 'contributor',
        min_merged_prs: 3,
        labels: ['bug', 'ui'],
        repos: ['shop'],
        mode: 'auto',
        status: 'ready',
      },
    ]);
    expect(chosen(simple)).toEqual(['Past contributors', 'becomes a ready task']);
    expect(simple).toContain('Only with the label bug or ui, in shop, from 3 merged pull requests');
    expect(simple).toContain('Issues of everyone else are ignored.');
    expect(show([]).simple).toContain('No rule: every new issue is ignored.');
  });
});

const wrap = (node: ReactNode) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <StaticRouter location="/settings">{node}</StaticRouter>
    </QueryClientProvider>,
  );

/** `<input …>` tags that are free text: no type/`type="text"`, not a combobox, chip adder or cron box. */
function rawTextInputs(html: string): string[] {
  return (html.match(/<input[^>]*>/g) ?? []).filter((tag) => {
    const type = /type="([^"]+)"/.exec(tag)?.[1] ?? 'text';
    if (type !== 'text') return false;
    return !/role="combobox"|data-role="chip-input"|role="textbox"/.test(tag);
  });
}

describe('select hints (VM-1724)', () => {
  const mode = settingMeta('workflow.mode')!;
  const render = (value: string) =>
    wrap(<SettingInput path="workflow.mode" meta={mode} value={value} onChange={() => undefined} />);

  it('the work cycle switch: Direct / Parallel segments with one line explaining each, the chosen one stressed', () => {
    const html = render('direct');
    expect(html).toContain('role="radiogroup"');
    expect(html).toMatch(/>Direct</);
    expect(html).toMatch(/>Parallel</);
    expect(html).toContain('data-testid="choice-hints"');
    expect(html).toMatch(/<li class="[^"]*text-tx"[^>]*data-option="direct"/);
    expect(html).toMatch(/<li class="[^"]*text-tx3"[^>]*data-option="parallel"/);
    expect(html).toContain('Dev, merge and test take turns');
    expect(html).toContain('Everything at once');
    expect(render('parallel')).toMatch(/<li class="[^"]*text-tx"[^>]*data-option="parallel"/);
  });

  it('a select without hints renders no hint list', () => {
    const meta = settingMeta('task_types.design.approval')!;
    const html = wrap(
      <SettingInput path="task_types.design.approval" meta={meta} value="owner" onChange={() => undefined} />,
    );
    expect(html).not.toContain('choice-hints');
  });
});

describe('time windows (VM-2521)', () => {
  it('a row keeps its React key while its time changes, so the input being typed in keeps the focus', () => {
    const rowKeys = (value: string[]) => {
      const list = TimeRanges({ value, label: 'Work windows', onChange: () => undefined }) as ReactElement<{
        children: ReactNode[];
      }>;
      const rows = list.props.children.find((c) => Array.isArray(c));
      return Children.toArray(rows as ReactNode).map((r) => isValidElement(r) && r.key);
    };
    const before = rowKeys(['09:00-18:00', '20:00-22:00']);
    expect(new Set(before).size).toBe(2);
    expect(rowKeys(['09:00-05:00', '20:00-22:00'])).toEqual(before);
  });
});

describe('SettingInput over the metadata registry', () => {
  it('renders the metadata control for every key; free text and JSON only where the metadata says so', () => {
    const ctx = { valueOf: (p: string) => valueAtPath(DEFAULT_CONFIG, p) };
    for (const e of settingsIndex()) {
      const value = e.default;
      const html = wrap(
        <SettingInput path={e.path} meta={e.meta} value={value} onChange={() => undefined} ctx={ctx} />,
      );
      expect(html, e.path).toContain(`data-control="${e.meta.control.kind}"`);
      // Policy rules carry a free-text reason per rule (VM-100); a context limit reads 300k and 40% (VM-2780).
      if (!['text', 'policy_rules', 'context'].includes(e.meta.control.kind)) {
        expect(rawTextInputs(html), e.path).toEqual([]);
      }
      // JSON never shows as an open text area by default: only behind "Edit as JSON".
      if (e.meta.control.kind !== 'text') expect(html, e.path).not.toContain('<textarea');
    }
  });

  it('picks widgets by kind: switch, segmented, dropdown, slider, duration, time, chips, effort per provider', () => {
    const at = (path: string, value: unknown = valueAtPath(DEFAULT_CONFIG, path), provider = 'claude') =>
      wrap(
        <SettingInput
          path={path}
          meta={resolveSetting(path, value)}
          value={value}
          onChange={() => undefined}
          ctx={{ valueOf: (p) => (p.endsWith('.provider') ? provider : valueAtPath(DEFAULT_CONFIG, p)) }}
        />,
      );
    expect(at('require_test_verification')).toContain('role="switch"');
    expect(at('limits.on_limit')).toMatch(/role="radiogroup"|<select/);
    // A stored on/off is a switch too; a tool's update policy is a choice by name (VM-2814).
    for (const key of ['resources.oom_retry', 'tools.conformance', 'cluster.scheduler']) {
      expect(at(key, 'on'), key).toMatch(/role="switch" aria-checked="true"/);
      expect(at(key, 'off'), key).toMatch(/role="switch" aria-checked="false"/);
      expect(at(key, 'off'), key).not.toContain('role="radiogroup"');
    }
    expect(resolveSetting('tools.policy.claude', 'auto').label).toBe('Updates of Claude');
    expect(at('tools.policy.claude', 'notify')).toMatch(/aria-checked="true"[^>]*>notify</);
    expect(at('context.code_search_tokens')).toContain('type="range"');
    expect(at('context_limits.dev.warn')).toContain('value="300,000"');
    expect(at('modes.dev.max_run_minutes')).toMatch(/aria-label="Max run length \(dev runs\) unit"|unit"/);
    expect(at('notifications.digest')).toContain('type="time"');
    expect(at('schedule.quiet_hours')).toContain('type="time"');
    const effort = at('models.dev.claude.effort');
    expect(effort).toContain('>max</option>');
    expect(effort).not.toContain('>ultra</option>');
    // The column of the model table is the provider (VM-1675).
    expect(at('models.dev.codex.effort', 'medium')).toContain('>ultra</option>');
    expect(at('models.dev.claude.model')).toContain('role="combobox"');
    expect(at('models.dev.claude.model', 'claude-sonnet-5-5')).toContain('Claude Sonnet 5.5');
    expect(at('model_policy.rules')).toContain('Edit as JSON');
    // A nullable number: an explicit on/off in front, "off" shows the null label (an optional feature collapses to
    // "Off · Turn on" instead, VM-1740; once set it has the switch to turn it off again).
    expect(at('budget.daily_usd', null)).toContain('data-feature="off"');
    expect(at('budget.daily_usd', 10)).toMatch(/role="switch" aria-checked="true"/);
  });
});

describe('provider choice (VM-1832)', () => {
  it('names every provider as people read it, never by its raw id', () => {
    // No setting picks a provider since the provider follows the account (VM-1906): the control on its own.
    const paths = settingsIndex()
      .map((e) => e.path)
      .filter((path) => settingMeta(path)?.control.kind === 'provider');
    expect(paths).toEqual([]);
    for (const allowNone of [false, true]) {
      const path = 'task_types.design.variants.0.provider';
      const meta = {
        ...resolveSetting('limits.on_limit', 'fallback'),
        control: { kind: 'provider' as const, allowNone },
      };
      const html = wrap(
        <SettingInput
          path={path}
          meta={meta}
          value="claude"
          onChange={() => undefined}
          ctx={{ valueOf: () => undefined }}
        />,
      );
      for (const id of providerOptions(meta.control)) {
        if (id === 'none') continue;
        const name = (PROVIDER_NAMES as Record<string, string>)[id];
        expect(name, `${path}: ${id} has a display name`).toBeTruthy();
        expect(html, path).toContain(`>${name}<`);
        expect(html, path).not.toContain(`>${id}<`);
      }
    }
  });
});

describe('chips with options (VM-342)', () => {
  it('keeps values the page does not know as pressed chips marked "unknown to this page"', () => {
    const path = 'prompt_builder.dev.forbid';
    const html = wrap(
      <SettingInput
        path={path}
        meta={resolveSetting(path, ['sudo', 'teleport'])}
        value={['sudo', 'teleport']}
        onChange={() => undefined}
        ctx={{ valueOf: () => undefined }}
      />,
    );
    expect(html).toMatch(/aria-pressed="true"[^>]*>sudo</);
    expect(html).toMatch(/aria-pressed="true"[^>]*data-unknown-option=""[^>]*>teleport<span[^>]*>unknown to this page/);
    expect(html.match(/data-unknown-option/g)).toHaveLength(1);
  });
});

describe('gates as checkboxes (VM-870)', () => {
  it('a checkbox per shipped gate with its description; a custom gate stays listed', () => {
    const value = ['deploy', 'push_public', 'send_email'];
    const html = wrap(
      <SettingInput
        path="gates"
        meta={resolveSetting('gates', value)}
        value={value}
        onChange={() => undefined}
        ctx={{ valueOf: () => undefined }}
      />,
    );
    const boxes = html.match(/<input type="checkbox"[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(6);
    expect(boxes.filter((b) => b.includes('checked'))).toHaveLength(3);
    expect(html).toContain('Push to public remotes');
    expect(html).toContain('auto pushes to repo mirrors');
    expect(html).toContain('Write to hardware');
    expect(html).toMatch(/send_email[\s\S]*Custom gate/);
    expect(html).toContain('aria-label="Add a custom value to Gated actions"');
  });
});

describe('list fields add the typed entry when left (VM-2714)', () => {
  it('not when another window comes to the front: the field stays the active element', () => {
    const doc = { activeElement: null as unknown };
    const field = { ownerDocument: doc } as unknown as Element;
    expect(leftField(field)).toBe(true);
    doc.activeElement = field;
    expect(leftField(field)).toBe(false);
  });
});

describe('SettingField', () => {
  const row = (r: Partial<ConfigRow> & { path: string; value: unknown }): ConfigRow => ({
    source: 'default',
    overridden: [],
    ...r,
  });
  const field = (r: ConfigRow, layer: 'global' | 'project' = 'global') =>
    wrap(
      <ul>
        <SettingField row={r} layer={layer} edit={undefined} onEdit={() => undefined} onUndo={() => undefined} />
      </ul>,
    );

  it('a run length shows the timings derived from it, an unsaved edit included (VM-1601)', () => {
    expect(field(row({ path: 'modes.dev.max_run_minutes', value: 120 }))).toContain(
      'Derived: no new task in the last 30 min · time-left warning 15 min before the end',
    );
    expect(derivedHint('modes.merge.max_run_minutes', 30)).toBe(
      'Derived: no new task in the last 7 min · time-left warning 7 min before the end',
    );
    expect(derivedHint('modes.test.max_run_minutes', 3)).toBe(
      'Derived: new tasks until the end (too short for a margin) · no time-left warning',
    );
    expect(derivedHint('models.dev.claude.effort', 'high')).toBeNull();
    expect(field(row({ path: 'models.dev.claude.effort', value: 'high' }))).not.toContain('Derived:');
  });

  it('an invalid staged value stays in its box with the message and Undo (VM-282)', () => {
    const html = wrap(
      <ul>
        <SettingField
          row={row({ path: 'notifications.ui_url', value: null })}
          layer="global"
          edit={{ kind: 'set', value: 'vm.example.com', invalid: 'Invalid URL' }}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />
      </ul>,
    );
    expect(html).toMatch(/<input[^>]*aria-label="VibeMachine address"[^>]*value="vm.example.com"/);
    expect(html).toContain('Invalid URL');
    expect(html).toContain('>Undo<');
  });

  it('human label, mono key, help button, provenance; Reset only for this layer’s override', () => {
    const html = field(row({ path: 'models.dev.claude.effort', value: 'medium' }));
    expect(html).toContain('Effort (dev, Claude)');
    expect(html).toContain('models.dev.claude.effort');
    expect(html).toContain('aria-label="Help: Effort (dev, Claude)"');
    expect(html).not.toContain('data-provenance');
    expect(html).not.toContain('>Reset</button>');
    const own = field(
      row({
        path: 'models.dev.claude.effort',
        value: 'high',
        source: 'project',
        overridden: [{ source: 'default', value: 'medium' }],
      }),
      'project',
    );
    expect(own).toContain('title="Reset to the platform value"');
    expect(own).toMatch(/line-through[^>]*>medium/);
  });

  it('changed intake rules show no code: no struck-through old list beside the lines (VM-2803)', () => {
    const path = 'integrations.issue_intake.rules';
    const html = field(
      row({
        path,
        value: [{ trust: 'anyone', mode: 'confirm' }],
        source: 'global',
        overridden: [{ source: 'default', value: valueAtPath(DEFAULT_CONFIG, path) }],
      }),
    );
    expect(html).toContain('you are asked first');
    expect(html).not.toContain('line-through');
    expect(html).not.toContain('&quot;trust&quot;');
  });

  it('a badge only where a layer changed the value; the opened row names any source (VM-2882)', () => {
    const path = 'models.dev.claude.effort';
    const dflt = valueAtPath(DEFAULT_CONFIG, path);
    const badges = (r: Partial<ConfigRow>) =>
      [...field(row({ path, value: dflt, ...r }), 'project').matchAll(/data-provenance="(\w+)"/g)].map((m) => m[1]);
    expect(badges({ source: 'default' })).toEqual([]);
    expect(badges({ source: 'global', value: 'max' })).toEqual(['global']);
    // Set, but to the built-in value: nothing changed.
    expect(badges({ source: 'global', overridden: [{ source: 'default', value: dflt }] })).toEqual([]);
    // The project puts the built-in value back over the platform's.
    expect(badges({ source: 'project', overridden: [{ source: 'global', value: 'max' }] })).toEqual(['project']);
    const html = renderToString(
      <SettingField
        row={row({ path, value: dflt })}
        layer="project"
        edit={undefined}
        onSelect={() => undefined}
        onEdit={() => undefined}
        onUndo={() => undefined}
      />,
    );
    expect(html).toContain(`title="${path} — where the value comes from"`);
  });

  it('dangerous settings are marked; env overrides are called out; Danger-zone keys are read-only', () => {
    expect(field(row({ path: 'docker_in_run.enabled', value: false }))).toContain('>dangerous<');
    const env = field(
      row({ path: 'cluster.scheduler', value: true, env_override: { name: 'VIBEM_SCHEDULER_LOCK', value: false } }),
    );
    expect(env).toContain('Overridden by the environment (VIBEM_SCHEDULER_LOCK)');
    const ro = field(row({ path: 'controllers.allow_approvals', value: false }));
    expect(ro).toContain('Danger zone');
    expect(ro).not.toContain('role="switch"');
  });
});

describe('danger mode workspace keys (VM-561)', () => {
  const rowOf = (path: string, value: unknown): ConfigRow => ({ path, value, source: 'default', overridden: [] });
  const render = (r: ConfigRow) => {
    const client = new QueryClient();
    client.setQueryData(PROJECTS_KEY, [
      { id: 'P1', slug: 'shop' },
      { id: 'P2', slug: 'vibe-machine' },
    ]);
    return renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/settings">
          <ul>
            <SettingField row={r} layer="global" edit={undefined} onEdit={() => undefined} onUndo={() => undefined} />
          </ul>
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('the four workspace keys are editable; the danger switches stay read-only', () => {
    for (const path of EDITABLE_CONTROLLER_KEYS) expect(isReadOnly(path), path).toBe(false);
    expect(isReadOnly('controllers.danger_mode')).toBe(true);
    expect(isReadOnly('controllers.allow_all')).toBe(true);
    const repos = render(rowOf('controllers.danger_repos', ['vibe-machine']));
    expect(repos).not.toContain('Danger zone');
    // A project picker: one toggle chip per project, the chosen one pressed.
    expect(repos).toMatch(/aria-pressed="false"[^>]*>shop</);
    expect(repos).toMatch(/aria-pressed="true"[^>]*>vibe-machine</);
    expect(render(rowOf('controllers.danger_companion_credential', null))).not.toContain('Danger zone');
    expect(render(rowOf('controllers.danger_companion_remote', null))).not.toContain('Danger zone');
    expect(render(rowOf('controllers.danger_companion_branch', 'main'))).not.toContain('Danger zone');
    expect(render(rowOf('controllers.danger_mode', false))).toContain('Danger zone');
  });
});

describe('helpers', () => {
  it('splitDuration picks the largest whole unit', () => {
    expect(splitDuration(120, 'minutes')).toEqual({ amount: 2, unit: 'h' });
    expect(splitDuration(1440, 'minutes')).toEqual({ amount: 1, unit: 'd' });
    expect(splitDuration(90, 'minutes')).toEqual({ amount: 90, unit: 'm' });
    expect(splitDuration(48, 'hours')).toEqual({ amount: 2, unit: 'd' });
    expect(splitDuration(0, 'minutes')).toEqual({ amount: 0, unit: 'm' });
  });

  it('describeCron reads common schedules', () => {
    expect(describeCron('0 2 * * *')).toBe('every day at 02:00');
    expect(describeCron('30 9 * * 1-5')).toBe('weekdays at 09:30');
    expect(describeCron('30 9 * * mon-fri')).toBe('weekdays at 09:30'); // VM-2078: weekday names
    expect(describeCron('0 6 * * tue')).toBe('every Tuesday at 06:00');
    expect(describeCron('*/15 * * * *')).toBe('every 15 minutes');
    expect(describeCron('0 3 * * 0')).toBe('every Sunday at 03:00');
    expect(describeCron('0 0 1,15 * *')).toBeNull();
  });

  it('unknown keys get a control guessed from the value', () => {
    expect(resolveSetting('x.y', true).control.kind).toBe('switch');
    expect(resolveSetting('x.y', 3).control.kind).toBe('number');
    expect(resolveSetting('x.y', ['a']).control.kind).toBe('chips');
    expect(resolveSetting('x.y', { a: 1 }).control.kind).toBe('json');
  });
});

describe('nullable settings switched on (task 558)', () => {
  // The on/off toggle in front of a nullable number/slider stages firstValue() when the default is null; it must pass
  // the schema, or the row shows an error and the switch stays off (budget.daily_usd / per_run_usd were num(0) while
  // the schema is positive()).
  it('the first value of every nullable number/slider passes its schema', () => {
    const bad: string[] = [];
    for (const e of settingsIndex()) {
      if (e.path.includes('*') || !settingNullable(e.path)) continue;
      const c = e.meta.control;
      if (e.default !== null && e.default !== undefined) continue;
      if (c.kind !== 'number' && c.kind !== 'slider') continue;
      const first = firstValue(c, e.default);
      if (validateSetting(e.path, first) !== null) bad.push(`${e.path}=${String(first)}`);
    }
    expect(bad).toEqual([]);
  });

  it('the budgets start at a sensible USD amount and show the number input once on', () => {
    const daily = resolveSetting('budget.daily_usd', null);
    expect(firstValue(daily.control, null)).toBe(10);
    expect(firstValue(resolveSetting('budget.per_run_usd', null).control, null)).toBe(2);
    const html = wrap(<SettingInput path="budget.daily_usd" meta={daily} value={10} onChange={() => undefined} />);
    expect(html).toMatch(/<input[^>]*type="number"[^>]*value="10"/);
    expect(html).toContain('USD');
  });

  it('a default row of the auto-resolve times says never and has the switch, like the rows of kinds (VM-2520)', () => {
    const show = (path: string, value: unknown) =>
      wrap(<SettingInput path={path} meta={resolveSetting(path, value)} value={value} onChange={() => undefined} />);
    for (const kind of ['default', 'blocked']) {
      const off = show(`inbox.auto_resolve_minutes.${kind}.urgent`, null);
      expect(off, kind).toMatch(/aria-checked="false"/);
      expect(off, kind).toContain('>never<');
      expect(off, kind).not.toContain('<input');
    }
    expect(show('inbox.auto_resolve_minutes.default.low', 1440)).toMatch(/aria-checked="true"/);
    // Switched back on, it starts from the built-in time.
    expect(builtInValue('inbox.auto_resolve_minutes.default.low')).toBe(1440);
    expect(builtInValue('inbox.auto_resolve_minutes.default.urgent')).toBeNull();
  });
});

describe('optional features collapsed while off (VM-1740)', () => {
  const features = settingsIndex().filter((e) => e.meta.feature);
  const on: Record<string, unknown> = {
    'retrospective.every_tasks': 25,
    'budget.daily_usd': 10,
    'budget.per_run_usd': 2,
    gate_hooks: { publish: { url: 'https://ci.example.com/hook' } },
    'placement.dev.require': { arch: 'amd64' },
    'placement.dev.prefer': { gpu: 'nvidia' },
    'preview.ports': [5173],
  };

  it('the features the owner named carry the flag', () => {
    const paths = features.map((e) => e.path);
    for (const p of ['retrospective.every_tasks', 'budget.daily_usd', 'budget.per_run_usd', 'gate_hooks']) {
      expect(paths, p).toContain(p);
    }
    expect(paths.some((p) => /^placement\.[^.]+\.require$/.test(p))).toBe(true);
    expect(paths.some((p) => /^placement\.[^.]+\.prefer$/.test(p))).toBe(true);
    expect(paths).toContain('preview.ports');
  });

  it('featureOff: unset, empty text/list/object and a switch off count as off', () => {
    for (const v of [null, undefined, '', false, [], {}]) expect(featureOff(v), JSON.stringify(v)).toBe(true);
    for (const v of [0, 'x', true, [1], { a: 1 }]) expect(featureOff(v), JSON.stringify(v)).toBe(false);
  });

  it('off: one line "Off · Turn on", no form; on: the form', () => {
    for (const path of Object.keys(on)) {
      const meta = settingMeta(path) ?? features.find((e) => e.path === path)!.meta;
      expect(meta.feature, path).toBe(true);
      const empty = Array.isArray(on[path]) ? [] : typeof on[path] === 'object' ? {} : null;
      const off = wrap(<SettingInput path={path} meta={meta} value={empty} onChange={() => undefined} />);
      expect(off, path).toContain('data-feature="off"');
      expect(off, path).toContain(
        'aria-label="Turn on ' + meta.label.replaceAll('&', '&amp;').replaceAll("'", '&#x27;'),
      );
      expect(off, path).not.toMatch(/<input|<textarea|role="switch"/);
      const shown = wrap(<SettingInput path={path} meta={meta} value={on[path]} onChange={() => undefined} />);
      expect(shown, path).not.toContain('data-feature="off"');
      expect(shown, path).toContain(`data-control="${meta.control.kind}"`);
    }
  });

  it('a key without the flag keeps its form while empty', () => {
    const meta = settingMeta('git.commit_message_template') ?? settingsIndex().find((e) => !e.meta.feature)!.meta;
    const html = wrap(<SettingInput path="x" meta={meta} value={null} onChange={() => undefined} />);
    expect(html).not.toContain('data-feature="off"');
  });
});

describe('nullable switches (VM-406)', () => {
  // VM-1734 retired the last nullable switch (the per-channel approval overrides): only the value mapping is left.
  it('Default stores null again (the way back from an explicit on/off)', () => {
    expect(triStateValue('')).toBeNull();
    expect(triStateValue('on')).toBe(true);
    expect(triStateValue('off')).toBe(false);
  });
});

describe('context thresholds (VM-1730, VM-2780)', () => {
  it('shows tokens with separators or a share, and reads both back', () => {
    expect(contextLimitText(300_000)).toBe('300,000');
    expect(contextLimitText('40%')).toBe('40%');
    expect(contextLimitText(null)).toBe('');
    expect(['300,000', '300000', '300k', '0.3m', '40 %', '92.5%'].map(parseContextLimit)).toEqual([
      300_000,
      300_000,
      300_000,
      300_000,
      '40%',
      '92.5%',
    ]);
    expect(['', 'abc', '30,0', '-5', '40%%'].map(parseContextLimit)).toEqual(Array(5).fill(undefined));
  });
});

describe('model rule conditions in words (VM-2780)', () => {
  it('says each condition; an unknown one keeps its JSON', () => {
    expect(ruleConditionText({ modes: ['dev'], min_attempts: 2 })).toBe('dev runs, from the 3rd attempt');
    expect(ruleConditionText({ modes: ['dev', 'test'], providers: ['claude'], sizes: ['S'] })).toBe(
      'dev or test runs, on Claude, size S',
    );
    expect(ruleConditionText({ types: ['bug'], labels: ['ui', 'api'], min_budget_pct: 80 })).toBe(
      'every run, bug tasks, label ui or api, once 80% of the daily budget is spent',
    );
    expect(ruleConditionText({ modes: ['dev'], min_attempts: 10 })).toContain('11th');
    expect(ruleConditionText({ other: 1 })).toBe('every run, other 1');
    expect(ruleConditionText({ modes: ['dev', 'merge'], sizes: ['L'] }, 'simple')).toBe(
      'Build or Merge in runs, size L',
    );
  });
});

describe('the setting label keys (VM-1992)', () => {
  const press = (key: string, onLabel: boolean) => {
    const label = {} as EventTarget;
    let prevented = false;
    let selected = 0;
    labelKey(
      {
        key,
        target: onLabel ? label : ({} as EventTarget),
        currentTarget: label,
        preventDefault: () => {
          prevented = true;
        },
      },
      () => selected++,
    );
    return { prevented, selected };
  };

  it('Enter or Space on the label opens where the value comes from', () => {
    expect(press('Enter', true)).toEqual({ prevented: true, selected: 1 });
    expect(press(' ', true)).toEqual({ prevented: true, selected: 1 });
    expect(press('a', true)).toEqual({ prevented: false, selected: 0 });
  });

  it('a last word that is a glossary button is not hidden from screen readers, another one is (VM-2693)', () => {
    const label = (path: string, value: unknown) =>
      wrap(
        <SettingField
          row={{ path, value, source: 'default', overridden: [] }}
          layer="global"
          edit={undefined}
          onSelect={() => undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
        />,
      );
    const hidden = /<span aria-hidden="true"[^>]*title="[^"]*where the value comes from"/;
    const cycle = label('workflow.mode', 'direct');
    expect(cycle).toMatch(/<button[^>]*>cycle<\/button>/);
    expect(cycle).not.toMatch(hidden);
    expect(label('models.dev.claude.effort', 'medium')).toMatch(hidden);
  });

  it('a glossary term inside the label keeps its own Enter and Space: no provenance, its click not prevented', () => {
    expect(press('Enter', false)).toEqual({ prevented: false, selected: 0 });
    expect(press(' ', false)).toEqual({ prevented: false, selected: 0 });
  });
});

describe('SettingField in simple mode (VM-2206)', () => {
  const both = (r: ConfigRow, layer: 'global' | 'project' = 'global') =>
    renderBothModes(
      <ul>
        <SettingField
          row={r}
          layer={layer}
          edit={undefined}
          onEdit={() => undefined}
          onUndo={() => undefined}
          inheritHref={(p) => `/settings?setting=${p}`}
        />
      </ul>,
    );

  it('no raw key line, provenance badge or careful pill', () => {
    const r: ConfigRow = { path: 'workflow.mode', value: 'parallel', source: 'global', overridden: [] };
    const { simple, expert } = both(r);
    expect(simple).not.toMatch(/font-mono text-\[11px\] break-words text-tx3/);
    expect(simple).not.toContain('>careful<');
    expect(simple).not.toContain('data-provenance');
    expect(simple).not.toContain('<wbr/>mode');
    expect(expert).toContain('<wbr/>mode');
    expect(simple).toContain('>Reset<');
    // Expert: as before.
    expect(expert).toMatch(/font-mono text-\[11px\] break-words text-tx3/);
    expect(expert).toContain('>careful<');
    expect(expert).toMatch(/data-provenance="global"[^>]*>platform</);
  });

  it('dangerous stays; a project row says where a value that is not built-in comes from', () => {
    const { simple } = both({ path: 'budget.daily_usd', value: 10, source: 'global', overridden: [] }, 'project');
    expect(simple).toContain('>dangerous<');
    expect(simple).toMatch(/data-provenance="global"[^>]*>platform</);
    expect(simple).toContain('Platform setting →');
  });
});

describe('typing in a number field (VM-2522)', () => {
  /** Types `texts` one after another; the staged value after each (starts at `stored`). */
  const type = (stored: number, texts: string[], view = (n: number) => n) => {
    let draft: NumberDraft<number> | null = null;
    let value = stored;
    return texts.map((text) => {
      const next = typeNumber(draft, text, value);
      draft = next.draft;
      if (next.emit) value = 'number' in next.emit ? view(next.emit.number) : next.emit.restore;
      return value;
    });
  };

  it('emptying the field takes back what the keystrokes staged; typing on stages again', () => {
    expect(type(90, ['9', ''])).toEqual([9, 90]);
    expect(type(100, ['10', '1', '', '4', '45'])).toEqual([10, 1, 100, 4, 45]);
    expect(type(90, ['9', '', '3', ''])).toEqual([9, 90, 3, 90]);
  });

  it('restores the stored value, not the rounded one the field shows', () => {
    // 1 minute shown in days is 0.
    expect(type(1, ['2', ''], (days) => days * 1440)).toEqual([2880, 1]);
  });

  it('stages nothing when the field is emptied at once', () => {
    expect(typeNumber(null, '', 90)).toEqual({ draft: { text: '', before: 90, staged: false }, emit: null });
  });
});

describe('a pasted secret taken back (VM-2611)', () => {
  it('gives the secret chosen before back, never none', () => {
    // Nothing typed: the value is still the chosen secret.
    expect(secretBeforePaste('GIT_TOKEN', undefined, 'GIT_TOKEN')).toBe('GIT_TOKEN');
    // Typed over: the last choice, also one not saved yet.
    expect(secretBeforePaste({ value: 'x' }, 'OTHER', 'GIT_TOKEN')).toBe('OTHER');
    expect(secretBeforePaste({ value: 'x' }, null, 'GIT_TOKEN')).toBeNull();
    // An unsaved value kept from an earlier visit: the stored secret.
    expect(secretBeforePaste({ value: 'x' }, undefined, 'GIT_TOKEN')).toBe('GIT_TOKEN');
    expect(secretBeforePaste({ value: 'x' }, undefined, null)).toBeNull();
    // None chosen in the list stays none.
    expect(secretBeforePaste(null, 'GIT_TOKEN', 'GIT_TOKEN')).toBeNull();
  });
});

describe('a pasted secret is no invalid name (VM-2989)', () => {
  const path = 'controllers.danger_companion_credential';
  it('can be saved; blank and too long values and wrong names cannot', () => {
    expect(settingProblem(path, 'secret', { value: 'user:pass' })).toBeNull(); // secret-scan: allow (fake)
    expect(settingProblem(path, 'secret', { value: '  ' })).toBe('paste a value');
    expect(settingProblem(path, 'secret', { value: 'x'.repeat(65_537) })).toBe('the value is too long');
    expect(settingProblem(path, 'secret', 'GIT_TOKEN')).toBeNull();
    expect(settingProblem(path, 'secret', 'not a name')).not.toBeNull();
    // Only a secret row takes a value object.
    expect(settingProblem('controllers.danger_companion_branch', 'text', { value: 'x' })).not.toBeNull();
  });
});
