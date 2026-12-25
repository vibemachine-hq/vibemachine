// First-run setup wizard (task 379; onboarding v2, VM-1750): the five screens, prefills, drafts and guided state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, AuthSetupInfo } from '@vibem/shared';
import { ACCOUNTS_KEYS } from '../pages/AccountsPage.js';
import { TEMPLATES_KEY } from '../pages/templates/Templates.js';
import { renderToString } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setupDefaultsBody,
  setupDefaultsProblem,
  SETUP_INFO_KEY,
  SetupWizard,
  skipStep,
  stepMark,
  DRAFT_KEY,
  GUIDED_STATE_KEY,
  firstTaskBody,
  firstTaskPrefill,
  loadDraft,
  loadGuided,
  saveDraft,
  saveGuided,
  type SetupDraft,
} from './SetupWizard.js';
import { firstProjectBody, repoNameFromUrl, type FirstProjectForm } from '../pages/FirstProjectFields.js';

const tool = (name: string, category: string, recommended: boolean, size_mb: number) =>
  ({ name, category, recommended, size_mb, description: name, source: 'tool' }) as AuthSetupInfo['tools'][number];
const tools = [tool('claude', 'agent', true, 210), tool('codex', 'agent', true, 160)];
const setupInfo = (install_kind: 'compose' | 'native') => ({
  tools,
  install_kind,
  default_tools: ['claude'],
  git: { provider: 'builtin', choices: ['builtin', 'gitea', 'none'] },
});

/** A Map-backed Storage. */
const memoryStorage = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  } as Storage;
};

describe('setup wizard, onboarding v2 (VM-1750)', () => {
  it('starts with the setup code and the password on one screen, five steps, tools and git deferred', () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, setupInfo('compose'));
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Enter the setup code');
    expect(html).toContain('Choose the owner password');
    expect(html).toContain('Docker Compose install');
    expect(html).toContain('docker logs vibem-master-1 2&gt;&amp;1 | grep &#x27;Setup code:&#x27;');
    expect(html).not.toContain('journalctl -u vibemachine-master');
    expect(html).not.toContain('break-all');
    expect(html).toContain('1 / 5');
    for (const s of ['Code and password', 'AI account', 'First project', 'First task', 'Ready check'])
      expect(html).toContain(s);
    // No tools or git provider choice up front: named as deferred defaults.
    expect(html).not.toContain('Which tools');
    expect(html).not.toContain('Git provider');
    expect(html).toContain('the built-in git server');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('Set up and sign in');
    expect(html).not.toContain('>Skip<');
  });

  it('shows only the native journal command for a native install', () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, setupInfo('native'));
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Native install (systemd)');
    expect(html).toContain('journalctl -u vibemachine-master | grep &#x27;Setup code:&#x27;');
    expect(html).not.toContain('docker logs vibem-master-1');
  });

  it('prefills the first task: the template sample, a plan from the description, else a README', () => {
    const sample = { title: 'Add a README section', description: 'Say what it does.' };
    expect(firstTaskPrefill({ source: 'new', name: 'A', description: '' }, sample)).toEqual(sample);
    expect(firstTaskPrefill({ source: 'existing', name: 'A', description: '' }, null).title).toMatch(/README/);
    const plan = firstTaskPrefill({ source: 'description', name: ' Sync ', description: ' Syncs playlists. ' }, sample);
    expect(plan.title).toBe('Plan Sync and build its first step');
    expect(plan.description).toMatch(/^Syncs playlists\.\n\n.*file the rest of the work as tasks/s);
  });

  it('keeps the guided step, project and task across a reload; a broken entry starts at the AI account', () => {
    const none = { title: '', description: '' };
    const store = memoryStorage();
    expect(loadGuided(store)).toEqual({ step: 1, project: null, task: null, skipped: [], taskDraft: none });
    const state = {
      step: 4,
      project: { id: 'P1', slug: 'sync', name: 'Sync' },
      task: { id: 'T1', key: 'SYNC-1', title: 'Plan' },
      skipped: [1],
      taskDraft: { title: 'Plan', description: 'Syncs playlists.' },
    };
    saveGuided(state, store);
    expect(loadGuided(store)).toEqual(state);
    saveGuided({ ...state, step: 99, project: null }, store);
    expect(loadGuided(store)).toEqual({ step: 4, project: null, task: null, skipped: [1], taskDraft: none });
    // Saved before the draft was kept, or another shape: no draft, the rest stays.
    store.setItem(GUIDED_STATE_KEY, JSON.stringify({ ...state, taskDraft: { title: 1 } }));
    expect(loadGuided(store)).toEqual({ ...state, taskDraft: none });
    store.setItem(GUIDED_STATE_KEY, '{nope');
    expect(loadGuided(store).step).toBe(1);
  });
});

