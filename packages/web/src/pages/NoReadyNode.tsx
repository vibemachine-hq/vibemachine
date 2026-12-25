/**
 * The no-ready-node state of actions that need a node (VM-401): Workbench Terminal, Browser and Files, Claude "Log in
 * here". They say so up front with the one next action and keep their Open/Start disabled, instead of failing only
 * after the click (DESIGN.md §6). The action depends on the node list (VM-619): with no node joined it is Add node;
 * with nodes that are down it names them (state, last heartbeat) and links to each. In simple mode the callers' lines
 * and the actions say machine (VM-3050).
 */
import type { Node } from '@vibem/shared';
import { Server } from 'lucide-react';
import { Link } from 'react-router';
import { ago } from '../ui/format.js';
import { addNodeLabel, openNodeLabel, reasonWords } from '../ui/runRefusal.js';
import { useKitMode } from '../ui/simple.js';
import { useNodeList } from './NodesPage.js';

/** Whether a node is ready: null while the node list loads (actions stay enabled then — no flash of the notice). */
export function useHasReadyNode(): boolean | null {
  const nodes = useNodeList();
  if (!nodes.data) return null;
  return nodes.data.some((n) => n.status === 'ready');
}

export interface DownNode {
  id: string;
  /** e.g. `pi5-master is unreachable (last heartbeat 3 h ago)`. */
  text: string;
}

/** The notice's next action (VM-619): add a node when none has joined, else the joined nodes that are not ready. */
export function noReadyNodeAction(
  nodes: readonly Pick<Node, 'id' | 'name' | 'status' | 'last_heartbeat'>[] | undefined,
): { kind: 'add' } | { kind: 'open'; nodes: DownNode[] } {
  const down = (nodes ?? []).filter((n) => n.status !== 'ready');
  if (!down.length) return { kind: 'add' };
  return {
    kind: 'open',
    nodes: down.map((n) => {
      const at = n.last_heartbeat?.at;
      return { id: n.id, text: `${n.name} is ${n.status}${at ? ` (last heartbeat ${ago(at)})` : ''}` };
    }),
  };
}

/** `plain`: only the lines, for inside another box (the empty Browser, VM-2769); nodes that are down speak for themselves. */
export function NoReadyNode({ children, plain = false }: { children: string; plain?: boolean }) {
  const mode = useKitMode();
  const nodes = useNodeList();
  const action = noReadyNodeAction(nodes.data);
  if (plain) {
    return (
      <div data-testid="no-ready-node">
        {action.kind === 'add' ? (
          <p>
            {reasonWords(children, mode)}{' '}
            <Link to="/nodes" className="text-blue hover:underline">
              {addNodeLabel(mode)}
            </Link>
          </p>
        ) : (
          <DownNodes nodes={action.nodes} />
        )}
      </div>
    );
  }
  return (
    <div
      data-testid="no-ready-node"
      className="flex items-start gap-2 rounded-md border border-bd bg-s2 px-3 py-2 text-[13px] text-tx2"
    >
      <Server size={14} className="mt-0.5 shrink-0 text-tx3" aria-hidden="true" />
      <div className="min-w-0">
        <p>
          {reasonWords(children, mode)}
          {action.kind === 'add' ? (
            <>
              {' '}
              <Link to="/nodes" className="text-blue hover:underline">
                {addNodeLabel(mode)}
              </Link>
            </>
          ) : null}
        </p>
        {action.kind === 'open' ? <DownNodes nodes={action.nodes} /> : null}
      </div>
    </div>
  );
}

/** The same in one line, for a dialog (VM-2818): the one node that is down, the list of several, or Add node. */
export function NoReadyNodeLine({ children }: { children: string }) {
  const mode = useKitMode();
  const action = noReadyNodeAction(useNodeList().data);
  const one = action.kind === 'open' && action.nodes.length === 1 ? action.nodes[0]! : null;
  return (
    <p data-testid="no-ready-node" className="text-[12px] text-tx2" title={one?.text}>
      {reasonWords(children, mode)}{' '}
      <Link to={one ? `/nodes/${one.id}` : '/nodes'} className="whitespace-nowrap text-blue hover:underline">
        {one ? openNodeLabel(mode) : action.kind === 'open' ? `${openNodeLabel(mode)}s` : addNodeLabel(mode)}
      </Link>
    </p>
  );
}

function DownNodes({ nodes }: { nodes: readonly DownNode[] }) {
  const mode = useKitMode();
  return (
    <>
      {nodes.map((n) => (
        <p key={n.id} className="mt-0.5 break-words">
          {`${n.text} — `}
          <Link to={`/nodes/${n.id}`} className="whitespace-nowrap text-blue hover:underline">
            {openNodeLabel(mode)}
          </Link>
        </p>
      ))}
    </>
  );
}
