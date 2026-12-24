/**
 * Tidying the memory (task VM-2837): "Replaces…" marks other entries as superseded by an open one
 * (`POST /memory/:id/supersede`), "Clean up…" deletes the old entries of a kind (`POST /projects/:id/memory/prune`):
 * its dry run lists them first, and only what the shown list was asked for can be deleted.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Memory, MemoryPruneResult, Project } from '@vibem/shared';
import { MEMORY_SUPERSEDES_MAX } from '@vibem/shared';
import { useEffect, useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { Button, Dialog, INPUT } from '../controls.js';
import {
  candidatesKey,
  type CleanUp,
  CLEAN_UP_KINDS,
  cleanUpBody,
  cleanUpKey,
  KIND_LABEL,
  replaceable,
  type MemoryKindKey,
} from './model.js';

export const NOT_ALLOWED = 'Only the owner can do this here.';

/** Why the reader may not tidy the memory; null = may. */
export function useRefused(): string | null {
  const me = useMe().data;
  return me && me.scope !== 'owner' ? NOT_ALLOWED : null;
}

const ROW = 'flex min-w-0 items-start gap-2.5 text-[13px] max-md:min-h-11';

function EntryLine({ title, kind, at, retired }: { title: string; kind: string; at: string; retired?: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-tx [overflow-wrap:anywhere]">{title}</span>
      <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-tx3">
        {KIND_LABEL[kind as MemoryKindKey] ?? kind}
        <span title={fullTime(at)}>{ago(at)}</span>
        {retired ? <Pill tone="gray">replaced or stale</Pill> : null}
      </span>
    </span>
  );
}

