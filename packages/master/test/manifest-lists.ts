// A fake multi-arch manifest writer (VM-456) over a set of image refs `<host>/<name>:<tag>`, shared by the node image
// build tests: the manifest is pushed when every architecture's `<version>-<arch>` is in the set; retags copy a tag.
import type { ManifestListInput, RegistryManifestLists, RetagInput } from '../src/registry/manifest-list.js';

export function fakeManifestLists(
  registry: Set<string>,
): Required<RegistryManifestLists> & { calls: ManifestListInput[]; retags: RetagInput[] } {
  const calls: ManifestListInput[] = [];
  const retags: RetagInput[] = [];
  return {
    calls,
    retags,
    // Moving aliases (VM-533): every `to` tag now names what `from` names.
    retag: (input) => {
      retags.push(input);
      const repo = `${new URL(input.origin).host}/${input.name}`;
      if (!registry.has(`${repo}:${input.from}`)) {
        return Promise.resolve({ status: 'skipped', reason: `${input.from} is not in the registry` });
      }
      for (const t of input.to) registry.add(`${repo}:${t}`);
      return Promise.resolve({ status: 'pushed', reason: null });
    },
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
