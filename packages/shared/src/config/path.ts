// Zod-free (task 227): used by the CLI through `@vibem/shared/light`.
/** Builds a one-path override document, e.g. `('modes.dev.effort', 'high')` → `{modes: {dev: {effort: 'high'}}}`. */
export function overrideAtPath(path: string, value: unknown): Record<string, unknown> {
  const keys = path.split('.');
  let doc: unknown = value;
  for (let i = keys.length - 1; i >= 0; i--) doc = { [keys[i] as string]: doc };
  return doc as Record<string, unknown>;
}
