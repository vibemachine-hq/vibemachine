// QEMU binfmt in node provisioning (task VM-509): a default-on recipe step with a check; re-applying an older recipe
// adds it (the owner approves the plan as for any change).
import type { ProvisionPlan, ProvisionStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { NODE_PROVISION, recipePrompt } from './provision-agent.js';
import { commandDangers, mutatesMachine } from './provision-guard.js';

const step = (id: string, title: string, scripts: string[]): ProvisionStep => ({
  id,
  title,
  why: 'why',
  changes: 'changes',
  danger: [],
  rollback: null,
  status: 'done',
  approved_at: null,
  started_at: null,
  finished_at: null,
  note: null,
  commands: scripts.length,
  scripts,
});
const plan = (steps: ProvisionStep[]): ProvisionPlan =>
  ({ summary: 'Docker node', steps, approved_by: 'owner' }) as unknown as ProvisionPlan;

describe('QEMU binfmt step of node provisioning (task VM-509)', () => {
  it('the skill offers it by default with the package per distribution and a check', () => {
    expect(NODE_PROVISION).toContain('Foreign-architecture test containers (QEMU binfmt)');
    for (const text of [
      'apt-get install -y qemu-user-binfmt',
      'apt-get install -y\n  qemu-user-static',
      'dnf install -y qemu-user-static',
      'apk add qemu-openrc',
      "grep -H '^flags' /proc/sys/fs/binfmt_misc/qemu-x86_64",
      'docker run --rm --platform linux/<foreign> alpine uname -m',
    ]) {
      expect(NODE_PROVISION, text).toContain(text);
    }
  });

  it('its install commands pass the guard as ordinary changes (no network/disk/kernel danger)', () => {
    for (const script of [
      'apt-get install -y qemu-user-binfmt',
      'dnf install -y qemu-user-static && systemctl restart systemd-binfmt',
      'apk add qemu-openrc qemu-x86_64 qemu-aarch64 && rc-update add qemu-binfmt default && rc-service qemu-binfmt start',
    ]) {
      expect(commandDangers({ script }), script).toEqual([]);
      expect(mutatesMachine({ script }), script).toBe(true);
    }
  });

  it('re-applying a recipe without the step adds it; a recipe with it does not repeat the note', () => {
    const old = recipePrompt('pi', plan([step('s1', 'Docker', ['apt-get install -y docker.io'])]), null);
    expect(old).toContain('This recipe predates the "Foreign-architecture test containers (QEMU binfmt)" step');
    const current = recipePrompt(
      'pi',
      plan([
        step('s1', 'Docker', ['apt-get install -y docker.io']),
        step('s2', 'Foreign-architecture test containers (QEMU binfmt)', ['apt-get install -y qemu-user-binfmt']),
      ]),
      null,
    );
    expect(current).not.toContain('This recipe predates');
    expect(current).toContain('apt-get install -y qemu-user-binfmt');
  });
});
