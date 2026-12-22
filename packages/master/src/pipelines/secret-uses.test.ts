// The vault secrets a pipeline names (VM-2190): used_by, rename and "needs secret X".
import type { Pipeline } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  missingPipelineSecrets,
  pipelineSecretNames,
  pipelineSecretUses,
  renamePipelineSecret,
} from './secret-uses.js';

const pipeline = (over: Partial<Pipeline> = {}): Pipeline =>
  ({
    id: 'p1',
    project_id: null,
    name: 'deploy',
    secrets: [{ env: 'TOKEN', secret: 'API_TOKEN' }],
    triggers: [{ type: 'manual' }, { type: 'webhook', secret: 'HOOK_KEY' }],
    steps: [
      {
        name: 'up',
        target: { docker: { host: 'tcp://192.0.2.10:2376', ca_secret: 'CA', cert_secret: 'CERT', key_secret: 'KEY' } },
        run: 'x',
      },
      {
        name: 'ping',
        target: {
          http: {
            url: 'https://app.example.com',
            headers: { Authorization: { secret: 'API_TOKEN' }, 'X-Plain': 'v', 'X-Ext': { secret: 'vault:kv/app#t' } },
          },
        },
      },
    ],
    rollback_steps: [{ name: 'back', target: { ssh: { host: '192.0.2.10', user: 'd', password_secret: 'SSH_PW' } } }],
    ...over,
  }) as Pipeline;

describe('pipeline secrets (VM-2190)', () => {
  it('names every vault secret once, without external refs', () => {
    expect(pipelineSecretNames(pipeline())).toEqual(['API_TOKEN', 'CA', 'CERT', 'HOOK_KEY', 'KEY', 'SSH_PW']);
    const have = new Set(['API_TOKEN', 'CA', 'CERT', 'KEY']);
    expect(missingPipelineSecrets(pipeline(), { get: (n) => (have.has(n) ? {} : undefined) })).toEqual([
      'HOOK_KEY',
      'SSH_PW',
    ]);
    expect(missingPipelineSecrets(pipeline(), undefined)).toEqual([]);
  });

  it('used_by labels name the project or global', () => {
    const uses = [...pipelineSecretUses([pipeline(), pipeline({ id: 'p2', project_id: 'pr1' })], () => 'shop')];
    expect(uses.filter((u) => u.secret === 'CA').map((u) => u.label)).toEqual([
      'pipeline deploy (global)',
      'pipeline deploy (shop)',
    ]);
    expect(uses.every((u) => u.kind === 'pipeline')).toBe(true);
  });

  it('a rename rewrites secrets, targets, headers and webhook triggers; other pipelines are left alone', () => {
    const p = pipeline();
    const api = renamePipelineSecret(p, 'API_TOKEN', 'APP_TOKEN')!;
    expect(api.secrets).toEqual([{ env: 'TOKEN', secret: 'APP_TOKEN' }]);
    expect(api.steps[1]?.target.http?.headers).toEqual({
      Authorization: { secret: 'APP_TOKEN' },
      'X-Plain': 'v',
      'X-Ext': { secret: 'vault:kv/app#t' },
    });
    expect(renamePipelineSecret(p, 'KEY', 'TLS_KEY')!.steps[0]?.target.docker).toMatchObject({
      ca_secret: 'CA',
      key_secret: 'TLS_KEY',
    });
    expect(renamePipelineSecret(p, 'SSH_PW', 'PW')!.rollback_steps[0]?.target.ssh?.password_secret).toBe('PW');
    expect(renamePipelineSecret(p, 'HOOK_KEY', 'HOOK')!.triggers).toEqual([
      { type: 'manual' },
      { type: 'webhook', secret: 'HOOK' },
    ]);
    expect(renamePipelineSecret(p, 'UNUSED', 'X')).toBeNull();
    // The original is untouched.
    expect(pipelineSecretNames(p)).toContain('API_TOKEN');
  });
});
