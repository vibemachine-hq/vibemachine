/**
 * Removing an image with all its names. By id and without force, Docker removes only an image with at most one tag in
 * one repository ("must be forced"); a run image pulled from the registry has the master's name as well. Forcing would
 * also take an image from under a stopped container, so the names go one by one: the last takes the image with it.
 */
import type { DockerEngine } from './engine.js';

/** The names of an image as Docker reports them. */
export interface ImageNames {
  id: string;
  tags: readonly string[];
  /** `repo@sha256:…` references (`RepoDigests`). */
  digests?: readonly string[];
}

/** The repository of a reference, without tag and digest (`host:5000/a/b:1@sha256:…` → `host:5000/a/b`). */
export function repoOf(ref: string): string {
  const named = ref.split('@')[0]!;
  const at = named.lastIndexOf(':');
  return at > named.lastIndexOf('/') ? named.slice(0, at) : named;
}

export const tagsOf = (img: ImageNames) => img.tags.filter((t) => t !== '<none>:<none>');
export const refsOf = (img: ImageNames) => [...tagsOf(img), ...(img.digests ?? [])];

/** Whether Docker refuses to remove the image by its id without force because of its names. */
export const hasSeveralNames = (img: ImageNames) => tagsOf(img).length > 1 || new Set(refsOf(img).map(repoOf)).size > 1;

/** Removes `image` without force. The caller checks that no container uses it: names removed before a refusal stay gone. */
export async function removeImageUnforced(engine: Pick<DockerEngine, 'json'>, image: ImageNames): Promise<void> {
  const rm = (ref: string) => engine.json('DELETE', `/images/${encodeURIComponent(ref)}?force=false&noprune=false`);
  if (!hasSeveralNames(image)) {
    await rm(image.id);
    return;
  }
  for (const [n, ref] of refsOf(image).entries()) {
    try {
      await rm(ref);
    } catch (err) {
      // Removing a repository's last tag removes its digest names as well.
      if (n === 0 || (err as { status?: number }).status !== 404) throw err;
    }
  }
}
