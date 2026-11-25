import { describe, expect, it } from 'vitest';
import { localNodeName, loopbackUrl } from './local.js';

describe('local node helpers (task 32)', () => {
  it('names the node after $VIBEM_NODE_NAME, else the short host name, else local', () => {
    expect(localNodeName({ VIBEM_NODE_NAME: 'pi5' }, 'myagent.lan')).toBe('pi5');
    expect(localNodeName({}, 'myagent.lan')).toBe('myagent');
    expect(localNodeName({ VIBEM_NODE_NAME: 'bad name' }, '3f2a9c1d0b7e')).toBe('3f2a9c1d0b7e');
    expect(localNodeName({}, '')).toBe('local');
    expect(localNodeName({}, '-weird')).toBe('local');
  });

  it('reaches a wildcard listener over loopback', () => {
    expect(loopbackUrl({ address: '0.0.0.0', port: 3100 })).toBe('http://127.0.0.1:3100');
    expect(loopbackUrl({ address: '::', port: 3100 })).toBe('http://127.0.0.1:3100');
    expect(loopbackUrl({ address: '10.0.1.140', port: 3100 })).toBe('http://10.0.1.140:3100');
    expect(loopbackUrl({ address: '::1', port: 3101 })).toBe('http://[::1]:3101');
  });
});