describe('guided first run (VM-1657)', () => {
  const form = (patch: Partial<FirstProjectForm>): FirstProjectForm => ({
    source: 'new',
    name: 'Sync Music',
    url: '',
    credential: null,
    template: 'generic',
    sample: true,
    description: '',
    ...patch,
  });
  it('asks for the protected templates only once signed in (VM-1981)', () => {
    const templatesEnabled = (resume: boolean) => {
      const c = new QueryClient();
      c.setQueryData(SETUP_INFO_KEY, setupInfo('compose'));
      renderToString(
        <QueryClientProvider client={c}>
          <SetupWizard resume={resume} />
        </QueryClientProvider>,
      );
      const query = c.getQueryCache().find({ queryKey: TEMPLATES_KEY });
      return (query?.options as { enabled?: unknown } | undefined)?.enabled;
    };
    // The code and password step runs before the owner session: no GET /api/v1/templates (it answered 401).
    expect(templatesEnabled(false)).toBe(false);
    // The guided steps after it run signed in and need them (the first project's sample task).
    expect(templatesEnabled(true)).toBe(true);
  });

  it('resumes at the AI account step, skippable, without the setup info', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <SetupWizard resume />
      </QueryClientProvider>,
    );
    expect(html).toContain('2 / 5');
    expect(html).toContain('Add an AI account');
    expect(html).toContain('>Skip<');
    expect(html).not.toContain('>Back<');
  });
  it('the AI account step: Add is the only main button without an account, Continue comes with one (VM-2805)', () => {
    const footer = (accounts: Partial<Account>[]) => {
      const client = new QueryClient();
      client.setQueryData(ACCOUNTS_KEYS.list, accounts);
      const html = renderToString(
        <QueryClientProvider client={client}>
          <SetupWizard resume />
        </QueryClientProvider>,
      );
      return [...html.split('<footer')[1]!.matchAll(/<button type="(\w+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);
    };
    expect(footer([])).toEqual([
      ['button', 'Skip'],
      ['button', 'Add an AI account'],
    ]);
    expect(footer([{ id: 'A1', name: 'a', provider: 'claude', kind: 'api_key', nodes: [], node_states: {} }])).toEqual([
      ['button', 'Skip'],
      ['submit', 'Continue — first project'],
    ]);
  });
  it('from a description: a new project carrying it; without one it cannot be sent', () => {
    expect(firstProjectBody(form({ source: 'description', sample: false, description: ' Syncs playlists ' }))).toEqual({
      body: { name: 'Sync Music', description: 'Syncs playlists' },
    });
    expect(firstProjectBody(form({ source: 'description' }))).toEqual({
      problem: 'Describe what the project should do.',
    });
  });
  it('a new project: name, template and the sample task', () => {
    expect(firstProjectBody(form({}))).toEqual({ body: { name: 'Sync Music', sample_task: true } });
    expect(firstProjectBody(form({ template: 'node-ts', sample: false }))).toEqual({
      body: { name: 'Sync Music', template: 'node-ts' },
    });
    expect(firstProjectBody(form({ name: '  ' }))).toEqual({ problem: 'Name the project.' });
  });
  it('an existing repository: its URL as the code repo, the pasted credential for http(s) only', () => {
    expect(
      firstProjectBody(
        form({ source: 'existing', url: 'https://git.example.com/me/app.git', credential: { value: 'tok' } }),
      ),
    ).toEqual({
      body: {
        name: 'Sync Music',
        sample_task: true,
        repos: [
          { name: 'app', role: 'code', remote: 'https://git.example.com/me/app.git', credential: { value: 'tok' } },
        ],
      },
    });
    const ssh = firstProjectBody(
      form({ source: 'existing', url: 'git@git.example.com:me/app.git', credential: { value: 'tok' } }),
    );
    expect(ssh).toMatchObject({ body: { repos: [{ name: 'app', remote: 'git@git.example.com:me/app.git' }] } });
    expect(JSON.stringify(ssh)).not.toContain('credential');
    // VM-2176: an ssh remote takes a pasted private key or a vault secret (picked or generated).
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'; // secret-scan: allow (fake)
    const sshKey = (credential: FirstProjectForm['credential']) =>
      firstProjectBody(form({ source: 'existing', url: 'git@git.example.com:me/app.git', credential }));
    expect(sshKey({ value: key })).toMatchObject({ body: { repos: [{ credential: { value: key } }] } });
    expect(sshKey({ secret: 'SYNC_MUSIC_APP_SSH' })).toMatchObject({
      body: { repos: [{ credential: 'SYNC_MUSIC_APP_SSH' }] },
    });
    const httpKey = firstProjectBody(
      form({ source: 'existing', url: 'https://git.example.com/me/app.git', credential: { value: key } }),
    );
    expect(JSON.stringify(httpKey)).not.toContain('credential');
    expect(firstProjectBody(form({ source: 'existing' }))).toEqual({ problem: 'Paste the repository URL.' });
    expect(firstProjectBody(form({ source: 'existing', url: 'not a url' }))).toHaveProperty('problem');
    expect(repoNameFromUrl('https://host/me/my app.git/')).toBe('my-app');
    expect(repoNameFromUrl('')).toBe('app');
  });
});

