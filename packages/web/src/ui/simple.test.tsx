// Simple mode kit (VM-2197): ExpertOnly, OnDemand, the plain-words glossary and ModePill in both modes; expert mode
// renders exactly what the component rendered before the kit.
import { isRunAccessKey, NOTIFY_EVENTS, SETTING_GROUPS, SETTING_SUBGROUPS, settingsIndex } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { displayValue } from './config.js';
import { ModePill } from './kit.js';
import { renderBothModes } from './renderModes.js';
import { nodeDownText } from './nodeDown.js';
import { resolveSetting, SettingInput } from './SettingField.js';
import { statusGroupLabels } from '../pages/runs/model.js';
import { CONTEXT_ROWS } from '../pages/settings/ContextLimits.js';
import { GUARD_SESSIONS } from '../pages/settings/guardLimitsModel.js';
import { NOTIFY_LABELS, notifyLabel } from '../pages/settings/NotificationsSettings.js';
import { CADENCE_PRESETS } from '../pages/settings/SettingsGroups.js';
import {
  ExpertOnly,
  OnDemand,
  PLAIN_ON_LIMIT,
  PLAIN_SETTINGS,
  PLAIN_TERMS,
  plainCatalogText,
  plainSetting,
  plainTerm,
  usePlain,
} from './simple.js';

function Words({ terms }: { terms: string[] }) {
  const plain = usePlain();
  return <p>{terms.map(plain).join(' | ')}</p>;
}

describe('ExpertOnly', () => {
  it('renders nothing in simple mode and its children unchanged in expert mode', () => {
    const { simple, expert } = renderBothModes(
      <div>
        <span>kept</span>
        <ExpertOnly>
          <span data-testid="model">claude-opus · high</span>
        </ExpertOnly>
      </div>,
    );
    expect(simple).toBe('<div><span>kept</span></div>');
    expect(expert).toBe('<div><span>kept</span><span data-testid="model">claude-opus · high</span></div>');
  });
});

describe('OnDemand', () => {
  const node = (
    <OnDemand label="Cost">
      <span>$1.20</span>
    </OnDemand>
  );

  it('expert mode: the children as they are, no wrapper element', () => {
    expect(renderBothModes(node).expert).toBe('<span>$1.20</span>');
  });

  it('always: the same fold in both modes (VM-2759)', () => {
    const { simple, expert } = renderBothModes(
      <OnDemand always label="How">
        <p>x</p>
      </OnDemand>,
    );
    expect(expert).toBe(simple);
    expect(expert).toMatch(/^<details/);
  });

  it('simple mode: a native fold, closed by default, with its label as the summary (keyboard: Tab + Enter/Space)', () => {
    const { simple } = renderBothModes(node);
    expect(simple).toMatch(/^<details data-on-demand="true" class="[^"]*">/);
    expect(simple).not.toMatch(/<details[^>]*\sopen/);
    expect(simple).toMatch(/<summary[^>]*>.*Cost<\/summary>/);
    // A summary is focusable and toggles with Enter/Space by itself: no tabindex or key handler needed.
    expect(simple).not.toContain('tabindex');
    expect(simple).toContain('<span>$1.20</span>');
  });
});

