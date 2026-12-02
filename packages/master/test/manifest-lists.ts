// A fake multi-arch manifest writer (VM-456) over a set of image refs `<host>/<name>:<tag>`, shared by the node image
// build tests: the manifest is pushed when every architecture's `<version>-<arch>` is in the set.
import type { ManifestListInput, RegistryManifestLists } from '../src/registry/manifest-list.js';

export function fakeManifestLists(registry: Set<string>): RegistryManifestLists & { calls: ManifestListInput[] } {
  const calls: ManifestListInput[] = [];
  return {
    calls,
    push: (input) => {
      calls.push(input);
      const repo = `${new URL(input.origin).host}/${input.name}`;
      const missing = input.arches.filter((a) => !registry.has(`${repo}:${input.version}-${a}`)).sort();
      if (missing.length) {
        return Promise.resolve({
          status: 'skipped',
          digest: null,
          reason: `no image for ${missing.join(', ')} in the registry yet`,
        });
      }
      registry.add(`${repo}:${input.version}`);
      return Promise.resolve({ status: 'pushed', digest: `sha256:${'d'.repeat(64)}`, reason: null });
    },
  };
}