describe('first-run defaults (VM-1658)', () => {
  const d = { timezone: 'Europe/Lisbon', ui_url: 'http://192.0.2.10:3100/', scheduler: 'on' as 'on' | 'off' | null };
  it('sends the time zone, the address without a trailing slash and the scheduler; empty fields stay out', () => {
    expect(setupDefaultsBody(d)).toEqual({
      timezone: 'Europe/Lisbon',
      ui_url: 'http://192.0.2.10:3100',
      scheduler: 'on',
    });
    expect(setupDefaultsBody({ timezone: ' ', ui_url: '', scheduler: 'off' })).toEqual({ scheduler: 'off' });
    // An untouched switch keeps the master's value (VIBEM_SCHEDULER may have seeded it off).
    expect(setupDefaultsBody({ ...d, scheduler: null })).not.toHaveProperty('scheduler');
  });
  it('names a malformed time zone or address', () => {
    expect(setupDefaultsProblem(d)).toBeNull();
    expect(setupDefaultsProblem({ ...d, timezone: 'Mars/Olympus' })).toMatch(/Unknown time zone Mars\/Olympus/);
    expect(setupDefaultsProblem({ ...d, ui_url: 'ftp://x' })).toBe('The address must be an http(s) URL.');
    expect(setupDefaultsProblem({ ...d, timezone: '', ui_url: '' })).toBeNull();
  });
});

describe('AI account step counts confirmed logins only (VM-1855)', () => {
  const acc = (over: Partial<Account>) =>
    ({
      id: '01JACC00000000000000000001',
      provider: 'codex',
      name: 'codex-main',
      kind: 'subscription',
      secret: null,
      state: 'ok',
      nodes: [],
      node_states: {},
      ...over,
    }) as unknown as Account;
  it('a closed device login shows "Login not finished" with Log in; a finished one gets the check', () => {
    const client = new QueryClient();
    client.setQueryData(ACCOUNTS_KEYS.list, [
      acc({}),
      acc({ id: '01JACC00000000000000000002', name: 'claude-main', provider: 'claude', secret: 'VIBEM_ACCOUNT_X' }),
    ]);
    const html = renderToString(
      <QueryClientProvider client={client}>
        <SetupWizard resume />
      </QueryClientProvider>,
    );
    const rows = html.split('<li').filter((r) => r.includes('codex-main') || r.includes('claude-main'));
    const codex = rows.find((r) => r.includes('codex-main'))!;
    const claude = rows.find((r) => r.includes('claude-main'))!;
    expect(codex).toContain('Login not finished');
    expect(codex).toContain('>Log in<');
    expect(codex).not.toContain('lucide-check');
    expect(claude).not.toContain('Login not finished');
    expect(claude).toContain('lucide-check');
  });
  it('a skipped step is marked skipped, never done', () => {
    const skipped = new Set([1]);
    expect(stepMark(0, 3, skipped)).toBe('done');
    expect(stepMark(1, 3, skipped)).toBe('skipped');
    expect(stepMark(1, 3, new Set())).toBe('done');
    expect(stepMark(3, 3, skipped)).toBeNull();
  });
});

