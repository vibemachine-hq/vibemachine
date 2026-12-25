// Claude "Log in here (recommended)" (task 545): method order/default, the prompt step, the finish bodies, errors.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, SetupTokenPrompt } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError, conflictVersion } from '../lib/api.js';
import {
  AddAccountDialog,
  CredentialDialog,
  credentialTitles,
  accountError,
  DEFAULT_METHOD,
  METHODS,
  loginTarget,
  reloginModes,
  suggestName,
  type Method,
} from './AccountAdd.js';
import { MemoryRouter } from 'react-router';
import { NODES_KEYS } from './NodesPage.js';
import {
  cleanNodeError,
  finishBody,
  LoginProblemView,
  loginProblem,
  SetupTokenLogin,
  SetupTokenPromptView,
} from './AccountAddLogin.js';

const wrap = (node: ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

const account = (over: Partial<Account> = {}) =>
  ({
    id: '01JACC00000000000000000001',
    provider: 'claude',
    name: 'claude-main',
    kind: 'subscription',
    secret: 'VIBEM_ACCOUNT_CLAUDE_MAIN',
    state: 'invalid',
    version: 3,
    nodes: [],
    node_states: {},
    ...over,
  }) as unknown as Account;

const prompt: SetupTokenPrompt = {
  login_id: '01JLOGIN000000000000000001',
  node_id: '01JNODE0000000000000000001',
  node_name: 'pi5-master',
  url: 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=' + 'x'.repeat(300),
  expires_at: '2026-11-29T10:09:30.000Z',
};
const now = Date.parse('2026-11-29T10:00:00.000Z');

describe('Add account wizard: Claude methods (task 545)', () => {
  it('lists "Log in here (recommended)" first and as the default, then paste a setup token, then the API key', () => {
    const claude = (Object.keys(METHODS) as Method[]).filter((k) => METHODS[k].provider === 'claude');
    expect(claude).toEqual(['claude-login', 'claude-token', 'anthropic-key']);
    expect(DEFAULT_METHOD).toBe('claude-login');
    expect(METHODS['claude-login'].title).toContain('Log in here');
    expect(METHODS['claude-token'].title).toContain('Paste a setup token');
    expect(suggestName('claude-login', ['claude-main'])).toBe('claude-main-2');
    const html = wrap(<AddAccountDialog onClose={() => {}} />);
    const login = html.indexOf('Log in here (recommended)');
    const paste = html.indexOf('Paste a setup token');
    const key = html.indexOf('Anthropic API key');
    expect(login).toBeGreaterThan(-1);
    expect(login).toBeLessThan(paste);
    expect(paste).toBeLessThan(key);
  });

  it('the wizard finishes with `create` (name, priority, projects); an empty name keeps Finish off', () => {
    expect(loginTarget(' claude-main ', '', [])).toEqual({ create: { name: 'claude-main' } });
    expect(loginTarget('claude-2', '5', ['01JPRJ'])).toEqual({
      create: { name: 'claude-2', priority: 5, allowed_projects: ['01JPRJ'] },
    });
    expect(loginTarget('  ', '', [])).toBeNull();
    expect(finishBody(' abc#def ', loginTarget('claude-main', '', [])!)).toEqual({
      code: 'abc#def',
      create: { name: 'claude-main' },
    });
  });
});

describe('re-login dialog: "Log in here" (task 545)', () => {
  it('Claude subscriptions get "Log in here" first and by default; API keys only paste', () => {
    expect(reloginModes(account())).toEqual(['login', 'paste']);
    expect(reloginModes(account({ kind: 'api_key' }))).toEqual(['paste']);
    expect(reloginModes(account({ provider: 'codex', kind: 'api_key' }))).toEqual(['paste']);
    const html = wrap(<CredentialDialog account={account()} onClose={() => {}} />);
    expect(html).toContain('Log in here (recommended)');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Log in here \(recommended\)/);
    expect(html).toContain('A node runs <code class="font-mono text-tx">claude setup-token</code>');
    expect(html).not.toContain('>Save<');
    const key = wrap(<CredentialDialog account={account({ kind: 'api_key' })} onClose={() => {}} />);
    expect(key).not.toContain('Log in here');
    expect(key).toContain('New API key');
  });

  it('without a ready node it opens on the paste, says why in one line and recommends no login (VM-2818)', () => {
    const at = (nodes: { id: string; name: string; status: string }[], dialog: ReactNode) => {
      const c = new QueryClient();
      c.setQueryData(NODES_KEYS.list, nodes);
      return renderToString(
        <MemoryRouter>
          <QueryClientProvider client={c}>{dialog}</QueryClientProvider>
        </MemoryRouter>,
      ).replace(/<!-- -->/g, '');
    };
    const relogin = <CredentialDialog account={account()} onClose={() => {}} />;
    const down = [{ id: 'n1', name: 'pi5-master', status: 'unreachable' }];
    const html = at(down, relogin);
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Paste a setup token</);
    expect(html.split('Paste a setup token')).toHaveLength(2);
    expect(html).not.toContain('(recommended)');
    expect(html).toMatch(/No node is ready to run the login\. <a[^>]*href="\/nodes\/n1"[^>]*>Open node</);
    expect(at([], relogin)).toMatch(/href="\/nodes"[^>]*>Add node</);
    expect(at(down, <AddAccountDialog onClose={() => {}} />)).not.toContain('(recommended)');
    const ready = at([{ id: 'n1', name: 'pi5-master', status: 'ready' }], relogin);
    expect(ready).toMatch(/role="radio" aria-checked="true"[^>]*>Log in here \(recommended\)</);
    expect(ready).not.toContain('No node is ready');
    // An API key account has no login to explain.
    expect(at(down, <CredentialDialog account={account({ kind: 'api_key' })} onClose={() => {}} />)).not.toContain(
      'No node is ready',
    );
  });

  it('the titles say what is done to the account, never that one was added (VM-2573)', () => {
    expect(credentialTitles(account({ name: 'claude-max', state: 'ok' }))).toEqual({
      start: 'Replace the token of claude-max',
      done: 'Token of claude-max replaced',
    });
    expect(credentialTitles(account({ name: 'claude-max', state: 'invalid' })).start).toBe('Re-login claude-max');
    expect(credentialTitles(account({ name: 'work', state: 'ok', kind: 'api_key' }))).toEqual({
      start: 'Replace the API key of work',
      done: 'API key of work replaced',
    });
  });

  it('the re-login finishes with `account`, never `create`', () => {
    expect(finishBody('code-1', { account: '01JACC00000000000000000001' })).toEqual({
      code: 'code-1',
      account: '01JACC00000000000000000001',
    });
    const html = wrap(<SetupTokenLogin target={{ account: 'claude-main' }} onDone={() => {}} />);
    expect(html).toContain('>Start<');
  });
});

