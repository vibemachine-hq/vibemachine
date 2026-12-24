// The Automation tab (VM-1445): pipelines, rules, schedules and runbooks as one-line rows with a section switch.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Automation, Pipeline, Project, Runbook, Schedule } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AutomationTab, automationSection } from '../ProjectFrame.js';
import { pipelinesKey } from '../pipelines/PipelinesPage.js';
import { runbooksKey } from '../workshop/RunbooksPage.js';
import { AUTOMATIONS_KEY, execKey } from './AutomationsPanel.js';
import { schedulesKey } from './SchedulesSection.js';

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', kind: 'product', status: 'active', version: 1 } as Project;
const pipeline = {
  id: '01JPIPE0000000000000000001',
  project_id: P,
  name: 'release',
  description: 'Merge develop into main and tag',
  enabled: true,
  approval: true,
  triggers: [],
  steps: [{}, {}, {}],
  version: 1,
} as unknown as Pipeline;
const rule = {
  id: '01JRULE0000000000000000001',
  project_id: P,
  name: 'Test after a dev session',
  enabled: true,
  when: { events: ['run.ended'] },
  then: { kind: 'start_run', mode: 'test' },
  max_per_hour: 10,
  version: 1,
} as unknown as Automation;
const runbook = {
  id: '01JRBOK0000000000000000001',
  project_id: P,
  name: 'Prune screenshots',
  prompt: 'Remove old screenshots\nthen report',
  inputs: [],
  requires: { tools: [], devices: [] },
  policy: 'ask',
  version: 1,
} as unknown as Runbook;

function render(path: string, schedules: Schedule[] = []) {
  const c = new QueryClient();
  c.setQueryData(pipelinesKey(P), [pipeline]);
  c.setQueryData(AUTOMATIONS_KEY, [rule]);
  c.setQueryData(execKey(rule.id), []);
  c.setQueryData(schedulesKey(P), schedules);
  c.setQueryData(runbooksKey(P), [runbook]);
  c.setQueryData(['projects'], [project]);
  c.setQueryData(['config', 'effective', 'timezone'], 'UTC');
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <AutomationTab project={project} sub="" />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('Automation tab (VM-1445)', () => {
  it('?section= picks one section; unknown values show all', () => {
    expect(automationSection('rules')).toBe('rules');
    expect(automationSection('nope')).toBeNull();
    expect(automationSection(null)).toBeNull();
  });

  it('every section as rows with a ⋮ menu, the counts in the switch, the schedules empty line, the log line', () => {
    const html = render('/projects/shop/automation');
    for (const s of ['Pipelines', 'Automations', 'Schedules', 'Runbooks']) expect(html).toContain(`aria-label="${s}"`);
    expect(html).toContain('aria-label="Pipeline release"');
    expect(html).toContain('3 steps · approval');
    expect(html).toContain('aria-label="Run release…"');
    expect(html).toContain('aria-label="release: edit, test, runs, delete"');
    expect(html).toContain('aria-label="Rule Test after a dev session"');
    expect(html).toContain('aria-label="Test after a dev session enabled"');
    expect(html).toContain('aria-label="Runbook Prune screenshots"');
    expect(html).toContain('aria-label="Run Prune screenshots now"');
    expect(html).toContain('No schedules yet.');
    expect(html).toContain('Execution log: 0 today');
    expect(html).toMatch(/role="radio"[^>]*><span>Rules<span[^>]*>1<\/span>/);
    // No primary add button on the tab: one per view, and here none is the main action.
    expect(html).not.toMatch(/bg-ac[^"]*"[^>]*>(<svg[^>]*>.*?<\/svg>)?<span>(Pipeline|Runbook)<\/span>/);
  });

  it('names are cut with their title, words before raw forms, "never run" (VM-2761)', () => {
    const nightly = {
      id: '01JSCHD0000000000000000001',
      project_id: P,
      name: 'Nightly full test',
      cron: '0 3 * * *',
      action: { kind: 'start_run', mode: 'test' },
      enabled: true,
      version: 1,
    } as unknown as Schedule;
    const html = render('/projects/shop/automation', [nightly, { ...nightly, id: 'S2', cron: '*/7 1-5 * * *' }]);
    const link = /<a[^>]*data-row-link[^>]*>release<\/a>/.exec(html)?.[0] ?? '';
    expect(link).toContain('title="release"');
    expect(link).toContain('md:truncate');
    expect(link).not.toMatch(/font-mono|text-blue/);
    expect(html).toContain('<span title="0 3 * * *">every day at 03:00</span>');
    expect(html).toContain('<span class="font-mono">*/7 1-5 * * *</span>');
    expect(html).toContain('title="run.ended (at most 10 per hour)">after a run ended</span>');
    expect(html).toContain('never run');
    expect(html).not.toMatch(/>never</);
  });

  it('a chosen section hides the others at 1280 only', () => {
    const html = render('/projects/shop/automation?section=rules');
    expect(html).toMatch(/id="automation-pipelines" class="[^"]*md:hidden/);
    expect(html).toMatch(/id="automation-rules" class="(?![^"]*md:hidden)/);
  });
});
