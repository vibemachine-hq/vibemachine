/** Integration strategy (SPEC §6.5, §17.13, §17.4): how a run's branch reaches `merge_to` — direct merge or a PR. */
import type { Extension } from './registry.js';

export interface IntegrationStrategyCapabilities {
  /** Needs the owner (or a reviewer) to finish the integration (pull requests). */
  needsReview: boolean;
  /** Needs a git provider with `pullRequests`. */
  needsPullRequests: boolean;
}

export interface IntegrationInput {
  projectId: string;
  repo: string;
  /** Agent branch, e.g. `vibem/run-<id>`. */
  branch: string;
  /** Target branch (`merge_to`). */
  target: string;
  taskKeys: readonly string[];
  summary: string;
}

export type IntegrationResult =
  | { status: 'merged'; commit: string }
  | { status: 'conflict'; files: readonly string[] }
  | { status: 'pr_opened'; url: string; number: number }
  | { status: 'nothing_to_do' }
  | { status: 'failed'; message: string };

export interface IntegrationStrategy extends Extension<IntegrationStrategyCapabilities> {
  /** `direct`, `pull_request`. */
  readonly name: string;
  integrate(input: IntegrationInput): Promise<IntegrationResult>;
}
