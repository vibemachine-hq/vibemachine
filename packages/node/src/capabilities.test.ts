import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NODE_CAPABILITIES, nodeCapabilities } from './capabilities.js';
import { NodeDataDir } from './data-dir.js';

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('nodeCapabilities (task 254)', () => {
  it('sets every capability, with Docker defaults and the secrets opt-in from the env', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    const caps = nodeCapabilities({ dataDir, env: { VIBEM_NODE_SECRETS_INSECURE: 'yes' } });
    expect(Object.keys(caps).sort()).toEqual([...NODE_CAPABILITIES].sort());
    for (const k of NODE_CAPABILITIES) expect(caps[k]).toBeDefined();
    expect(caps.allowInsecureSecrets).toBe(true);
    expect(nodeCapabilities({ dataDir, env: {} }).allowInsecureSecrets).toBe(false);
  });

  it('wipes the accounts of its data dir', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    await mkdir(join(dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
    const caps = nodeCapabilities({ dataDir, env: {} });
    expect(await caps.wipeAccounts()).toEqual({ removed: ['codex-pi'], busy: [] });
    expect(await readdir(dataDir.path('accounts'))).toEqual([]);
  });
});