describe('plain-words glossary', () => {
  it('fixes the run-mode words once: dev → Build, test → Check, merge → Merge in', () => {
    expect(plainTerm('dev', 'simple')).toBe('Build');
    expect(plainTerm('test', 'simple')).toBe('Check');
    expect(plainTerm('merge', 'simple')).toBe('Merge in');
    expect(plainTerm('controller', 'simple')).toBe('Controller');
    expect(plainTerm('chat', 'simple')).toBe('Chat');
  });

  it('one word per thing on every page (VM-2511): machine, Done when, Ended, the choices at a usage limit', () => {
    const down = { name: 'pi5', last_heartbeat: null };
    expect(nodeDownText(down, 'simple')).toBe('machine pi5 offline');
    expect(plainTerm('node offline', 'simple')).toBe('machine offline');
    expect(statusGroupLabels('simple').stopped.toLowerCase()).toBe(plainTerm('stopped', 'simple'));
    expect(statusGroupLabels('expert').stopped).toBe('Stopped');
    const meta = resolveSetting('limits.on_limit', 'wait');
    const { simple, expert } = renderBothModes(
      <SettingInput path="limits.on_limit" meta={meta} value="wait" onChange={() => {}} />,
    );
    for (const word of Object.values(PLAIN_ON_LIMIT)) {
      expect(simple).toContain(word);
      expect(expert).not.toContain(word);
    }
  });

  it('expert mode returns every word unchanged; unknown words stay as they are in both modes', () => {
    for (const term of Object.keys(PLAIN_TERMS)) expect(plainTerm(term, 'expert')).toBe(term);
    expect(plainTerm('workshop-xyz', 'simple')).toBe('workshop-xyz');
    // Not an inherited key of the map.
    expect(plainTerm('toString', 'simple')).toBe('toString');
  });

  it('covers the terms the research named and gives each a different, non-empty word', () => {
    for (const term of ['cycle', 'phase', 'gate', 'effort', 'sleeping', 'default', 'Fresh context']) {
      expect(plainTerm(term, 'simple')).not.toBe(term);
    }
    for (const word of Object.values(PLAIN_TERMS)) expect(word.trim()).not.toBe('');
  });

  it('usePlain follows the mode of the provider, and is expert without one', () => {
    const terms = ['dev', 'sleeping', 'default', 'lane'];
    const { simple, expert } = renderBothModes(<Words terms={terms} />);
    expect(simple).toBe('<p>Build | idle | if no answer | lane</p>');
    expect(expert).toBe('<p>dev | sleeping | default | lane</p>');
    expect(renderToString(<Words terms={terms} />)).toBe(expert);
  });
});

