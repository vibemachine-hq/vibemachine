/**
 * The versions a pipeline run's deploy steps replaced (VM-2264, SPEC §17.45.2): the images, revisions or stack file a
 * rollback step puts back. Kept with the run in the database, so a run that goes on after a master restart, and a rerun
 * from a later step, still know them. The values are sealed with the vault's key: a stack file may hold credentials.
 */
import type { PipelineRun } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { PipelineReplacedCipher } from '../secrets/vault.js';
import type { ReplacedRecords } from './targets.js';

/** A row that only says the scope was recorded: a step that replaced nothing is not a step without a record. */
const RECORDED = '';

export class ReplacedVersions {
  constructor(
    private readonly runs: Repositories['pipelineRuns'],
    /** The vault's; without a vault a key of this process. */
    private readonly cipher: Pick<PipelineReplacedCipher, 'seal' | 'open'> = new PipelineReplacedCipher(),
  ) {}

  /** What a step's target sees and adds to of its run. */
  of(runId: string): ReplacedRecords {
    return {
      get: (scope) => {
        const rows = this.runs.replaced(runId).filter((r) => r.scope === scope);
        if (!rows.length) return undefined;
        const out = new Map<string, string>();
        for (const r of rows) {
          const value = this.cipher.open(runId, r.value);
          // Sealed with another master key: as good as not recorded.
          if (value === undefined) return undefined;
          if (r.name !== RECORDED) out.set(r.name, value);
        }
        return out;
      },
      keep: (scope, values) => {
        this.runs.keepReplaced(
          runId,
          [[RECORDED, ''] as const, ...values].map(([name, value]) => ({
            scope,
            name,
            value: this.cipher.seal(runId, value),
          })),
        );
      },
    };
  }

  /**
   * A rerun that starts at a later step takes over what the old run's deploy steps replaced. Not when another run of the
   * pipeline outside this chain of reruns started meanwhile: the version before the old run is then older than the one
   * to go back to. False then.
   */
  copyToRerun(run: PipelineRun): boolean {
    if (!run.rerun_of || !run.from_step) return true;
    const old = this.runs.get(run.rerun_of);
    const rows = old ? this.runs.replaced(old.id) : [];
    if (!old || !rows.length) return true;
    const all = this.runs.list(run.pipeline_id);
    const chain = new Set([run.id, old.id]);
    for (let grown = true; grown;) {
      grown = false;
      for (const r of all) {
        const joins = chain.has(r.id) ? r.rerun_of : r.rerun_of && chain.has(r.rerun_of) ? r.id : null;
        if (joins && !chain.has(joins)) grown = !!chain.add(joins);
      }
    }
    const since = old.started_at ?? old.created_at;
    if (all.some((r) => !chain.has(r.id) && r.started_at && r.started_at >= since)) return false;
    const copied = rows.flatMap((r) => {
      const value = this.cipher.open(old.id, r.value);
      return value === undefined ? [] : [{ ...r, value: this.cipher.seal(run.id, value) }];
    });
    this.runs.keepReplaced(run.id, copied);
    return true;
  }
}
