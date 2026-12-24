/**
 * Config as code status (SPEC §17.25, task VM-780; the sync itself VM-24): under the `config_sync.enabled` switch of
 * Project › Settings, the state of the two-way sync with `.vibemachine/project.yaml` — status with the problem text,
 * the open inbox item, the file with repo@branch, the last sync and a "Sync now" button (`POST
 * /projects/:id/config-sync`). `ConfigSyncFact` is the one-line summary in the Project facts card (Basic mode hides the
 * switch, an Advanced key).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigSyncStatus, Project } from '@vibem/shared';
import { useEffect } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Pill, type Tone } from '../../ui/kit.js';
import { Button } from '../controls.js';

export const configSyncKey = (projectId: string) => ['config-sync', projectId] as const;

type SyncState = ConfigSyncStatus['status'];

export const SYNC_LABEL: Record<SyncState, string> = {
  off: 'off',
  ok: 'in sync',
  conflict: 'conflict',
  approval: 'waiting for approval',
  invalid: 'file refused',
  error: 'error',
};

export const SYNC_TONE: Record<SyncState, Tone> = {
  off: 'gray',
  ok: 'green',
  conflict: 'yellow',
  approval: 'yellow',
  invalid: 'red',
  error: 'red',
};

/** What a state means when the master gave no problem text. */
const SYNC_HINT: Partial<Record<SyncState, string>> = {
  conflict: 'the file and VibeMachine both changed since the last sync — pick a side in the inbox',
  approval: 'an edit in git touches owner-only parts (automations, security settings) and waits for you',
  invalid: 'the file in git was refused — fix it there or answer the inbox item',
};

/** The line the last "Sync now" adds (`action` comes with POST only). */
export function actionText(action: ConfigSyncStatus['action']): string | null {
  switch (action) {
    case 'applied':
      return 'Applied the file’s changes as a new config version.';
    case 'committed':
      return 'Committed VibeMachine’s config to the file.';
    case 'waiting':
      return 'Waiting for an answer in the inbox.';
    case 'none':
      return 'Already in sync — nothing to do.';
    default:
      return null;
  }
}

/** The state's pill; a sync that is on and has not run yet is not "in sync" (VM-2671). */
export function syncPill(s: Pick<ConfigSyncStatus, 'status' | 'synced_at'>): { label: string; tone: Tone } {
  if (s.status === 'ok' && !s.synced_at) return { label: 'not synced yet', tone: 'gray' };
  return { label: SYNC_LABEL[s.status], tone: SYNC_TONE[s.status] };
}

/**
 * What the last "Sync now" did, while the status still is the one it answered (VM-2671): a later sync, a new or solved
 * conflict or the switch turned off make it old news.
 */
export function syncDoneText(s: ConfigSyncStatus, answer: ConfigSyncStatus | undefined): string | null {
  if (!answer || !s.enabled || s.status !== answer.status || s.synced_at !== answer.synced_at) return null;
  // `none` with a problem (no workspace repo, an error) is no "already in sync": the problem line says what happened.
  return answer.action !== 'none' || answer.status === 'ok' ? actionText(answer.action) : null;
}

/** `.vibemachine/project.yaml in shop@main`, or a note without a workspace repo. */
export function whereText(s: Pick<ConfigSyncStatus, 'path' | 'repo' | 'branch'>): string {
  return s.repo ? `${s.repo}@${s.branch ?? '?'}` : 'no workspace repo on the git provider';
}

export function useConfigSync(projectId: string, version?: number) {
  return useQuery({
    // The config version in the key: saving `config_sync.enabled` (or any synced key) reads the status again.
    queryKey: [...configSyncKey(projectId), version ?? null],
    queryFn: () => api.ops.getConfigSync({ params: { id: projectId } }),
    // A save keeps the panel in place until the new status is there; another project starts empty.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === projectId ? prev : undefined),
  });
}

