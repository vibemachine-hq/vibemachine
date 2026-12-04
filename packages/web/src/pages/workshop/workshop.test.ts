import { describe, expect, it } from 'vitest';
import { projectTabs } from '../ProjectPage.js';
import { repoNameOf, workshopName } from './NewWorkshop.js';
import type { Schedule } from '@vibem/shared';
import { inputsText, runbookFormProblem, runbooksEmptyText, scheduleSummary } from './RunbooksPage.js';

describe('workshop UI (task 331)', () => {
  it('derives a short name from the sentence', () => {
    expect(workshopName('Clean up the TCL living-room TV over adb: remove bloatware and ads.')).toBe(
      'Clean up the TCL living-room',
    );
    expect(workshopName('please tweak the Lenovo tablet. Keep it fast')).toBe('Tweak the Lenovo tablet');
    expect(workshopName('  ')).toBe('');
    expect(workshopName('Налаштувати роутер, щоб гостьова мережа')).toBe('Налаштувати роутер, щоб гостьова мережа');
    expect(workshopName('x'.repeat(80)).length).toBeLessThanOrEqual(60);
  });

  it('names attached repos after their URL', () => {
    expect(repoNameOf('https://github.com/0x192/universal-android-debloater.git')).toBe('universal-android-debloater');
    expect(repoNameOf('git@host:me/tools/')).toBe('tools');
    expect(repoNameOf('')).toBe('repo');
  });

  it('checks the runbook form like the master', () => {
    const row = (name: string) => ({ name, default: '', hasDefault: false, description: '' });
    expect(runbookFormProblem('', 'x', [])).toBe('Give the runbook a name.');
    expect(runbookFormProblem('n', ' ', [])).toBe('Write the steps.');
    expect(runbookFormProblem('n', 'adb {{ip}}', [row('IP')])).toMatch(/Input “IP”/);
    expect(runbookFormProblem('n', 'adb', [row('a'), row('a')])).toBe('Input names must be unique.');
    expect(runbookFormProblem('n', 'adb {{ip}} {{port}}', [row('ip')])).toBe(
      'The steps use {{port}} — add it as an input.',
    );
    expect(runbookFormProblem('n', 'adb {{ ip }}', [row('ip')])).toBeNull();
  });

  it('summarises inputs and orders workshop tabs chat-first', () => {
    expect(inputsText([{ name: 'ip' }, { name: 'packages', default: 'a b' }])).toBe('ip (required), packages = a b');
    const ws = projectTabs('workshop');
    expect(ws.slice(0, 4).map((t) => t.label)).toEqual(['Chat', 'Files', 'Runbooks', 'Memory']);
    expect(ws.map((t) => t.tab.path)).not.toContain('milestones');
    expect(projectTabs('product')[0]!.label).toBe('Controller');
  });
});

describe('runbook card schedule line (task 465)', () => {
  const sched = (id: string, name: string, cron: string, enabled = true) => ({ id, name, cron, enabled }) as Schedule;
  it('names schedules only when two have the same timing', () => {
    const a = sched('1', 'monthly', '0 9 1 * *');
    const b = sched('2', 'backup', '0 9 1 * *', false);
    const c = sched('3', 'nightly', '0 3 * * *');
    expect(scheduleSummary(c, [a, c])).not.toContain('nightly');
    expect(scheduleSummary(a, [a, b, c])).toMatch(/^monthly: /);
    expect(scheduleSummary(b, [a, b, c])).toMatch(/^backup: .*\(off\)$/);
  });
});

describe('runbooks empty state (VM-429)', () => {
  it('uses workshop copy only for workshops; products point at the controller', () => {
    expect(runbooksEmptyText('workshop')).toContain('Ask the agent in a chat');
    const product = runbooksEmptyText('product');
    expect(product).not.toMatch(/TV|in a chat/);
    expect(product).toContain('Ask the controller');
  });
});