describe('the sign-in prompt (task 545)', () => {
  it('shows the "Open sign-in page" link and Copy URL, never the URL as text; node, expiry, code input, Finish', () => {
    const html = renderToString(
      <SetupTokenPromptView
        prompt={prompt}
        now={now}
        code=""
        onCode={() => {}}
        canFinish={false}
        finishing={false}
        onFinish={() => {}}
      />,
    );
    expect(html).toMatch(
      /<a href="https:\/\/claude\.ai\/oauth\/authorize[^"]*" target="_blank" rel="noopener noreferrer"/,
    );
    expect(html).toContain('Open sign-in page');
    expect(html).toContain('Copy URL');
    // The URL appears only in the href (escaped `&amp;`), not as visible text.
    expect(html.split('claude.ai/oauth/authorize').length - 1).toBe(1);
    expect(html).toContain('Running on pi5-master');
    expect(html).toContain('expires in 9:30');
    expect(html).toContain('Paste the code');
    expect(html).toMatch(/<input[^>]*placeholder="Code from the sign-in page"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Finish<\/button>/);
    const ready = renderToString(
      <SetupTokenPromptView
        prompt={prompt}
        now={now}
        code="abc"
        onCode={() => {}}
        canFinish
        finishing={false}
        onFinish={() => {}}
      />,
    );
    expect(ready).not.toMatch(/disabled=""[^>]*>Finish</);
  });

  it('errors: no node → paste fallback; refused code / expired → start again; name taken → fix and finish again', () => {
    const err = (status: number, reason?: string) =>
      new ApiError(status, 'x', 'name already taken', reason ? { reason } : undefined);
    expect(loginProblem(err(409, 'node_unavailable'), 'start')).toMatchObject({ fallback: true, restart: true });
    expect(loginProblem(err(409, 'node_unavailable'), 'start').message).toContain('Paste a setup token');
    expect(loginProblem(err(502), 'start')).toMatchObject({ restart: true });
    expect(loginProblem(err(400, 'bad_code'), 'finish')).toMatchObject({ restart: true });
    expect(loginProblem(err(400, 'bad_code'), 'finish').message).toContain('refused the code');
    expect(loginProblem(err(404), 'finish').message).toContain('expired');
    expect(loginProblem(err(409), 'finish')).toEqual({ message: 'Name already taken.', restart: false });
  });
});