describe('texts of the settings simple mode shows (VM-2975)', () => {
  /** The words of expert mode: run modes and nodes. */
  const OLD = /\b(dev|merge and test|test (runs?|pass(es)?)|merge runs?|nodes?)\b/i;
  // Settings › General and Notifications; the model table and the access ladder show no texts of the catalog.
  const shown = settingsIndex().filter(
    ({ path, meta }) =>
      (meta.basic || path.startsWith('notifications.')) &&
      !/^(models|notifications\.(routes|approvals))\./.test(path) &&
      !isRunAccessKey(path),
  );

  it('say Build, Check, Merge in and machine in simple mode; expert mode keeps the catalog', () => {
    expect(shown.map((e) => e.path)).toContain('workflow.mode');
    for (const { path, meta } of shown) {
      const plain = plainSetting(path, meta, 'simple');
      const hints = plain.control.kind === 'select' ? Object.values(plain.control.hints ?? {}) : [];
      for (const text of [plain.label, plain.description, ...hints]) expect(text, path).not.toMatch(OLD);
      expect(plainSetting(path, meta, 'expert')).toBe(meta);
    }
  });

  it('every other setting too, as the search and a link show it (VM-3035)', () => {
    const text = (path: string) => {
      const m = plainSetting(path, settingsIndex().find((e) => e.path === path)!.meta, 'simple');
      return `${m.label}: ${m.description}`;
    };
    // What may stay: a dev server, Node.js, config keys, tests and the task form's "Test run" field.
    const kept =
      /dev server|Node and browsers|full test run|Test run in its form|[\w-]+(\.[\w-]+)+|vibem [\w -]+|<[^>]*>/g;
    for (const { path, meta } of settingsIndex()) {
      const plain = plainSetting(path, meta, 'simple');
      const hints = plain.control.kind === 'select' ? Object.values(plain.control.hints ?? {}) : [];
      for (const t of [plain.label, plain.description, ...hints]) {
        expect(t.replace(kept, ''), path).not.toMatch(
          /\b(dev|nodes?|(test|merge) (runs?|sessions?)|merge and test)\b|\((test|merge)[,)]/i,
        );
      }
    }
    expect(text('modes.dev.max_run_minutes')).toMatch(/^Run length \(Build runs\): Longest a Build run may take/);
    expect(text('cycle.max_hours')).toContain('the Merge in and Check phases follow');
    expect(text('resources.oom_retry')).toContain('A Build, Check or Merge in run killed');
    expect(text('placement.test.require')).toMatch(/^Required machine labels \(Check runs\): Machine labels a machine/);
    expect(text('preview.ports')).toContain('a dev server on 5173');
    expect(text('resources.limits.pids')).toContain('Node and browsers abort');
    expect(text('task_types.design.guards.api_calls')).toContain('(guards.run.dev.api_calls)');
    const notes = Object.values(SETTING_SUBGROUPS).flatMap((g) => g.flatMap((x) => (x.note ? [x.note] : [])));
    expect(notes.map(plainCatalogText).join(' ')).toContain('how strictly Build and Check runs check work');
    expect(notes.map(plainCatalogText).join(' ')).not.toMatch(/\b(dev|nodes?|test runs?)\b/i);
    expect(plainCatalogText('Secret scan before merges; run the tests; a test machine')).toBe(
      'Secret scan before merges; run the tests; a test machine',
    );
  });

  it('the Advanced view a link opens: group notes, presets, names of choices and of an unset value (VM-3049)', () => {
    const texts = [
      ...SETTING_GROUPS.map((g) => g.description),
      ...CADENCE_PRESETS.map((p) => p.hint),
      ...[...CONTEXT_ROWS, ...GUARD_SESSIONS].map((r) => r.label),
    ].map(plainCatalogText);
    for (const { path, meta } of settingsIndex()) {
      const { control, nullLabel } = plainSetting(path, meta, 'simple');
      if (nullLabel) texts.push(nullLabel);
      if (control.kind === 'select' || control.kind === 'chips') texts.push(...Object.values(control.labels ?? {}));
    }
    for (const t of texts) expect(t).not.toMatch(/\b(dev|nodes?|(test|merge) (runs?|pass(es)?))\b/i);
    expect(texts).toContain('direct mode: a Build phase of at most 4 h');
    expect(texts).toContain('Machine settings');
    expect(displayValue('resources.limits.cpus', null, 'simple')).toBe('machine max (auto)');
    expect(displayValue('resources.limits.cpus', null)).toBe('node max (auto)');
  });

  it('name existing settings and choices only', () => {
    const index = new Map(settingsIndex().map((e) => [e.path, e.meta]));
    for (const [path, text] of Object.entries(PLAIN_SETTINGS)) {
      const control = index.get(path)?.control;
      expect(control, path).toBeDefined();
      if (text.hints) {
        expect(Object.keys(text.hints), path).toEqual(control?.kind === 'select' ? control.options : []);
      }
    }
  });

  it('reach the control: the line under each choice, the model field names', () => {
    const cycle = renderBothModes(
      <SettingInput
        path="workflow.mode"
        meta={resolveSetting('workflow.mode', 'direct')}
        value="direct"
        onChange={() => {}}
      />,
    );
    expect(cycle.simple).toContain('Build, Merge in and Check take turns');
    expect(cycle.expert).toContain('Dev, merge and test take turns');
    const label = (mode: 'simple' | 'expert') =>
      plainSetting('models.dev.claude.model', resolveSetting('models.dev.claude.model', ''), mode).label;
    expect(label('simple')).toBe('Model (Build, Claude)');
    expect(label('expert')).toBe('Model (dev, Claude)');
  });

  it('notification events', () => {
    for (const e of NOTIFY_EVENTS) {
      const { label, hint } = notifyLabel(e, 'simple');
      expect(`${label} ${hint}`).not.toMatch(/\b(dev|test|merge|node)\b/);
      expect(notifyLabel(e, 'expert')).toBe(NOTIFY_LABELS[e]);
    }
    expect(notifyLabel('node_offline', 'simple').label).toBe('Machine offline');
  });
});

describe('ModePill', () => {
  it('expert: the mode token in mono as before; simple: the plain word in the normal font', () => {
    const { simple, expert } = renderBothModes(<ModePill mode="dev" />);
    // Outside a provider (existing callers and tests) it is exactly the expert pill.
    expect(renderToString(<ModePill mode="dev" />)).toBe(expert);
    expect(expert).toContain('>dev</span>');
    expect(expert).toContain('font-mono');
    expect(simple).toContain('>Build</span>');
    expect(simple).not.toContain('font-mono');
    expect(renderBothModes(<ModePill mode="merge" />).simple).toContain('>Merge in</span>');
  });
});
