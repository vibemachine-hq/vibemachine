/**
 * Whose container is it (task VM-3088)? Docker copies the labels of an image to every container made from it, so a
 * container the owner starts by hand from a project's run image, or from an image a run built, shows `vibem.*` labels
 * nobody gave it. VibeMachine labels each container it creates itself; those labels differ from the image's: another
 * kind or run, or `vibem.container` where a run starts an image it built.
 */
import { VIBEM_LABELS } from '@vibem/shared/node';
import type { DockerEngine } from './engine.js';

export type Labels = Record<string, string>;

const CONTRACT = Object.values(VIBEM_LABELS);

/**
 * The container's labels, without the `vibem.*` ones when it only has them from its image. `image` undefined: the
 * image is gone or unreadable, then the kind decides (each container of VibeMachine has one of its own).
 */
export function ownLabels(container: Labels | null | undefined, image: Labels | undefined): Labels {
  const labels = container ?? {};
  const kind = labels[VIBEM_LABELS.kind];
  const own = image
    ? CONTRACT.some((k) => labels[k] !== undefined && labels[k] !== image[k])
    : kind !== undefined && kind !== 'image_build';
  return own ? labels : Object.fromEntries(Object.entries(labels).filter(([k]) => !k.startsWith('vibem.')));
}

/** The labels of an image, undefined when Docker cannot tell. */
export async function imageLabels(
  engine: Pick<DockerEngine, 'json'>,
  id: string | undefined,
): Promise<Labels | undefined> {
  if (!id) return undefined;
  try {
    const info = await engine.json<{ Config?: { Labels?: Labels | null } | null }>(
      'GET',
      `/images/${encodeURIComponent(id)}/json`,
    );
    return info.Config?.Labels ?? {};
  } catch {
    return undefined;
  }
}

/** {@link ownLabels} of an inspected container (`Image` is the id of its image). */
export async function inspectedOwnLabels(
  engine: Pick<DockerEngine, 'json'>,
  info: { Image?: string; Config?: { Labels?: Labels | null } },
): Promise<Labels> {
  const labels = info.Config?.Labels ?? {};
  if (labels[VIBEM_LABELS.managed] !== 'true') return labels;
  return ownLabels(labels, await imageLabels(engine, info.Image));
}
