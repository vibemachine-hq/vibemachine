// New project tests an existing repository before creating it (VM-2185): what is tested, which answers block
// (Create anyway) and the fix shown under the URL.
import type { RepoAccessResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { remoteTestBody, type FirstProjectForm } from '../FirstProjectFields.js';
import { accessFix, accessPasses, CurrentTest, RemoteCheckView } from './RemoteCheck.js';

const form = (over: Partial<FirstProjectForm>): FirstProjectForm => ({
  source: 'existing',
  name: 'App',
  description: '',
  url: 'https://git.example.com/me/app.git',
  credential: null,
  template: 'generic',
  sample: false,
  ...over,
});

const result = (over: Partial<RepoAccessResult>): RepoAccessResult => ({
  ok: false,
  remote: 'https://git.example.com/me/app.git',
  transport: 'http',
  key: null,
  heads: 0,
  error: null,
  host_key: null,
  write: null,
  protection: null,
  ...over,
});

const html = (el: React.ReactElement) => renderToString(el).replace(/<!-- -->/g, '');

describe('remoteTestBody', () => {
  it('tests an existing http(s) or ssh repository with the credential it is created with', () => {
    expect(remoteTestBody(form({}))).toEqual({ remote: 'https://git.example.com/me/app.git' });
    expect(remoteTestBody(form({ credential: { value: 'bot:pw' } }))).toEqual({
      remote: 'https://git.example.com/me/app.git',
      credential: { value: 'bot:pw' },
    });
    // A key typed for an http(s) remote is never sent as its credential.
    expect(remoteTestBody(form({ credential: { value: '-----BEGIN OPENSSH PRIVATE KEY-----\nx' } }))).toEqual({
      remote: 'https://git.example.com/me/app.git',
    });
    expect(remoteTestBody(form({ url: 'git@git.example.com:me/app.git', credential: 'APP_SSH' }))).toEqual({
      remote: 'git@git.example.com:me/app.git',
      credential: 'APP_SSH',
    });
  });

  it('tests nothing for a new project, an empty URL or a provider ref', () => {
    expect(remoteTestBody(form({ source: 'new' }))).toBeNull();
    expect(remoteTestBody(form({ url: '  ' }))).toBeNull();
    expect(remoteTestBody(form({ url: 'gitea:me/app' }))).toBeNull();
  });
});

describe('CurrentTest (VM-2552)', () => {
  const opened = (key: string) => {
    const c = new CurrentTest();
    c.mount();
    c.hold(key);
    return c;
  };

  it('counts while the form is open with the tested URL and credential', () => {
    expect(opened('a').start('a').counts()).toBe(true);
  });

  it('closing the form drops the answer', () => {
    const c = opened('a');
    const t = c.start('a');
    c.unmount();
    expect(t.counts()).toBe(false);
  });

  it('an edit makes the answer stale until the new target is tested', () => {
    const c = opened('a');
    const first = c.start('a');
    c.hold('b');
    expect(first.counts()).toBe(false);
    const second = c.start('b');
    expect(first.newest()).toBe(false);
    expect(second.counts()).toBe(true);
  });

  it('two tests of the same target create once', () => {
    const c = opened('a');
    const first = c.start('a');
    c.hold('b');
    c.hold('a');
    const second = c.start('a');
    expect([first.counts(), second.counts()]).toEqual([false, true]);
  });
});

describe('RemoteCheckView', () => {
  it('ok and an ssh remote without a key let the project be created', () => {
    expect(accessPasses(result({ ok: true, heads: 2 }))).toBe(true);
    expect(accessPasses(result({ transport: 'ssh', error: { code: 'no_key', message: 'no SSH key given' } }))).toBe(
      true,
    );
    expect(accessPasses(result({ error: { code: 'not_found', message: 'x' } }))).toBe(false);
  });

  it('not found names the URL and the credential as the fix, and what Create anyway means', () => {
    const r = result({ error: { code: 'not_found', message: 'the remote has no such repository: remote: Not Found' } });
    const out = html(<RemoteCheckView result={r} blocked pending={false} onTrust={() => undefined} />);
    expect(out).toContain('The remote has no such repository: remote: Not Found.');
    expect(out).toContain('Fix: Check the owner and name in the URL');
    expect(out).toContain('Create anyway saves the project as it is');
  });

  it('authentication required asks for a credential (http) or the public key on the remote (ssh)', () => {
    expect(accessFix(result({ error: { code: 'auth_failed', message: 'x' } }))).toContain('Paste a credential');
    const ssh = result({
      transport: 'ssh',
      remote: 'git@github.com:me/app.git',
      key: { secret: null, public_key: 'ssh-ed25519 AAAAPUB', fingerprint: 'SHA256:abc' },
      error: { code: 'auth_failed', message: 'the remote refused the key or credential' },
    });
    const out = html(<RemoteCheckView result={ssh} blocked pending={false} onTrust={() => undefined} />);
    expect(out).toContain('the pasted key');
    expect(out).toContain('ssh-ed25519 AAAAPUB');
    expect(out).toContain('Fix: Add the public key below on the remote as a deploy key');
  });

  it('an unknown SSH host offers its fingerprints to trust', () => {
    const fp = `SHA256:${'A'.repeat(43)}`;
    const r = result({
      transport: 'ssh',
      remote: 'git@git.example.com:me/app.git',
      error: { code: 'host_key_unknown', message: 'the SSH host is not trusted yet' },
      host_key: { host: 'git.example.com', state: 'unknown', fingerprints: [fp] },
    });
    const out = html(<RemoteCheckView result={r} blocked pending={false} onTrust={() => undefined} />);
    expect(out).toContain('git.example.com is not trusted yet');
    expect(out).toContain(`Trust ${fp}`);
    expect(out).toContain('Fix: Check a fingerprint');
  });

  it('a failed test call is shown, and a trusted host without a key is no failure', () => {
    expect(
      html(<RemoteCheckView error={new Error('offline')} blocked pending={false} onTrust={() => undefined} />),
    ).toContain('Access test failed: Offline.');
    const out = html(
      <RemoteCheckView
        result={result({ transport: 'ssh', error: { code: 'no_key', message: 'no SSH key given' } })}
        blocked={false}
        pending={false}
        onTrust={() => undefined}
      />,
    );
    expect(out).toContain('The SSH host is trusted');
    expect(out).not.toContain('Create anyway');
  });

  it('a push the remote refuses blocks with a write fix (VM-2184)', () => {
    const r = result({
      heads: 1,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    expect(accessPasses(r)).toBe(false);
    expect(accessFix(r)).toContain('Paste a credential that can push');
    expect(accessFix({ ...r, transport: 'ssh' })).toContain('Give this key write access');
    const out = html(<RemoteCheckView result={r} blocked pending={false} onTrust={() => undefined} />);
    expect(out).toContain('Read ok · push refused (403): the credential cannot write.');
    expect(out).toContain('its runs fail to push until this is fixed');
  });
});
