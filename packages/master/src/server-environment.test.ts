// The server settings from the environment (VM-2847): values in effect per kind of install; secrets never appear.
import { ServerEnvironment, type ServerSetting } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';
import { maskUrlSecrets, serverEnvironment, type EnvironmentProbe } from './server-environment.js';

const probe = (over: Partial<EnvironmentProbe> = {}): EnvironmentProbe => ({
  platform: 'linux',
  memoryLimit: () => null,
  ...over,
});
const read = (env: NodeJS.ProcessEnv, p = probe(), dataDir = '/data') => {
  const all = serverEnvironment(env, { dataDir }, p);
  expect(ServerEnvironment.parse(all)).toEqual(all);
  const item = (name: string): Partial<ServerSetting> => {
    const i = all.items.find((x) => x.name === name);
    return i ? { value: i.value, state: i.state } : {};
  };
  return { ...all, item };
};

describe('server environment', () => {
  it('Docker: the host values come from the compose file, the rest from the process', () => {
    const e = read({
      VIBEM_INSTALL_KIND: 'compose',
      VIBEM_INSTALL_DIR: '/opt/my vibe',
      VIBEM_PORT: '3100',
      VIBEM_NODE_NAME: 'master',
      VIBEM_NODE_DATA: '/srv/node',
      VIBEM_PUBLIC_HOSTS: 'vibem.lan',
      VIBEM_IMAGE: 'ghcr.io/vibemachine-hq/vibemachine:v0.5.4',
      VIBEM_COMPOSE_SETTINGS: 'VIBEM_PORT=8080\nVIBEM_MEM_LIMIT=\nVIBEM_TAG=v0.5.4\nVIBEM_IMAGE=\n',
    });
    expect(e).toMatchObject({
      install: 'docker',
      file: '/opt/my vibe/.env',
      command: "cd '/opt/my vibe' && docker compose up -d",
    });
    expect(e.item('VIBEM_PORT')).toEqual({ value: '8080', state: 'set' });
    expect(e.item('VIBEM_MEM_LIMIT')).toEqual({ value: '512m', state: 'default' });
    expect(e.item('VIBEM_NODE_NAME')).toEqual({ value: 'master', state: 'default' });
    expect(e.item('VIBEM_NODE_DATA_DIR')).toEqual({ value: '/srv/node', state: 'set' });
    expect(e.item('VIBEM_PUBLIC_HOSTS')).toEqual({ value: 'vibem.lan', state: 'set' });
    expect(e.item('VIBEM_TRUSTED_CIDRS')).toEqual({ value: null, state: 'default' });
    // Made from the tag, not set by the owner.
    expect(e.item('VIBEM_IMAGE')).toEqual({ value: 'ghcr.io/vibemachine-hq/vibemachine:v0.5.4', state: 'default' });
    expect(e.item('VIBEM_MASTER_KEY_FILE')).toEqual({ value: '/data/master.key', state: 'default' });
    expect(e.item('VIBEM_PROXY_DOMAIN')).toEqual({ value: null, state: 'unused' });
    expect(e.item('VIBEM_HOST')).toEqual({});
  });

  it('Docker: the HTTPS proxy when it is in use', () => {
    const e = read({
      VIBEM_INSTALL_KIND: 'compose',
      VIBEM_COMPOSE_SETTINGS: 'VIBEM_PORT=',
      VIBEM_COMPOSE_PROXY: 'VIBEM_PROXY_DOMAIN=a.lan, b.lan\nVIBEM_PROXY_TLS=',
    });
    expect(e.item('VIBEM_PROXY_DOMAIN')).toEqual({ value: 'a.lan, b.lan', state: 'set' });
    expect(e.item('VIBEM_PROXY_TLS')).toEqual({ value: 'internal', state: 'default' });
  });

  it('Docker with an older compose file: unknown, except the measured memory limit', () => {
    const e = read(
      { VIBEM_INSTALL_KIND: 'compose', VIBEM_PORT: '3100' },
      probe({ memoryLimit: () => 768 * 1024 ** 2 }),
    );
    expect(e.item('VIBEM_PORT')).toEqual({ value: null, state: 'unknown' });
    expect(e.item('VIBEM_PROXY_TLS')).toEqual({ value: null, state: 'unknown' });
    expect(e.item('VIBEM_MEM_LIMIT')).toEqual({ value: '768m', state: 'set' });
    expect(e.file).toBe('.env');
  });

  it('standalone and macOS: their settings file and restart command, no Docker variables', () => {
    const env = { VIBEM_INSTALL_KIND: 'native', VIBEM_PORT: '3200' };
    const linux = read(env, probe(), '/var/lib/vibemachine/master');
    expect(linux).toMatchObject({
      install: 'standalone',
      file: '/etc/vibemachine/vibemachine.env',
      command: 'sudo systemctl restart vibemachine-master',
    });
    expect(linux.item('VIBEM_PORT')).toEqual({ value: '3200', state: 'set' });
    expect(linux.item('VIBEM_HOST')).toEqual({ value: '0.0.0.0', state: 'default' });
    expect(linux.item('VIBEM_NODE_NAME').state).toBe('default');
    expect(linux.item('VIBEM_MEM_LIMIT')).toEqual({});
    const mac = probe({ platform: 'darwin' });
    expect(read(env, mac, '/Users/me/Library/VibeMachine-native/data/master')).toMatchObject({
      install: 'macos',
      file: '/Users/me/Library/VibeMachine-native/etc/vibemachine.env',
      command: 'launchctl kickstart -k gui/$(id -u)/com.vibemachine.master',
    });
    expect(read(env, mac, '/var/lib/vibemachine/master')).toMatchObject({
      file: '/etc/vibemachine/vibemachine.env',
      command: 'sudo launchctl kickstart -k system/com.vibemachine.master',
    });
  });

  it('from sources there is no file', () => {
    expect(read({})).toMatchObject({ install: 'sources', file: null, command: null });
  });

  it('no secret leaves the master', () => {
    const e = loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_MASTER_KEY: 'leak-1-master-key', // secret-scan: allow (fake)
      VIBEM_SETUP_CODE: 'leak-2-setup-code', // secret-scan: allow (fake)
      VIBEM_JOIN_TOKEN: 'leak-3-join-token', // secret-scan: allow (fake)
      VIBEM_GITEA_URL: 'https://me:leak-4@gitea.example.com/?access_token=leak-5', // secret-scan: allow (fake)
    }).serverEnvironment!;
    expect(JSON.stringify(e)).not.toContain('leak-');
    const of = (name: string) => e.items.find((i) => i.name === name);
    expect(of('VIBEM_MASTER_KEY')).toMatchObject({ secret: true, state: 'set', value: null });
    expect(of('VIBEM_GITEA_URL')?.value).toBe('https://***@gitea.example.com/?access_token=***');
  });

  it('masks every password and token in URLs', () => {
    expect(maskUrlSecrets('http://192.0.2.10:3100')).toBe('http://192.0.2.10:3100');
    const urls = 'https://u:p@ss@h/x,https://t@i/y?a=1&b=2#c'; // secret-scan: allow (fake)
    expect(maskUrlSecrets(urls)).toBe('https://***@h/x,https://***@i/y?a=***&b=***#c');
  });
});