/** Picks the entries `memory` replaces: without a search the newest of its kind, with one every kind. */
export function ReplacesDialog({
  memory: m,
  project,
  onClose,
}: {
  memory: Memory;
  project: Project;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const refused = useRefused();
  const [q, setQ] = useState('');
  const [asked, setAsked] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  // Ticked entries stay ticked while another search is shown.
  const [chosen, setChosen] = useState<ReadonlyMap<string, Memory>>(new Map());
  const found = useQuery({
    queryKey: candidatesKey(project.id, m.kind, asked),
    queryFn: async () =>
      (await api.ops.listMemory({
        params: { id: project.id },
        query: { limit: 50, include_stale: true, ...(asked ? { q: asked } : { kind: m.kind }) } as never,
      })) as { items: Memory[]; next_cursor?: string | null },
  });
  const save = useMutation({
    mutationFn: () => api.ops.supersedeMemory({ params: { id: m.id }, body: { ids: [...chosen.keys()] } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['memory'] });
      onClose();
    },
  });
  const listed = replaceable(found.data?.items ?? [], m.id).filter((x) => !chosen.has(x.id));
  const full = chosen.size >= MEMORY_SUPERSEDES_MAX;
  const toggle = (x: Memory, on: boolean) =>
    setChosen((prev) => {
      const next = new Map(prev);
      if (on) next.set(x.id, x);
      else next.delete(x.id);
      return next;
    });
  const row = (x: Memory, on: boolean) => (
    <li key={x.id}>
      <label className={`${ROW} cursor-pointer`}>
        <input
          type="checkbox"
          aria-label={`Replace ${x.title}`}
          className="mt-0.5 size-4 shrink-0 accent-[var(--ac)] max-md:size-5"
          checked={on}
          disabled={refused !== null || (!on && full)}
          onChange={(e) => toggle(x, e.target.checked)}
        />
        <EntryLine title={x.title} kind={x.kind} at={x.created_at} />
      </label>
    </li>
  );
  return (
    <Dialog
      title="Replaces…"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={refused !== null || chosen.size === 0 || save.isPending}
            onClick={() => save.mutate()}
          >
            {chosen.size ? `Replace ${plural(chosen.size, 'entry', 'entries')}` : 'Replace'}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p className="[overflow-wrap:anywhere]">
          Tick the entries that <strong className="text-tx">{m.title}</strong> replaces. Agents no longer get them; they
          stay as superseded history until the daily clean-up deletes them for good.
        </p>
        <input
          type="search"
          aria-label="Search entries to replace"
          placeholder="Search all entries"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className={INPUT}
        />
        {chosen.size ? (
          <ul aria-label="Chosen entries" className="flex flex-col gap-2 rounded-md bg-s2 px-2.5 py-2">
            {[...chosen.values()].map((x) => row(x, true))}
          </ul>
        ) : null}
        {full ? <p className="text-[12px]">{`At most ${MEMORY_SUPERSEDES_MAX} entries at once.`}</p> : null}
        {found.error ? (
          <ErrorLine className="text-[12px]">{errorMessage(found.error)}</ErrorLine>
        ) : !found.data ? (
          <p className="text-tx3">Loading…</p>
        ) : listed.length ? (
          <ul aria-label="Entries" className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {listed.map((x) => row(x, false))}
          </ul>
        ) : (
          <p className="text-tx3">
            {asked
              ? 'No other current entry matches.'
              : `No other current ${KIND_LABEL[m.kind as MemoryKindKey] ?? m.kind}. Search to pick another kind.`}
          </p>
        )}
        {found.data?.next_cursor ? <p className="text-[12px] text-tx3">Search to find the others.</p> : null}
        {refused ? <p className="text-[12px] text-tx3">{refused}</p> : null}
        {save.error ? <ErrorLine className="text-[12px]">{errorMessage(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/** Deletes the old entries of one kind; `initial` is what the dialog opens with. */
export function CleanUpDialog({
  project,
  onClose,
  initial = { kind: 'decision', days: '', retired: true },
}: {
  project: Project;
  onClose: () => void;
  initial?: CleanUp;
}) {
  const qc = useQueryClient();
  const refused = useRefused();
  const [form, setForm] = useState<CleanUp>(initial);
  const body = cleanUpBody(form);
  const preview = useQuery({
    queryKey: cleanUpKey(project.id, body),
    enabled: body !== null && refused === null,
    // Always asked again when the form comes back to an earlier choice: it is what gets deleted.
    staleTime: 0,
    queryFn: () =>
      api.ops.pruneMemory({
        params: { id: project.id },
        body: { ...body!, dry_run: true },
      }) as Promise<MemoryPruneResult>,
  });
  const del = useMutation({
    mutationFn: () =>
      api.ops.pruneMemory({
        params: { id: project.id },
        body: { ...body!, dry_run: false },
      }) as Promise<MemoryPruneResult>,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['memory'] }),
  });
  if (del.data) {
    return (
      <Dialog title="Clean up memory" onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
        <p role="status">{`Deleted ${plural(del.data.count, 'entry', 'entries')}.`}</p>
      </Dialog>
    );
  }
  const list = body && !preview.error ? preview.data : undefined;
  const count = list?.count ?? 0;
  const set = (over: Partial<CleanUp>) => {
    del.reset();
    setForm((f) => ({ ...f, ...over }));
  };
  return (
    <Dialog
      title="Clean up memory"
      onClose={onClose}
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="danger"
            disabled={refused !== null || !count || preview.isFetching || del.isPending}
            onClick={() => del.mutate()}
          >
            {del.isPending ? 'Deleting…' : count ? `Delete ${plural(count, 'entry', 'entries')}` : 'Delete'}
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <label className="flex flex-col gap-1 text-[12px] text-tx3">
          Kind
          <select
            className={INPUT}
            value={form.kind}
            disabled={refused !== null}
            onChange={(e) => set({ kind: e.target.value as CleanUp['kind'] })}
          >
            {CLEAN_UP_KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-tx3">
          Older than (days, empty = any age)
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={3650}
            className={INPUT}
            value={form.days}
            disabled={refused !== null}
            aria-invalid={body === null}
            onChange={(e) => set({ days: e.target.value })}
          />
        </label>
        <label className={`${ROW} cursor-pointer items-center`}>
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-[var(--ac)] max-md:size-5"
            checked={form.retired}
            disabled={refused !== null}
            onChange={(e) => set({ retired: e.target.checked })}
          />
          Only replaced or stale entries
        </label>
        {refused ? (
          <p className="text-[12px] text-tx3">{refused}</p>
        ) : body === null ? (
          <p className="text-[12px] text-red">Days must be a whole number from 1 to 3650.</p>
        ) : preview.error ? (
          <ErrorLine className="text-[12px]">{errorMessage(preview.error)}</ErrorLine>
        ) : !list ? (
          <p className="text-tx3">Looking for entries…</p>
        ) : count === 0 ? (
          <p className="text-tx3">Nothing to delete with this choice.</p>
        ) : (
          <>
            <p>
              <strong className="text-tx">{plural(count, 'entry', 'entries')}</strong>
              {' will be deleted for good. Nothing brings them back.'}
            </p>
            <ul aria-label="Entries to delete" className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {list.items.map((x) => (
                <li key={x.id} className="flex min-w-0 text-[13px]">
                  <EntryLine title={x.title} kind={x.kind} at={x.created_at} retired={x.retired} />
                </li>
              ))}
            </ul>
            {count > list.items.length ? (
              <p className="text-[12px] text-yellow">
                {`The newest ${list.items.length} are listed, ${count - list.items.length} older ones are not. A higher age lists those.`}
              </p>
            ) : null}
          </>
        )}
        {del.error ? <ErrorLine className="text-[12px]">{errorMessage(del.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}
