// Add node (task 422): the dialog's two methods, the bootstrap line and the manual Docker command.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PREFERENCES_KEY } from '../../ui/pins.js';
import { renderBothModes } from '../../ui/renderModes.js';
import {
  AddNodeDialog,
  defaultMethod,
  ExpiredLine,
  lineExpired,
  validUntil,
  bootstrapLine,
  certWarning,
  isLoopbackOrigin,
  joinWarning,
  JoinProgress,
  lineOrigin,
  manualCommand,
  QEMU_CHECK,
  QEMU_INSTALL,
  OWNER_STEPS,
} from './AddNodeDialog.js';

describe('Add node dialog (task 422)', () => {
  it('the bootstrap line is fetched over plain HTTP from the master address', () => {
    expect(bootstrapLine('https://vm.lan:3100', '/bootstrap/vbp_x')).toBe(
      'curl -fsSL http://vm.lan:3100/bootstrap/vbp_x | sudo sh',
    );
    expect(bootstrapLine('http://10.0.1.140:3100', '/bootstrap/t')).toBe(
      'curl -fsSL http://10.0.1.140:3100/bootstrap/t | sudo sh',
    );
  });

  it('uses the address the master picked; the browser origin for older masters (VM-201)', () => {
    expect(lineOrigin('http://10.0.1.140:3200/bootstrap/vbp_x', 'http://localhost:3200')).toBe(
      'http://10.0.1.140:3200',
    );
    expect(lineOrigin(undefined, 'http://localhost:3200')).toBe('http://localhost:3200');
    expect(lineOrigin('not a url', 'http://vm.lan:3100')).toBe('http://vm.lan:3100');
  });

  it('warns when the line uses an address the master certificate does not cover (VM-81)', () => {
    const cert = ['localhost', '127.0.0.1', '172.20.0.2'];
    expect(certWarning('http://10.0.1.185:3200', cert)).toMatch(
      /uses 10\.0\.1\.185, which is not in the master's certificate.*VIBEM_PUBLIC_HOSTS.*localhost, 127\.0\.0\.1/,
    );
    expect(certWarning('http://10.0.1.185:3200', [...cert, '10.0.1.185'])).toBeNull();
    expect(certWarning('http://Vibem.LAN:3200', ['vibem.lan'])).toBeNull();
    expect(certWarning('http://[fd00::5]:3200', ['fd00::5'])).toBeNull();
    expect(certWarning('http://10.0.1.185:3200', [])).toBeNull(); // an older master: no list, no warning
  });

  it('the manual path offers the optional QEMU binfmt step with its check (task VM-509)', () => {
    expect(QEMU_INSTALL).toContain('apt-get install -y qemu-user-binfmt');
    expect(QEMU_INSTALL).toContain('qemu-user-static');
    expect(QEMU_CHECK).toContain("grep -H '^flags' /proc/sys/fs/binfmt_misc/qemu-*");
    expect(QEMU_CHECK).toContain('docker run --rm --platform linux/amd64 alpine uname -m');
  });

  it('the manual command joins over TLS pinned to the CA when the master has one', () => {
    const tls = manualCommand('http://10.0.1.140:3100', { secret: 'vbm_join', ca_fingerprint: 'sha256:ab' });
    expect(tls).toContain('VIBEM_MASTER_URL=https://10.0.1.140:3100 \\\n  VIBEM_JOIN_TOKEN=vbm_join \\\n');
    expect(tls).toContain('VIBEM_JOIN_CA_SHA256=sha256:ab');
    expect(tls).toContain('docker compose -p vibem-node --profile node up -d --build');
    expect(tls.split('\n')[0]).toBe('sudo install -d -o 1000 -g 1000 /var/lib/vibemachine/node');
    const plain = manualCommand('http://10.0.1.140:3100', { secret: 'vbm_join', ca_fingerprint: null });
    expect(plain).toContain('VIBEM_MASTER_URL=http://10.0.1.140:3100 \\\n  VIBEM_JOIN_TOKEN=vbm_join \\\n  docker');
    expect(plain).not.toContain('CA_SHA256');
  });

  it('a master on a published release gives the one-line install.sh of that release (VM-1333)', () => {
    const cmd = manualCommand('http://10.0.1.140:3100', {
      secret: 'vbm_join',
      ca_fingerprint: 'sha256:ab',
      master_url: 'https://10.0.1.140:3100',
      release_tag: 'v0.5.0',
    });
    expect(cmd).toBe(
      'curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh -s -- --role node ' +
        '--version v0.5.0 --master https://10.0.1.140:3100 --token vbm_join --ca-sha256 sha256:ab',
    );
    // A local build (release_tag null): the checkout command as before.
    expect(manualCommand('http://10.0.1.140:3100', { secret: 'x', ca_fingerprint: null, release_tag: null })).toContain(
      'docker compose -p vibem-node --profile node up -d --build',
    );
  });

  it('the manual command never uses a loopback origin when the master offers an address (VM-408)', () => {
    const created = {
      secret: 'vbm_join',
      ca_fingerprint: 'sha256:ab',
      master_url: 'https://10.0.1.140:3113',
      master_url_warning: 'You reached the master over loopback; this line uses 10.0.1.140 from VIBEM_PUBLIC_HOSTS',
    };
    const cmd = manualCommand('http://127.0.0.1:3113', created);
    expect(cmd).toContain('VIBEM_MASTER_URL=https://10.0.1.140:3113 \\\n  VIBEM_JOIN_TOKEN=vbm_join');
    expect(cmd).not.toContain('127.0.0.1');
    expect(joinWarning('http://127.0.0.1:3113', created)).toMatch(/over loopback/);
    // Reached over the LAN: the master keeps that address and has nothing to say.
    expect(joinWarning('http://10.0.1.140:3113', { ...created, master_url_warning: null })).toBeNull();
    // An older master picks nothing: the browser's origin, with a loopback warning when it is one.
    const old = { secret: 'vbm_join', ca_fingerprint: null };
    expect(manualCommand('http://localhost:3100', old)).toContain('VIBEM_MASTER_URL=http://localhost:3100 ');
    expect(joinWarning('http://localhost:3100', old)).toMatch(/over loopback.*LAN address/);
    expect(joinWarning('http://vm.lan:3100', old)).toBeNull();
  });

  it('recognises loopback origins', () => {
    for (const o of ['http://localhost:3100', 'http://127.0.0.1:3113', 'https://[::1]:3100', 'http://a.localhost'])
      expect(isLoopbackOrigin(o)).toBe(true);
    for (const o of ['http://10.0.1.140:3100', 'http://vm.lan', 'http://128.0.0.1', 'nonsense'])
      expect(isLoopbackOrigin(o)).toBe(false);
  });

  it('is called Add machine in simple mode, as the buttons that open it (VM-3046)', () => {
    const { simple, expert } = renderBothModes(<AddNodeDialog onClose={() => undefined} />, { location: '/nodes' });
    expect(simple).toContain('Add machine');
    expect(simple).not.toContain('Add node');
    expect(expert).toContain('Add node');
  });

  it('opens on the autonomous method with the owner steps and the bootstrap form', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/nodes">
          <AddNodeDialog onClose={() => undefined} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Add node');
    expect(html).toContain('Autonomous (recommended)');
    expect(html).toContain('Manual');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Autonomous/);
    for (const step of OWNER_STEPS) expect(html).toContain(step.replace(/'/g, '&#x27;').slice(0, 30));
    expect(html).toContain('Create bootstrap line');
    expect(html).not.toContain('Create join token');
  });

  it('opens on Manual with the reason when no account has a confirmed login; on Autonomous with one (VM-1863)', () => {
    expect(defaultMethod(false)).toBe('manual');
    expect(defaultMethod(true)).toBe('autonomous');
    expect(defaultMethod(null)).toBe('autonomous');
    const render = (accounts: unknown[]) => {
      const client = new QueryClient();
      client.setQueryData(['accounts', 'list'], accounts);
      return renderToString(
        <QueryClientProvider client={client}>
          <StaticRouter location="/nodes">
            <AddNodeDialog onClose={() => undefined} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    // A Codex account whose device login was never confirmed is not usable.
    const none = render([{ id: 'A1', name: 'codex-main', secret: null, state: 'ok', nodes: [], node_states: {} }]);
    expect(none).toMatch(/role="radio" aria-checked="true"[^>]*>Manual/);
    expect(none).toContain('Autonomous needs a signed-in AI account');
    expect(none).toContain('>Add account<');
    expect(none).not.toContain('Autonomous (recommended)');
    expect(none).not.toContain('Create bootstrap line');
    const signed = render([
      { id: 'A2', name: 'claude-main', secret: 'VIBEM_ACCOUNT_A', state: 'ok', nodes: [], node_states: {} },
    ]);
    expect(signed).toMatch(/role="radio" aria-checked="true"[^>]*>Autonomous/);
    expect(signed).toContain('Autonomous (recommended)');
    expect(signed).not.toContain('Autonomous needs a signed-in AI account');
  });

  it('"Valid for": all three for a join token, one hour for the bootstrap line with the reason (VM-2830)', () => {
    const render = (accounts: unknown[], ui_mode = 'expert') => {
      const client = new QueryClient();
      client.setQueryData(['accounts', 'list'], accounts);
      client.setQueryData(PREFERENCES_KEY, { ui_mode });
      return renderToString(
        <QueryClientProvider client={client}>
          <StaticRouter location="/nodes">
            <AddNodeDialog onClose={() => undefined} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const option = (html: string, label: string) => new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? '';
    const signed = [{ id: 'A2', name: 'c', secret: 'S', state: 'ok', nodes: [], node_states: {} }];
    const manual = render([]);
    expect(option(manual, '1 hour')).toContain('aria-checked="true"');
    expect(option(manual, '7 days')).not.toContain('disabled=""');
    const line = render(signed);
    expect(option(line, '1 hour')).toContain('aria-checked="true"');
    expect(option(line, '1 day')).toContain('disabled=""');
    expect(line).toContain('valid for 1 hour at most');
    expect(render([], 'simple')).not.toContain('Valid for');
  });

  it('says until when a line is valid; an expired one offers a new one (VM-2830)', () => {
    const now = Date.parse('2026-12-24T10:00:00Z');
    expect(validUntil('2026-12-24T11:00:00Z', now)).toMatch(/^Valid until 24 Dec 2026, .* \(in 1 h\)$/);
    expect(validUntil(null, now)).toBe('Valid until it is used');
    expect(lineExpired('2026-12-24T10:00:01Z', now)).toBe(false);
    expect(lineExpired('2026-12-24T10:00:00Z', now)).toBe(true);
    expect(lineExpired(null, now)).toBe(false);
    const html = renderToString(
      <ExpiredLine what="join command" expiresAt="2026-12-24T10:00:00Z" pending={false} onRenew={() => undefined} />,
    ).replaceAll('<!-- -->', '');
    expect(html).toContain('This join command expired on 24 Dec 2026');
    expect(html).toContain('Create a new one');
    // A revoked token (VM-2569).
    const revoked = renderToString(
      <ExpiredLine what="join command" expiresAt={null} pending={false} onRenew={() => undefined} />,
    ).replaceAll('<!-- -->', '');
    expect(revoked).toContain('The token of this join command was revoked. It no longer works.');
    expect(revoked).toContain('Create a new one');
  });

  it('the manual join says joined once the token is used, else "not joined yet" with hints after 5 min (VM-2196)', () => {
    const token = (minAgo: number) => ({
      id: '01M8JOIN000000000000000042',
      version: 1,
      name: 'nuc',
      scope: 'join',
      expires_at: '2099-01-01T00:00:00Z',
      created_at: new Date(Date.now() - minAgo * 60_000).toISOString(),
      last_used_at: null,
    });
    const render = (minAgo: number, joined = false) =>
      renderToString(
        <JoinProgress created={{ token: token(minAgo) }} joined={joined} masterUrl="http://192.0.2.10:3100" />,
      );
    expect(render(1)).toContain('within seconds of its first start');
    const waiting = render(6);
    expect(waiting).toContain('not joined yet');
    expect(waiting).toMatch(/curl -sS<\/span>(<!-- -->)? http:\/\/192\.0\.2\.10:3100\/api\/v1\/health/);
    expect(waiting).toContain('VIBEM_PUBLIC_HOSTS');
    expect(render(6, true)).toContain('Joined: the token is used up');
  });
});