describe('Log in here: node failures in plain words (VM-1853)', () => {
  const node = { node_id: '01JNODE0000000000000000001', node_name: 'steamdeck' };
  const fail = (message: string, status = 502, reason = 'failed') =>
    new ApiError(status, 'unavailable', message, { reason, ...node });
  const view = (err: unknown) =>
    renderToString(
      <MemoryRouter>
        <LoginProblemView problem={loginProblem(err, 'start')} onRestart={() => {}} onFallback={() => {}} />
      </MemoryRouter>,
    );
  /** The text outside the Details disclosure. */
  const outside = (html: string) => html.replace(/<details[\s\S]*<\/details>/, '');

  it('no run image: says so, links the node for Update node; the Docker API text only under Details', () => {
    const p = loginProblem(fail('POST /containers/create: No such image: vibemachine-run:latest'), 'start');
    expect(p.message).toBe(
      'steamdeck has no run image yet, so it cannot run the login. Open the node and use Update node: it pulls the run image (about a minute on a fast line). Then start again.',
    );
    expect(p.node).toEqual({ id: node.node_id, name: 'steamdeck' });
    const html = view(fail('POST /containers/create: No such image: vibemachine-run:latest'));
    expect(outside(html)).not.toContain('/containers/create');
    expect(outside(html)).toContain(`href="/nodes/${node.node_id}"`);
    expect(outside(html)).toContain('Open steamdeck');
    expect(outside(html)).toContain('Start again');
    expect(html).toMatch(
      /<details[^>]*><summary[^>]*>Details<\/summary><pre[^>]*>POST \/containers\/create: No such image/,
    );
  });

  it('CLI missing: names the first-use install; the pids line is in neither the message nor the details', () => {
    const raw =
      'claude setup-token ended without a sign-in URL: sh: 1: exec: claude: not found | vibem: pids: peak=2 limit=256 refused=0';
    const p = loginProblem(fail(raw), 'start');
    expect(p.message).toBe(
      'Claude Code is not installed on steamdeck yet. Start again: the node installs it on first use (about a minute). An older node may need Update node first.',
    );
    expect(p.details).toBe('claude setup-token ended without a sign-in URL: sh: 1: exec: claude: not found');
    const html = view(fail(raw));
    expect(html).not.toContain('pids');
    expect(outside(html)).not.toContain('exec: claude');
    expect(outside(html)).toContain('Paste a setup token');
  });

  it('a failed install and an offline node map to their own sentences', () => {
    expect(loginProblem(fail('installing the Claude CLI failed: npm ERR! network'), 'start').message).toContain(
      'Installing Claude Code on steamdeck failed',
    );
    const lost = loginProblem(fail('the node disconnected before answering', 503, 'node_disconnected'), 'start');
    expect(lost.message).toBe(
      'steamdeck went offline or did not answer during the login. Check it on the Nodes page and start again.',
    );
    expect(loginProblem(fail('the node did not answer in time', 504, 'node_timeout'), 'start').message).toContain(
      'went offline',
    );
  });

  it('an unknown node failure is a plain sentence with the raw text under Details; no error, no Details', () => {
    const p = loginProblem(fail('weird: EIO'), 'start');
    expect(p.message).toBe('steamdeck could not start the login. Start again, or paste a setup token instead.');
    expect(p.details).toBe('weird: EIO');
    expect(view(new ApiError(409, 'conflict', 'something plain'))).not.toContain('<details');
    expect(cleanNodeError('a | vibem: oom-kill: x | b')).toBe('a | b');
  });
});

describe('an account that changed meanwhile (VM-2571)', () => {
  it('the conflict gives the version for the next Save and says to try again', () => {
    const stale = new ApiError(409, 'version_conflict', 'stale version: expected 15, current is 19', {
      current: { version: 19 },
    });
    expect(conflictVersion(stale)).toBe(19);
    expect(accountError(stale)).toBe('The account changed meanwhile — reloaded, try again.');
    const taken = new ApiError(409, 'exists', 'name taken', { current: { version: 19 } });
    expect(conflictVersion(taken)).toBeNull();
    expect(accountError(taken)).toBe('Name taken.');
  });
});
