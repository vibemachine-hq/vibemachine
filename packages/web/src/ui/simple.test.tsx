// Simple mode kit (VM-2197): ExpertOnly, OnDemand, the plain-words glossary and ModePill in both modes; expert mode
// renders exactly what the component rendered before the kit.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModePill } from './kit.js';
import { renderBothModes } from './renderModes.js';
import { nodeDownText } from './nodeDown.js';
import { resolveSetting, SettingInput } from './SettingField.js';
import { statusGroupLabels } from '../pages/runs/model.js';
import { ExpertOnly, OnDemand, PLAIN_ON_LIMIT, PLAIN_TERMS, plainTerm, usePlain } from './simple.js';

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
