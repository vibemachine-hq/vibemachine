// Settings › About › Server settings (VM-2847): empty, filled, refused and error.
import type { ServerEnvironment, ServerSetting } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderInMode } from '../../ui/renderModes.js';
import { SERVER_ENV_KEY, ServerSettingsCard, ServerSettingsView, settingText } from './ServerSettingsCard.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const setting = (over: Partial<ServerSetting>): ServerSetting => ({
  name: 'VIBEM_PORT',
  value: '8080',
  default: '3100',
  state: 'set',
  secret: false,
  meaning: 'Port of the web UI.',
  applies: 'restart',
  ...over,
});
const env = (items: ServerSetting[], over: Partial<ServerEnvironment> = {}): ServerEnvironment => ({
  install: 'docker',
  file: '/opt/vibem/.env',
  command: 'cd /opt/vibem && docker compose up -d',
  note: null,
  items,
  ...over,
});
const view = (e: ServerEnvironment, only?: 'all') =>
  renderInMode(<ServerSettingsView env={e} {...(only ? { only } : {})} />, 'expert');

describe('server settings card', () => {
  it('shows the changed values with their default, the file, the command and that a restart is needed', () => {
    const items = [setting({}), setting({ name: 'VIBEM_LOG_LEVEL', value: 'info', default: 'info', state: 'default' })];
    const html = view(env(items));
    expect(html).toContain('8080');
    expect(html).toContain('default 3100 · needs a restart');
    expect(html).toContain('/opt/vibem/.env');
    expect(html).toContain('cd /opt/vibem &amp;&amp; docker compose up -d');
    expect(html).not.toContain('VIBEM_LOG_LEVEL');
    expect(view(env(items), 'all')).toContain('VIBEM_LOG_LEVEL');
  });

  it('says when nothing was changed', () => {
    expect(view(env([setting({ state: 'default' })]))).toContain('Every setting has its default.');
  });

  it('words for secrets, unknown and unused values, and settings of a fresh install', () => {
    expect(settingText(setting({ secret: true, value: null })).text).toBe('set (never shown)');
    expect(settingText(setting({ secret: true, value: null, state: 'default' })).text).toBe('not set');
    expect(settingText(setting({ value: null, state: 'unknown' })).text).toContain('only Docker Compose reads it');
    expect(settingText(setting({ value: null, state: 'unused' })).text).toBe('the HTTPS proxy is not in use');
    expect(settingText(setting({ value: null, state: 'default' }))).toEqual({ text: 'not set', quiet: true });
    expect(view(env([setting({ applies: 'first_start' })]))).toContain('counts only on a fresh install');
  });

  it('the card: loading, filled, refused and failed', () => {
    const card = (
      scope: string,
      seed?: (c: Parameters<NonNullable<Parameters<typeof renderInMode>[2]>['seed'] & {}>[0]) => void,
    ) =>
      renderInMode(<ServerSettingsCard />, 'expert', {
        seed: (qc) => {
          qc.setQueryData(ME_KEY, { scope });
          seed?.(qc);
        },
      });
    expect(card('owner')).toContain('Loading…');
    expect(card('owner', (qc) => qc.setQueryData(SERVER_ENV_KEY, env([setting({})])))).toContain('8080');
    expect(card('run')).toContain(NOT_ALLOWED);
    const failed = card('owner', (qc) => {
      // Rendered once: a mount that tries again would show Loading.
      qc.setDefaultOptions({ queries: { retry: false, retryOnMount: false } });
      const query = qc.getQueryCache().build(qc, { queryKey: SERVER_ENV_KEY });
      query.setState({ status: 'error', error: new Error('the master is away'), fetchStatus: 'idle' });
    });
    expect(failed).toContain('server settings');
    expect(failed).toContain('aster is away');
  });
});
