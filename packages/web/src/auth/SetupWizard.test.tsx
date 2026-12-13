// First-run setup wizard (task 379): presets, size, first step markup; the git provider choice (task VM-44).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, AuthSetupInfo } from '@vibem/shared';
import { ACCOUNTS_KEYS } from '../pages/AccountsPage.js';
import { renderToString } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  presetOf,
  setupDefaultsBody,
  setupDefaultsProblem,
  presetTools,
  SETUP_INFO_KEY,
  setupGitChoice,
  SetupWizard,
  sizeLabel,
  stepMark,
  DRAFT_KEY,
  draftStep,
  loadDraft,
  saveDraft,
  type SetupDraft,
} from './SetupWizard.js';
import { firstProjectBody, repoNameFromUrl, type FirstProjectForm } from '../pages/FirstProjectFields.js';

const tool = (name: string, category: string, recommended: boolean, size_mb: number) =>
  ({ name, category, recommended, size_mb, description: name, source: 'tool' }) as AuthSetupInfo['tools'][number];
const tools = [
  tool('claude', 'agent', true, 210),
  tool('codex', 'agent', true, 160),
  tool('playwright', 'browser', true, 950),
  tool('ripgrep', 'search', false, 6),
];

describe('setup wizard (task 379)', () => {
  it('presets select, are recognised, and size the selection', () => {
    expect(presetTools('recommended', tools, [])).toEqual(['claude', 'codex', 'playwright']);
    expect(presetTools('minimal', tools, [])).toEqual(['claude', 'codex']);
    expect(presetTools('none', tools, ['x'])).toEqual([]);
    expect(presetTools('custom', tools, ['ripgrep'])).toEqual(['ripgrep']);
    expect(presetOf(['playwright', 'codex', 'claude'], tools)).toBe('recommended');
    expect(presetOf(['codex', 'claude'], tools)).toBe('minimal');
    expect(presetOf([], tools)).toBe('none');
    expect(presetOf(['ripgrep'], tools)).toBe('custom');
    expect(sizeLabel(['claude', 'codex', 'playwright'], tools)).toBe('≈ 1.3 GB');
    expect(sizeLabel(['ripgrep'], tools)).toBe('≈ 6 MB');
  });

  it('starts at the setup code with the log command and the six steps', () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, {
      tools,
      install_kind: 'compose',
      default_tools: ['claude'],
      git: { provider: 'builtin', choices: ['builtin', 'gitea', 'none'] },
    });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Enter the setup code');
    expect(html).toContain('Docker Compose install');
    expect(html).toContain('docker logs vibem-master-1 2&gt;&amp;1 | grep &#x27;Setup code:&#x27;');
    expect(html).not.toContain('journalctl -u vibemachine-master');
    expect(html).not.toContain('break-all');
    expect(html).toContain('1 / 6');
    for (const s of [
      'Setup code',
      'Owner password',
      'Tools to preinstall',
      'Git provider',
      'AI account',
      'First project',
    ])
      expect(html).toContain(s);
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('Continue — owner password');
  });

  it('shows only the native journal command for a native install', () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, {
      tools,
      install_kind: 'native',
      default_tools: ['claude'],
      git: { provider: 'builtin', choices: ['builtin', 'gitea', 'none'] },
    });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Native install (systemd)');
    expect(html).toContain('journalctl -u vibemachine-master | grep &#x27;Setup code:&#x27;');
    expect(html).not.toContain('docker logs vibem-master-1');
  });

  it('turns the git pick into the setup body: builtin/none as is, Gitea with URL and pasted token, keep = absent', () => {
    const empty = { url: '', owner: '', token: null };
    expect(setupGitChoice('builtin', empty)).toEqual({ kind: 'builtin' });
    expect(setupGitChoice('none', empty)).toEqual({ kind: 'none' });
    expect(setupGitChoice('keep', empty)).toBeUndefined();
    expect(setupGitChoice('gitea', empty)).toEqual({ problem: 'Enter the URL.' });
    expect(setupGitChoice('gitea', { ...empty, url: 'gitea.lan' })).toMatchObject({ problem: /http/ });
    expect(setupGitChoice('gitea', { ...empty, url: 'http://gitea.lan:3000' })).toEqual({
      problem: 'Paste the admin token.',
    });
    expect(
      setupGitChoice('gitea', { url: ' http://gitea.lan:3000 ', owner: ' acme ', token: { value: ' tok ' } }),
    ).toEqual({ kind: 'gitea', url: 'http://gitea.lan:3000', owner: 'acme', token: 'tok' });
    expect(setupGitChoice('gitea', { url: 'http://g', owner: '', token: { secret: 'X' } })).toEqual({
      problem: 'Paste the admin token.',
    });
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
    ...patch,
  });
  it('resumes at the AI account step, skippable, without the setup info', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <SetupWizard resume />
      </QueryClientProvider>,
    );
    expect(html).toContain('5 / 6');
    expect(html).toContain('Add an AI account');
    expect(html).toContain('Continue — first project');
    expect(html).toContain('>Skip<');
    expect(html).not.toContain('>Back<');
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
  it('a skipped step is marked skipped, never done; the code only entered', () => {
    const skipped = new Set([4]);
    expect(stepMark(0, 5, skipped)).toBe('entered');
    expect(stepMark(3, 5, skipped)).toBe('done');
    expect(stepMark(4, 5, skipped)).toBe('skipped');
    expect(stepMark(4, 5, new Set())).toBe('done');
    expect(stepMark(5, 5, skipped)).toBeNull();
  });
});

