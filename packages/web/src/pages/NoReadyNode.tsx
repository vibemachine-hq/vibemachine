/**
 * The no-ready-node state of actions that need a node (VM-401): Workbench Terminal and Browser, Claude "Log in here".
 * They say so up front with the one next action (Add node) and keep their Open/Start disabled, instead of failing
 * only after the click (DESIGN.md §6).
 */
import { Server } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useNodeList } from './NodesPage.js';

/** Whether a node is ready: null while the node list loads (actions stay enabled then — no flash of the notice). */
export function useHasReadyNode(): boolean | null {
  const nodes = useNodeList();
  if (!nodes.data) return null;
  return nodes.data.some((n) => n.status === 'ready');
}

export function NoReadyNode({ children }: { children: ReactNode }) {
  return (
    <p
      data-testid="no-ready-node"
      className="flex items-start gap-2 rounded-md border border-bd bg-s2 px-3 py-2 text-[13px] text-tx2"
    >
      <Server size={14} className="mt-0.5 shrink-0 text-tx3" aria-hidden="true" />
      <span>
        {children}{' '}
        <Link to="/nodes" className="text-blue hover:underline">
          Add node
        </Link>
      </span>
    </p>
  );
}
