import { describe, expect, it } from 'vitest';
import { builtinRegistryHost } from './host.js';

describe('builtinRegistryHost (VM-292)', () => {
  it('takes the host of VIBEM_RUN_MASTER_URL with its port, else the master port', () => {
    const env = { port: 3100, publicHosts: ['vm.example.com'] };
    expect(builtinRegistryHost(env, { VIBEM_RUN_MASTER_URL: 'http://10.0.1.5:3200/' })).toBe('10.0.1.5:3200');
    expect(builtinRegistryHost(env, { VIBEM_RUN_MASTER_URL: 'http://10.0.1.5' })).toBe('10.0.1.5:3100');
    expect(builtinRegistryHost(env, { VIBEM_RUN_MASTER_URL: 'http://[fd00::5]:3100' })).toBe('[fd00::5]:3100');
  });

  it('falls back to the first public host, else null', () => {
    expect(builtinRegistryHost({ port: 3100, publicHosts: ['*', 'VM.example.com:80'] }, {})).toBe(
      'vm.example.com:3100',
    );
    expect(builtinRegistryHost({ port: 3100, publicHosts: [] }, {})).toBeNull();
  });
});
