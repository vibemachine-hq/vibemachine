// VM-2222: the node's disk accounting and cleanup do not know VibeMachine's own images under the names of a release
// install (`ghcr.io/vibemachine-hq/vibemachine-run:<version>`): isVibemImage() accepts tags that START with `vibem-` or
// `vibemachine`, or images with a vibem.* label, which the published images do not have. An image that lost its tag has
// no name at all. So they count as 0 MB, and the images of every earlier release stay for good.
// Expected (SPEC, Disk): the node-level budget "covers images, caches and workspaces", and over 90 % the node frees
// "dangling `vibem-` images → old run images" first.
import { expect, it } from 'vitest';
import { engineDiskDocker, measureDisk, runDiskGc, type DiskFs } from '../../../../packages/node/src/disk.js';

const MB = 1024 * 1024;
const layout = { workspaces: '/data/workspaces', cache: '/data/cache' };
const fs: DiskFs = { du: () => Promise.resolve(0), list: () => Promise.resolve([]), remove: () => Promise.resolve() };
/** The labels of images/vibemachine-run/Dockerfile. */
const Labels = { 'org.opencontainers.image.title': 'vibemachine-run', 'org.opencontainers.image.version': 'x' };

/** Docker's own answers for `images` (3 GB each, oldest first); records what is removed. */
function docker(...images: { id: string; RepoTags: string[] }[]) {
  const removed: string[] = [];
  const json = (method: string, path: string) => {
    if (method === 'DELETE') return Promise.resolve(void removed.push(decodeURIComponent(path.split(/[/?]/)[2]!)));
    if (path.startsWith('/containers')) return Promise.resolve([]);
    const left = images.filter((i) => !removed.includes(i.id));
    return Promise.resolve(left.map((i, n) => ({ Id: i.id, RepoTags: i.RepoTags, Size: 3000 * MB, Created: n, Labels })));
  };
  return { disk: engineDiskDocker({ json } as never), removed };
}

const published = (version: string) => ({
  id: `sha256:${version}`,
  RepoTags: [`ghcr.io/vibemachine-hq/vibemachine-run:${version}`],
});

it.each([
  ['control: a run image built on the machine', 'vibemachine-run:dev'],
  ['a published run image', 'ghcr.io/vibemachine-hq/vibemachine-run:1.4.0'],
])('the disk use of the node counts %s', async (_name, tag) => {
  const { disk } = docker({ id: 'sha256:a', RepoTags: [tag] });
  expect((await measureDisk(layout, fs, disk)).images_mb).toBe(3000);
});

it('the cleanup removes the published run images of earlier releases', async () => {
  const { disk, removed } = docker(published('1.2.0'), published('1.3.0'), published('1.4.0'));
  await runDiskGc(layout, fs, disk, { target_mb: 4000, projects: [], active_runs: [] });
  expect(removed).toEqual(['sha256:1.2.0', 'sha256:1.3.0']);
});

it('the cleanup removes a run image that lost its tag to a newer one (nightly, latest, a new build)', async () => {
  const { disk, removed } = docker({ id: 'sha256:old', RepoTags: [] }, published('nightly'));
  await runDiskGc(layout, fs, disk, { target_mb: 4000, projects: [], active_runs: [] });
  expect(removed).toEqual(['sha256:old']);
});
