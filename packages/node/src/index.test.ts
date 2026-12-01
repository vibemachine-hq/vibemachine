import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@vibem/shared';
import { nodeChannelUrl, nodeHello } from './index.js';

describe('node smoke', () => {
  it('builds the hello info', () => {
    const hello = nodeHello();
    expect(hello.proto).toBe(PROTOCOL_VERSION);
    expect(hello.capabilities?.providers).toEqual(['claude', 'codex']);
    expect(hello.arch).toBeTruthy();
    expect(hello.capabilities).not.toHaveProperty('deploy_targets_refused');
    // Deploy targets and the entries it refused (VM-231, VM-257).
    const withTargets = nodeHello({}, ['dev'], [{ name: 'prod', reason: 'an instance never deploys itself' }]);
    expect(withTargets.capabilities).toMatchObject({
      deploy_targets: ['dev'],
      deploy_targets_refused: [{ name: 'prod', reason: 'an instance never deploys itself' }],
    });
  });

  it('derives the node channel URL', () => {
    expect(nodeChannelUrl('http://10.0.0.2:3100/')).toBe('ws://10.0.0.2:3100/api/v1/nodes/ws');
    expect(nodeChannelUrl('https://vibem.example')).toBe('wss://vibem.example/api/v1/nodes/ws');
  });
});
