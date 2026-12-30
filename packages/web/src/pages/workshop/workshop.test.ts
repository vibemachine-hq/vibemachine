import { describe, expect, it } from 'vitest';
import { currentTab, projectTabs } from '../ProjectPage.js';
import { attachedRepos, shortRemote } from './WorkshopSide.js';
import { afterFailure, repoNameOf, workshopName } from './NewWorkshop.js';
import type { Repo, Schedule } from '@vibem/shared';
import {
  inputsText,
  runbookFormProblems,
  runbooksEmptyText,
  runbookTriggerProblem,
  scheduleSummary,
  triggerText,
} from './RunbooksPage.js';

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

  it('says what is left to do after a failed step, with the repos not attached (VM-2593)', () => {
    expect(afterFailure([])).toBe(
      'Try again goes on from the failed step. Open workshop keeps your message there as a draft.',
    );
    expect(afterFailure(['tool', 'docs'])).toMatch(/Not attached yet: tool, docs\.$/);
  });

  it('names attached repos after their URL', () => {
    expect(repoNameOf('https://github.com/0x192/universal-android-debloater.git')).toBe('universal-android-debloater');
    expect(repoNameOf('git@host:me/tools/')).toBe('tools');
    expect(repoNameOf('')).toBe('repo');
  });

  it('checks the runbook form like the master', () => {
    const row = (name: string) => ({ name, default: '', hasDefault: false, description: '' });
    const first = (...a: Parameters<typeof runbookFormProblems>) => runbookFormProblems(...a)[0]?.text ?? null;
    expect(first('', 'x', [])).toBe('Give the runbook a name.');
    expect(first('n', ' ', [])).toBe('Write the steps.');
    expect(first('n', 'adb {{ip}}', [row('IP')])).toMatch(/Input “IP”/);
    expect(first('n', 'adb', [row('a'), row('a')])).toBe('Input names must be unique.');
    expect(first('n', 'adb {{ip}} {{port}}', [row('ip')])).toBe('The steps use {{port}} — add it as an input.');
    expect(first('n', 'adb {{ ip }}', [row('ip')])).toBeNull();
  });

  it('a device trigger needs a default for every input (task VM-31)', () => {
    const row = (name: string, def?: string) => ({
      name,
      default: def ?? '',
      hasDefault: def !== undefined,
      description: '',
    });
    expect(runbookTriggerProblem('', [row('ip')])).toBeNull();
    expect(runbookTriggerProblem('TCL TV', [row('ip'), row('port', '5555'), row(' ')])).toBe(
      'A device trigger needs a default for every input (ip).',
    );
    expect(runbookTriggerProblem('TCL TV', [row('ip', '')])).toBeNull();
    expect(triggerText({ kind: 'device_online', device: 'TCL TV' })).toBe('when TCL TV comes online');
  });

  it('summarises inputs and orders workshop tabs chat-first', () => {
    expect(inputsText([{ name: 'ip' }, { name: 'packages', default: 'a b' }])).toBe('ip (required), packages = a b');
    const ws = projectTabs('workshop');
    expect(ws.map((t) => t.tab.path)).not.toContain('milestones');
    expect(projectTabs('product')[0]!.label).toBe('Controller');
    // Products (VM-1440, design VM-1426): nine tabs with the Gallery (VM-3126) and Builds (VM-3140), no More.
    const product = projectTabs('product');
    expect(product.map((t) => t.label)).toEqual([
      'Controller',
      'Board',
      'Runs',
      'Gallery',
      'Builds',
      'Workbench',
      'Memory',
      'Automation',
      'Settings',
    ]);
    expect(product.some((t) => t.more)).toBe(false);
  });

  it("shows DESIGN's six workshop tabs, the product tabs behind More (VM-712)", () => {
    const ws = projectTabs('workshop');
    expect(ws.filter((t) => !t.more).map((t) => t.label)).toEqual([
      'Chat',
      'Files',
      'Runbooks',
      'Memory',
      'Terminal',
      'Settings',
    ]);
    expect(ws.filter((t) => t.more).map((t) => t.label)).toEqual([
      'Controller',
      'Board',
      'Runs',
      'Gallery',
      'Builds',
      'Automation', // VM-1440: Inbox → Needs you, Repos → Settings, Containers → Files, rules → Automation
    ]);
    expect(currentTab(ws, '').key).toBe('chats');
    expect(currentTab(ws, 'workbench/terminal').key).toBe('terminal');
    expect(currentTab(ws, 'workbench').key).toBe('workbench');
    expect(currentTab(ws, 'workbench/browser').key).toBe('workbench');
    expect(currentTab(ws, 'board').more).toBe(true);
    expect(currentTab(ws, 'milestones').key).toBe('chats');
    // A product has no Terminal tab: the workbench terminal stays the Workbench tab.
    expect(currentTab(projectTabs('product'), 'workbench/terminal').key).toBe('workbench');
  });

  it('lists attached repos without the workspace and shortens their remotes (VM-712)', () => {
    const repo = (path: string) => ({ path }) as Repo;
    expect(attachedRepos([repo('.'), repo('tools/uad'), repo('')]).map((r) => r.path)).toEqual(['tools/uad']);
    expect(shortRemote('https://github.com/0x192/universal-android-debloater.git')).toBe(
      'github.com/0x192/universal-android-debloater',
    );
    expect(shortRemote('https://gitea.example.com/a/b/c/tools.git')).toBe('gitea.example.com/…/tools');
    expect(shortRemote('git@gitea.example.com:me/scripts.git')).toBe('gitea.example.com/me/scripts');
    expect(shortRemote('owner/repo')).toBe('owner/repo');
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
    expect(runbooksEmptyText({ kind: 'workshop', status: 'active' })).toContain('Ask the agent in a chat');
    expect(runbooksEmptyText({ kind: 'product', status: 'deleted' })).not.toMatch(/add one here|Ask the/);
    const product = runbooksEmptyText({ kind: 'product', status: 'active' });
    expect(product).not.toMatch(/TV|in a chat/);
    expect(product).toContain('Ask the controller');
  });
});
