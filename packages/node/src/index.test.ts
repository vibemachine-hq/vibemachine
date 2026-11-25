import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@vibem/shared';
import { nodeChannelUrl, nodeHello } from './index.js';

describe('node smoke', () => {
  it('builds the hello info', () => {
    const hello = nodeHello();
    expect(hello.proto).toBe(PROTOCOL_VERSION);
    expect(hello.capabilities?.providers).toEqual(['claude', 'codex']);
    expect(hello.arch).toBeTruthy();
  });

  it('derives the node channel URL', () => {
    expect(nodeChannelUrl('http://10.0.0.2:3100/')).toBe('ws://10.0.0.2:3100/api/v1/nodes/ws');
    expect(nodeChannelUrl('https://vibem.example')).toBe('wss://vibem.example/api/v1/nodes/ws');
  });
});
