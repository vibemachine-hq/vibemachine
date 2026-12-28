/** The master's update state and Skip this release: the Updates card and its inbox item (VM-3085: apart from the card). */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type MasterRelease, type MasterUpdateStatus } from '@vibem/shared';
import { EyeOff } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { Button } from '../controls.js';

export const MASTER_UPDATE_KEY = ['system', 'update'] as const;

/** "0.4.0 (1a2b3c4d), image tag v0.4.0" */
/** How a release reads (VM-1360): `v0.6.0`, `v0.6.0-rc.1`, `nightly 0.6.1-nightly.20261209`. */
export function releaseLabel(r: Pick<MasterRelease, 'kind' | 'tag' | 'version'>): string {
  return r.kind === 'nightly' ? `nightly ${r.version}` : r.tag;
}

export function useMasterUpdate() {
  return useQuery({
    queryKey: MASTER_UPDATE_KEY,
    queryFn: () => api.ops.getMasterUpdate({}) as Promise<MasterUpdateStatus>,
  });
}

/**
 * Skip this version / Undo skip (VM-2125): `updates.skipped_version` in the global config (saved at once). The Updates
 * inbox item follows on the server; the card, the inbox and the config refetch.
 */
export function useSkipMasterRelease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (version: string | null) =>
      api.ops.patchConfig({ body: { updates: { skipped_version: version } } } as never),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: MASTER_UPDATE_KEY });
      void qc.invalidateQueries({ queryKey: ['inbox'] });
      void qc.invalidateQueries({ queryKey: ['config'] });
    },
  });
}

/**
 * Skip this version on the Updates inbox item (VM-2125): shown while the master's newest release is available and not
 * skipped; nothing for users who may not read the update status.
 */
export function SkipMasterRelease() {
  const q = useMasterUpdate();
  const skip = useSkipMasterRelease();
  const s = q.data;
  if (!s?.available || !s.latest || (s.skipped && !skip.isPending)) return null;
  const label = releaseLabel(s.latest);
  return (
    <div className="flex flex-col gap-1.5" data-testid="master-update-skip">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          disabled={skip.isPending}
          onClick={() => skip.mutate(s.latest!.version)}
          label={`Skip VibeMachine ${label}`}
          className="max-md:flex-1"
        >
          <EyeOff size={14} aria-hidden="true" /> Skip this version
        </Button>
        <span className="text-[12px] text-tx3">{`No notice for ${label}; a newer release shows again.`}</span>
      </div>
      {skip.error ? (
        <p role="alert" className="text-[12px] break-words text-red">
          {errorMessage(skip.error)}
        </p>
      ) : null}
    </div>
  );
}
