// Node mounts and env (task VM-135): forbidden sources, reserved targets and env names, scope matching.
import { describe, expect, it } from 'vitest';
import {
  NodeEnvInput,
  NodeMountInput,
  nextNodeMountId,
  nodeEnvNameProblem,
  nodeMountSourceProblem,
  nodeMountTargetProblem,
  nodeScopeLabel,
  nodeScopeMatches,
  normalMountPath,
} from './node-mounts.js';

describe('node mount sources', () => {
  it.each([
    '/',
    '/etc',
    '/etc/ssl',
    '/proc/1',
    '/sys',
    '/dev/sda',
    '/var/run/docker.sock',
    '/run/docker.sock',
    '/var/lib/docker/volumes',
    '/home',
    '/home/pi',
    '/root',
    '/home/pi/.claude',
    '/home/pi/.codex/auth.json',
    '/home/pi/.ssh',
    '/var/lib/vibemachine/node/accounts/a1',
    '/srv/vibem-node/accounts',
  ])('refuses %s', (p) => {
    expect(nodeMountSourceProblem(p)).not.toBeNull();
  });

  it.each(['/home/pi/datasets', '/srv/models', '/mnt/nas/photos', '/data/shared/file.txt'])('allows %s', (p) => {
    expect(nodeMountSourceProblem(p)).toBeNull();
  });

  it('refuses relative, dotted and odd paths', () => {
    expect(nodeMountSourceProblem('data')).toMatch(/absolute/);
    expect(nodeMountSourceProblem('/srv/../etc')).toMatch(/absolute/);
    expect(nodeMountSourceProblem('/srv/a:b')).toMatch(/absolute/);
    expect(normalMountPath('/srv//models/./x/')).toBe('/srv/models/x');
  });

  it('refuses the extra trees (master data dir) and their parents', () => {
    expect(nodeMountSourceProblem('/srv/vibem/data/db', ['/srv/vibem/data'])).toMatch(/never mounted/);
    expect(nodeMountSourceProblem('/srv/vibem', ['/srv/vibem/data'])).toMatch(/contains \/srv\/vibem\/data/);
    expect(nodeMountSourceProblem('/srv/other', ['/srv/vibem/data'])).toBeNull();
  });
});

describe('node mount targets', () => {
  it.each(['/', '/vibem/cache', '/etc/x', '/home/vibem', '/tmp/x', '/proc', '/nix/store', '/workspace'])(
    'refuses %s',
    (t) => {
      expect(nodeMountTargetProblem(t)).not.toBeNull();
    },
  );
  it.each(['/data', '/srv/models', '/mnt/nas', '/opt/sdk'])('allows %s', (t) => {
    expect(nodeMountTargetProblem(t)).toBeNull();
  });
});

describe('NodeMountInput', () => {
  it('defaults to ro, optional, the source as target', () => {
    const m = NodeMountInput.parse({ source: '/srv/models' });
    expect(m).toEqual({ source: '/srv/models', mode: 'ro', required: false });
  });
  it('leaves path checks to nodeMountSourceProblem/nodeMountTargetProblem (messages in the API error)', () => {
    expect(NodeMountInput.safeParse({ source: '/etc', target: '/vibem/x' }).success).toBe(true);
  });
});

describe('node env', () => {
  it('refuses reserved and invalid names', () => {
    for (const n of [
      'PATH',
      'HOME',
      'VIBEM_API',
      'ANTHROPIC_API_KEY',
      'CLAUDE_CONFIG_DIR',
      'GIT_ASKPASS',
      '1X',
      'A-B',
    ]) {
      expect(nodeEnvNameProblem(n), n).not.toBeNull();
    }
    expect(nodeEnvNameProblem('HF_HOME')).toBeNull();
    expect(nodeEnvNameProblem('my_var')).toBeNull();
  });
  it('takes exactly one of value and secret', () => {
    expect(NodeEnvInput.safeParse({ value: 'x' }).success).toBe(true);
    expect(NodeEnvInput.safeParse({ secret: 'HF_TOKEN' }).success).toBe(true);
    expect(NodeEnvInput.safeParse({}).success).toBe(false);
    expect(NodeEnvInput.safeParse({ value: 'x', secret: 'HF_TOKEN' }).success).toBe(false);
    // An external ref into a secrets integration (VM-1221); anything else is refused.
    expect(NodeEnvInput.safeParse({ secret: 'vault-main:kv/ci/hf#token' }).success).toBe(true);
    expect(NodeEnvInput.safeParse({ secret: 'vault-main:kv' }).success).toBe(false);
    expect(NodeEnvInput.safeParse({ secret: 'hf_token' }).success).toBe(false);
  });
});

describe('scope', () => {
  const target = { projectId: '01P', projectSlug: 'shop', mode: 'dev' as const };
  it('matches every list given', () => {
    expect(nodeScopeMatches(undefined, target)).toBe(true);
    expect(nodeScopeMatches({}, target)).toBe(true);
    expect(nodeScopeMatches({ projects: ['shop'] }, target)).toBe(true);
    expect(nodeScopeMatches({ projects: ['01P'] }, target)).toBe(true);
    expect(nodeScopeMatches({ projects: ['lib'] }, target)).toBe(false);
    expect(nodeScopeMatches({ modes: ['dev', 'test'] }, target)).toBe(true);
    expect(nodeScopeMatches({ modes: ['chat'] }, target)).toBe(false);
    expect(nodeScopeMatches({ projects: ['shop'], modes: ['merge'] }, target)).toBe(false);
  });
  it('labels', () => {
    expect(nodeScopeLabel({})).toBe('all');
    expect(nodeScopeLabel({ projects: ['shop'], modes: ['dev'] })).toBe('projects shop · modes dev');
  });
  it('numbers mounts', () => {
    expect(nextNodeMountId([])).toBe('m1');
    expect(nextNodeMountId([{ id: 'm1' }, { id: 'm4' }])).toBe('m5');
  });
});
