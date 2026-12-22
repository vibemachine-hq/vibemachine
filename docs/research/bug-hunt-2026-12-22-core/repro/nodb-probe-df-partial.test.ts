// VM-2222 (core bug hunt 2026-12-22): the inventory of a machine has no filesystems when one of its mounts is broken. The
// probe throws away the whole output of `df` when its exit code is not 0, but df ends with 1 as soon as one mount
// answers with an error, after it has printed all others: a network mount whose server lost the folder ("Stale file
// handle"), an sshfs or rclone mount whose helper died ("Transport endpoint is not connected"), a failing disk.
// Expected: the filesystems df did print (inventory.ts: "OS, CPU/RAM, filesystems ..."; "a missing tool leaves its field
// empty"), as disk.ts does for `du`.
import { expect, it } from 'vitest';
import { collectInventory, type ProbeHost } from '../../../../packages/node/src/probe/inventory.js';

const DF =
  'Filesystem Type 1-blocks Used Available Capacity Mounted on\n' +
  '/dev/nvme0n1p2 ext4 491000000000 200000000000 270000000000 43% /\n';

const host = (code: number): ProbeHost => ({
  readFile: () => Promise.resolve(null),
  exists: () => Promise.resolve(false),
  run: (cmd) => Promise.resolve(cmd === 'df' ? { code, stdout: DF } : { code: null, stdout: '' }),
  hostname: () => 'desk',
  arch: () => 'x64',
  kernel: () => '6.1.0',
  cpus: () => [{ model: 'x' }],
  networkInterfaces: () => ({}),
  now: () => 0,
});

const root = { mount: '/', fs: 'ext4', size_gb: 457.3, free_gb: 251.5 };

it('control: every mount answers', async () => {
  expect((await collectInventory(host(0))).filesystems).toEqual([root]);
});

it('one broken mount does not hide the others', async () => {
  expect((await collectInventory(host(1))).filesystems).toEqual([root]);
});
