/** Context provider (SPEC §6.3, §17.17, §17.4): task-relevant snippets for prompt assembly within a token budget. */
import type { Extension } from './registry.js';

export interface ContextProviderCapabilities {
  /** Needs the run's worktree on a node (repo map, code search) rather than master data (memory). */
  needsWorktree: boolean;
  /** Expensive (embeddings, large scans): called only when the budget allows. */
  costly: boolean;
}

export interface ContextRequest {
  projectId: string;
  taskIds: readonly string[];
  /** Keywords from the task title/acceptance. */
  terms: readonly string[];
  /** Tokens this provider may use. */
  budgetTokens: number;
  /** Worktree path when `needsWorktree`. */
  worktree?: string;
  /** All repos of a multi-repo workspace (name + worktree path); `worktree` alone means one repo. */
  worktrees?: readonly { name: string; dir: string }[];
}

export interface ContextSnippet {
  /** Provider name + local id, for provenance in the prompt preview. */
  source: string;
  title: string;
  text: string;
  tokens: number;
  /** Relevance 0..1 (assembly sorts by score within the budget). */
  score: number;
}

export interface ContextProvider extends Extension<ContextProviderCapabilities> {
  readonly name: string;
  gather(request: ContextRequest): Promise<ContextSnippet[]>;
}
