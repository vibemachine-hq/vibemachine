/**
 * In-memory caches keyed by run (task VM-688): a long-lived master must not keep one entry for every run it ever saw.
 * `boundedSet` stores the value as the most recent entry and drops the oldest ones beyond `max` (a Map iterates in
 * insertion order, so re-inserting a key makes it the newest).
 */
export function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= max) break;
    map.delete(oldest);
  }
}
