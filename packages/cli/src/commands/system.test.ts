// `vibem system env` (VM-2847): the text of each state, and how to change the values.
import type { ServerEnvironment, ServerSetting } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { serverEnvLines } from './system.js';

const item = (name: string, over: Partial<ServerSetting>): ServerSetting => ({
  name,
  value: null,
  default: null,
  state: 'default',
  secret: false,
  meaning: '',
  applies: 'restart',
  ...over,
});
const env = (over: Partial<ServerEnvironment>): ServerEnvironment => ({
  install: 'docker',
  file: '/opt/vibem/.env',
  command: 'docker compose up -d',
  note: null,
  items: [item('A', {})],
  ...over,
});

describe('vibem system env', () => {
  it('prints value, default, secret, unknown and unused', () => {
    const lines = serverEnvLines(
      env({
        items: [
          item('PORT', { value: '8080', state: 'set' }),
          item('LEVEL', { value: 'info' }),
          item('NONE', {}),
          item('KEY', { secret: true, state: 'set' }),
          item('CODE', { secret: true }),
          item('MEM', { state: 'unknown' }),
          item('PROXY', { state: 'unused' }),
        ],
      }),
    );
    expect(lines).toEqual([
      'PORT   8080',
      'LEVEL  info (default)',
      'NONE   not set',
      'KEY    set',
      'CODE   not set',
      'MEM    not told by this compose file',
      'PROXY  HTTPS proxy not in use',
      '',
      'change them in /opt/vibem/.env, then: docker compose up -d',
    ]);
  });

  it('prints only the note when there is no file', () => {
    expect(serverEnvLines(env({ file: null, command: null, note: 'Set them in the shell.' })).slice(1)).toEqual([
      '',
      'Set them in the shell.',
    ]);
  });
});
