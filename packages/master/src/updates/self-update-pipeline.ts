/**
 * The self-update pipeline of an install.sh install (task VM-1345, SPEC §17.45.9): created at start when the master
 * was installed with install.sh (`VIBEM_INSTALL_METHOD`, `VIBEM_INSTALL_DIR`) and has no global `self-update`
 * pipeline yet, so Update now (VM-1334) works without editing YAML. Its steps are `self` steps (the master's own Docker,
 * no SSH): backup, update (install.sh of the release in a helper container), wait (resumable), a health check, and the
 * rollback. Approval is on, like the template (the owner's Update now is the approval). The owner may edit or delete it;
 * a deleted one is not created again while a marker in the data dir says it was made once.
 */
import type { PipelineCreate } from '@vibem/shared';
import type { PipelineCaller, PipelineService } from '../pipelines/service.js';
import { SELF_UPDATE_PIPELINE } from './apply.js';

/** The definition (`port` = the master's own port inside its container, for the health check). */
export function installSelfUpdateDefinition(port: number): PipelineCreate {
  return {
    name: SELF_UPDATE_PIPELINE,
    description:
      'Update this VibeMachine (installed with install.sh) to TAG: backup, install.sh of the release, health check, ' +
      'rollback to the backup and the previous version on failure. Created by the master (VM-1345).',
    approval: true,
    triggers: [{ type: 'manual' }],
    rules: { concurrency: 'skip' },
    vars: { TAG: '' },
    steps: [
      { name: 'backup', target: { self: { action: 'backup' } }, timeout_minutes: 30 },
      { name: 'update', target: { self: { action: 'update' } }, timeout_minutes: 15 },
      { name: 'wait', target: { self: { action: 'wait' } }, timeout_minutes: 40, resume_after_restart: true },
      {
        name: 'health',
        target: { http: { method: 'GET', url: `http://127.0.0.1:${port}/api/v1/health`, expect_status: [200] } },
        retries: 5,
        retry_delay_seconds: 10,
        resume_after_restart: true,
        on_failure: 'rollback',
      },
    ],
    rollback_steps: [{ name: 'restore', target: { self: { action: 'rollback' } } }],
  };
}

export interface EnsureSelfUpdateDeps {
  pipelines: Pick<PipelineService, 'create'>;
  exists: () => boolean;
  install: { method: string; dir: string | null } | null | undefined;
  port: number;
  /** Was it created once before (the owner may have deleted it on purpose)? */
  createdBefore: () => boolean;
  markCreated: () => void;
}

/** Creates the pipeline when this is an install.sh install without one; answers what it did. */
export function ensureSelfUpdatePipeline(d: EnsureSelfUpdateDeps): 'created' | 'exists' | 'not_install_sh' | 'deleted' {
  if (!d.install?.method.startsWith('install.sh') || !d.install.dir) return 'not_install_sh';
  if (d.exists()) return 'exists';
  if (d.createdBefore()) return 'deleted';
  const caller: PipelineCaller = { actor: 'system', project: null, kind: 'owner' };
  d.pipelines.create(installSelfUpdateDefinition(d.port), caller);
  d.markCreated();
  return 'created';
}
