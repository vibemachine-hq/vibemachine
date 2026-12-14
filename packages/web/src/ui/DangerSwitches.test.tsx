// Danger switches card (VM-621): a switch on only in the global layer shows as inherited in a project's card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DangerSwitches, layerSwitchState, switchCount } from './DangerSwitches.js';

const NOW = Date.parse('2026-12-04T00:00:00Z');
const IN_1H = new Date(Date.now() + 3_600_000).toISOString();
const P = '01JPROJ0000000000000000001';

function doc(data: object, effective: object, layer: 'global' | 'project' = 'project'): ConfigDocument {
  return {
    layer,
    project_id: layer === 'project' ? P : null,
    data,
    version: 1,
    updated_at: null,
    effective,
  } as unknown as ConfigDocument;
}

const globalOn = { permissions_presets: { allow_approvals: '2026-12-04T01:00:00Z' } };

describe('layerSwitchState / switchCount (VM-621)', () => {
  it('a switch on only globally is inherited in the project card', () => {
    const d = doc({}, globalOn);
    expect(layerSwitchState(d, 'allow_approvals', P, NOW)).toEqual({
      on: true,
      until: '2026-12-04T01:00:00Z',
      inherited: true,
    });
    expect(switchCount(d, P, NOW)).toBe('1 on globally');
  });

  it("the project's own switch is not inherited", () => {
    const d = doc(globalOn, globalOn);
    expect(layerSwitchState(d, 'allow_approvals', P, NOW).inherited).toBe(false);
    expect(switchCount(d, P, NOW)).toBe('1 switch on');
  });

  it('own and inherited switches are counted apart; expired ones not at all', () => {
    const effective = {
      permissions_presets: {
        ...globalOn.permissions_presets,
        allow_all: '2026-12-10T00:00:00Z',
        allow_security_changes: '2026-12-03T23:00:00Z',
      },
    };
    const d = doc({ permissions_presets: { allow_all: '2026-12-10T00:00:00Z' } }, effective);
    expect(switchCount(d, P, NOW)).toBe('1 switch on · 1 on globally');
  });

  it('the global card never calls its switches inherited', () => {
    const d = doc(globalOn, globalOn, 'global');
    expect(layerSwitchState(d, 'allow_approvals', undefined, NOW).inherited).toBe(false);
    expect(switchCount(doc({}, globalOn, 'global'), undefined, NOW)).toBe('1 switch on');
  });
});

function render(d: ConfigDocument, projectId?: string): string {
  const c = new QueryClient();
  c.setQueryData(['config', 'danger'], { active: [], warning: 'Dangerous.' });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/">
        <DangerSwitches doc={d} projectId={projectId} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('DangerSwitches card (VM-621)', () => {
  const on = { permissions_presets: { allow_approvals: IN_1H } };

  it('project card: an inherited switch is marked "on globally", its toggle disabled with the way to turn it off', () => {
    const html = render(doc({}, on), P);
    expect(html).toContain('1 on globally');
    expect(html).not.toContain('1 switch on');
    expect(html).toMatch(/on globally · (59|60) min left|on globally · 1 h 00 min left/);
    expect(html).toContain('href="/settings?section=security"');
    expect(html).toContain('Settings › Security');
    expect(html).toMatch(
      /role="switch" aria-checked="true" aria-label="Controllers may approve gated actions" disabled=""/,
    );
    // The other switches stay usable.
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Controllers may do everything"(?! disabled)/);
  });

  it("project card: the project's own switch stays a working toggle; it shows as a preset with its expiry (VM-1929)", () => {
    const html = render(doc(on, on), P);
    expect(html).toContain('preset · permissions_presets.allow_approvals');
    expect(html).toContain('data-testid="danger-until"');
    expect(html).toContain('Its permissions expire');
    expect(html).toContain('1 switch on');
    expect(html).not.toContain('on globally');
    expect(html).toMatch(
      /role="switch" aria-checked="true" aria-label="Controllers may approve gated actions"(?! disabled)/,
    );
  });

  it('global card: an on switch is the layer’s own', () => {
    const html = render(doc(on, on, 'global'));
    expect(html).toContain('1 switch on');
    expect(html).not.toContain('on globally');
    expect(html).not.toContain('data-testid="danger-inherited"');
  });
});