describe('Skip on a guided step (VM-2525)', () => {
  const none = { account: false, project: false, task: false };
  it('marks what is missing as skipped; no project skips the task too', () => {
    expect(skipStep(1, none)).toEqual({ step: 2, marks: [[1, true]] });
    expect(skipStep(2, none)).toEqual({
      step: 4,
      marks: [
        [2, true],
        [3, true],
      ],
    });
    expect(skipStep(3, { ...none, project: true })).toEqual({ step: 4, marks: [[3, true]] });
  });
  it('keeps the check mark of a step whose login, project or task exists', () => {
    const all = { account: true, project: true, task: true };
    expect([1, 2, 3].map((s) => skipStep(s, all))).toEqual([
      { step: 2, marks: [[1, false]] },
      { step: 3, marks: [[2, false]] },
      { step: 4, marks: [[3, false]] },
    ]);
  });
});

describe('the ready check screen (VM-1750)', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('a reload on the last step comes back on the ready check with the project and task, Finish later, no Continue', () => {
    const store = memoryStorage();
    saveGuided(
      {
        step: 4,
        project: { id: 'P1', slug: 'sync', name: 'Sync' },
        task: { id: 'T1', key: 'SYNC-1', title: 'Plan Sync' },
        skipped: [1],
        taskDraft: { title: 'Plan Sync', description: '' },
      },
      store,
    );
    vi.stubGlobal('sessionStorage', store);
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <SetupWizard resume />
      </QueryClientProvider>,
    );
    expect(html).toContain('5 / 5');
    expect(html).toContain('Ready check');
    expect(html).toContain('SYNC-1 Plan Sync');
    // Start is the footer's main button (VM-2805).
    expect(html.split('<footer')[1]).toContain('Start the first run');
    expect(html).toContain('>Finish later<');
    expect(html).not.toContain('Continue —');
  });
});

describe('a reload on the First task step (VM-2524)', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('keeps the suggested title, and the task still carries the owner’s description', () => {
    const store = memoryStorage();
    const taskDraft = firstTaskPrefill(
      { source: 'description', name: 'Notes app', description: 'Notes with tags.' },
      null,
    );
    saveGuided(
      { step: 3, project: { id: 'P1', slug: 'notes', name: 'Notes app' }, task: null, skipped: [1], taskDraft },
      store,
    );
    vi.stubGlobal('sessionStorage', store);
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <SetupWizard resume />
      </QueryClientProvider>,
    );
    expect(html).toContain('4 / 5');
    expect(html).toContain('value="Plan Notes app and build its first step"');
    expect(html).toMatch(/<button type="submit"(?![^>]*disabled="")[^>]*>Add task</);
    // A title typed over the suggestion keeps the description.
    const body = firstTaskBody({ ...loadGuided(store).taskDraft, title: ' My title ' });
    expect(body).toMatchObject({ title: 'My title', status: 'ready' });
    expect(body.description).toMatch(/^Notes with tags\.\n\n.*build the smallest useful first step/s);
  });
});

describe('a reload keeps the setup screen (VM-1858)', () => {
  const draft: SetupDraft = {
    code: 'ABCD-EFGH-IJKL-MNOP',
    defaults: { timezone: 'Europe/Kyiv', ui_url: 'https://vm.example.com', scheduler: 'off' },
  };
  const render = () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, setupInfo('compose'));
    return renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
  };
  afterEach(() => vi.unstubAllGlobals());

  it('saves the code and the defaults, never a password; a broken entry is no draft', () => {
    const store = memoryStorage();
    saveDraft(draft, store);
    expect(loadDraft(store)).toEqual(draft);
    expect(store.getItem(DRAFT_KEY)!).not.toMatch(/password|token/i);
    saveDraft(null, store);
    expect(loadDraft(store)).toBeNull();
    store.setItem(DRAFT_KEY, '{nope');
    expect(loadDraft(store)).toBeNull();
  });

  it('reloaded: the code is back with a note to enter the password again', () => {
    const store = memoryStorage();
    saveDraft(draft, store);
    vi.stubGlobal('sessionStorage', store);
    const html = render();
    expect(html).toContain('1 / 5');
    expect(html).toContain('value="ABCD-EFGH-IJKL-MNOP"');
    expect(html).toContain('enter the password again');
    expect(html).toContain('value="Europe/Kyiv"');
  });

  it('names no environment variable in the wizard', () => {
    const src = readFileSync(new URL('./SetupWizard.tsx', import.meta.url), 'utf8');
    expect(src.match(/`VIBEM_[A-Z_]+=|>VIBEM_[A-Z_]+/g)).toBeNull();
    expect(render()).not.toMatch(/VIBEM_[A-Z_]+/);
  });
});