describe('a reload keeps the setup steps (VM-1858)', () => {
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
  const draft: SetupDraft = {
    step: 2,
    code: 'ABCD-EFGH-IJKL-MNOP',
    tools: ['claude', 'ripgrep'],
    pick: 'gitea',
    gitea: { url: 'https://gitea.example.com', owner: 'me' },
    defaults: { timezone: 'Europe/Kyiv', ui_url: 'https://vm.example.com', scheduler: 'off' },
  };
  const render = () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, {
      tools,
      install_kind: 'compose',
      default_tools: ['claude'],
      git: { provider: 'builtin', choices: ['builtin', 'gitea', 'none'] },
    });
    return renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
  };
  afterEach(() => vi.unstubAllGlobals());

  it('saves code and choices, never a password or token; a broken entry is no draft', () => {
    const store = memoryStorage();
    saveDraft(draft, store);
    expect(loadDraft(store)).toEqual(draft);
    const raw = store.getItem(DRAFT_KEY)!;
    expect(raw).not.toMatch(/password|token/i);
    saveDraft(null, store);
    expect(loadDraft(store)).toBeNull();
    store.setItem(DRAFT_KEY, '{nope');
    expect(loadDraft(store)).toBeNull();
    // Past the password step it comes back on it: the password is not kept.
    expect(draftStep(draft)).toBe(1);
    expect(draftStep({ ...draft, step: 0 })).toBe(0);
    expect(draftStep(null)).toBe(0);
  });

  it('reloaded on step 3: back on the password step with a note, the code still there one step back', () => {
    const store = memoryStorage();
    saveDraft(draft, store);
    vi.stubGlobal('sessionStorage', store);
    const html = render();
    expect(html).toContain('2 / 6');
    expect(html).toContain('Choose the owner password');
    expect(html).toContain('enter the password again');
    saveDraft({ ...draft, step: 0 }, store);
    const first = render();
    expect(first).toContain('Enter the setup code');
    expect(first).toContain('value="ABCD-EFGH-IJKL-MNOP"');
    expect(first).not.toContain('enter the password again');
  });

  it('names no environment variable in the wizard', () => {
    const src = readFileSync(new URL('./SetupWizard.tsx', import.meta.url), 'utf8');
    expect(src.match(/`VIBEM_[A-Z_]+=|>VIBEM_[A-Z_]+/g)).toBeNull();
    expect(render()).not.toMatch(/VIBEM_[A-Z_]+/);
  });
});
