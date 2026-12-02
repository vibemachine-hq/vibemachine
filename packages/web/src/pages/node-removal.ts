/**
 * Nodes being removed in this tab (task VM-281): their queries (detail, logs) stop fetching from the moment the owner
 * confirms, so neither the list refresh nor the `node.removed` live event asks the master for a node that is gone (a
 * 404 in the console). Keyed by id and name (the detail route takes either); cleared when the dialog goes away, so a
 * new node under the same name is fetched again.
 */
const removing = new Set<string>();

export function markNodeRemoving(node: { id: string; name: string }): void {
  removing.add(node.id);
  removing.add(node.name);
}

export function clearNodeRemoving(node: { id: string; name: string }): void {
  removing.delete(node.id);
  removing.delete(node.name);
}

/** `enabled` of a query about node `ref` (id or name): false while it is being removed. */
export const nodeQueryEnabled = (ref: string) => (): boolean => !removing.has(ref);