export function ConfigSyncPanel({
  project,
  version,
  configKey,
  pendingEnabled,
}: {
  project: Project;
  /** The project config's version (refetch after a save). */
  version: number | undefined;
  /** Query key of the project config, refreshed when a sync applied the file. */
  configKey: readonly unknown[];
  /** The staged, unsaved value of `config_sync.enabled`, if any. */
  pendingEnabled?: boolean | undefined;
}) {
  const qc = useQueryClient();
  const q = useConfigSync(project.id, version);
  const sync = useMutation({
    mutationFn: () => api.ops.runConfigSync({ params: { id: project.id } }),
    onSuccess: (s) => {
      qc.setQueryData([...configSyncKey(project.id), version ?? null], s);
      if (s.action === 'applied') void qc.invalidateQueries({ queryKey: configKey });
    },
  });
  // The answer of "Sync now" is in the query's cache: the panel shows only that status, which later reads replace.
  const s = q.data;
  // Turned off: what the last sync said or failed with does not come back when it is turned on again.
  const off = s?.enabled === false;
  const { reset } = sync;
  useEffect(() => {
    if (off) reset();
  }, [off, reset]);
  if (q.error) return <span className="block text-red">{`Config sync status: ${errorMessage(q.error)}`}</span>;
  if (!s) return <span className="block">Loading the sync status…</span>;
  const unsaved = pendingEnabled !== undefined && pendingEnabled !== s.enabled;
  const problem = s.error ?? SYNC_HINT[s.status] ?? null;
  const pill = syncPill(s);
  const done = sync.isPending ? null : syncDoneText(s, sync.data);
  return (
    <span
      className="mt-1 flex min-w-0 flex-col gap-1.5 rounded-md border border-bd bg-s2/40 px-3 py-2"
      data-testid="config-sync"
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Pill tone={pill.tone}>{pill.label}</Pill>
        <span
          className="min-w-0 break-all font-mono text-[11px] text-tx2"
          title={s.git_sha ? `blob ${s.git_sha}` : undefined}
        >
          {s.path}
        </span>
        <span className="min-w-0 break-all text-tx3">
          {s.repo ? (
            <>
              in <span className="font-mono text-[11px] text-tx2">{whereText(s)}</span>
            </>
          ) : (
            `— ${whereText(s)}`
          )}
        </span>
      </span>
      {unsaved ? <span className="text-tx2">{`Save to turn the sync ${pendingEnabled ? 'on' : 'off'}.`}</span> : null}
      {s.enabled && problem ? (
        <span className={`min-w-0 break-words ${SYNC_TONE[s.status] === 'red' ? 'text-red' : 'text-tx2'}`}>
          {problem}
        </span>
      ) : null}
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        {s.enabled || s.synced_at ? (
          <span title={s.synced_at ? fullTime(s.synced_at) : undefined}>
            {s.synced_at ? `Last in sync ${ago(s.synced_at)}` : 'Never synced'}
          </span>
        ) : null}
        {s.item_id ? (
          <Link className="text-blue hover:underline" to={`/inbox?item=${s.item_id}`}>
            Open inbox item
          </Link>
        ) : null}
        {s.enabled ? (
          <Button disabled={sync.isPending || unsaved} onClick={() => sync.mutate()}>
            {sync.isPending ? 'Syncing…' : 'Sync now'}
          </Button>
        ) : (
          <span>Turn the switch on and save to keep the file in step.</span>
        )}
      </span>
      {done ? (
        <span className="text-tx2" role="status">
          {done}
        </span>
      ) : null}
      {sync.error ? <span className="break-words text-red">{`Sync failed: ${errorMessage(sync.error)}`}</span> : null}
    </span>
  );
}

/** One line for the Project facts card: the state and a link to the switch with the panel. */
export function ConfigSyncFact({ status: s, href }: { status: ConfigSyncStatus; href: string }) {
  const pill = syncPill(s);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <Pill tone={pill.tone}>{pill.label}</Pill>
      <Link className="text-[12px] text-blue hover:underline" to={href}>
        {s.item_id ? 'Details and inbox item' : 'Details'}
      </Link>
    </span>
  );
}
