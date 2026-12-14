// Zod-free (task 227): used by the CLI through `@vibem/shared/light`.
/** Builds a one-path override document, e.g. `('modes.dev.max_run_minutes', 90)` → `{modes: {dev: {max_run_minutes: 90}}}`. */
export function overrideAtPath(path: string, value: unknown): Record<string, unknown> {
  const keys = path.split('.');
  let doc: unknown = value;
  for (let i = keys.length - 1; i >= 0; i--) doc = { [keys[i] as string]: doc };
  return doc as Record<string, unknown>;
}

/**
 * Patch value that stores an explicit `null` in a layer (task 463): RFC 7396 `null` removes the key (the lower layer
 * applies again), so keys whose `null` means "off" while the default is not null (`schedule.quiet_hours`,
 * `notifications.digest`, auto-resolve minutes, …) are turned off with `{"$null": true}`.
 */
export const EXPLICIT_NULL: { readonly $null: true } = Object.freeze({ $null: true as const });

/** True for the `{"$null": true}` marker of {@link EXPLICIT_NULL}. */
export function isExplicitNull(v: unknown): boolean {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    (v as Record<string, unknown>).$null === true &&
    Object.keys(v).length === 1
  );
}
