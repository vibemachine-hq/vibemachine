/**
 * Project · Settings › General › Project (VM-2819): description, priority and definition of done, saved together with
 * If-Match. Only edited fields are held as a draft; the others follow the project. A version conflict takes the newer
 * project as the base, keeps the draft and shows the newer value under each edited field that changed on both sides.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { TEXT_LIMITS } from '@vibem/shared';
import { useId, useState, type FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { projectKey, PROJECTS_KEY } from '../../ui/projects.js';
import { ErrorLine } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { AREA, Button, INPUT } from '../controls.js';
import { useHoldReload } from '../../lib/update.js';

export type DetailField = 'description' | 'definition_of_done' | 'priority';
type Base = Pick<Project, DetailField | 'version'>;
/** The edited fields as typed; a field that is not here shows the project's value. */
export type DetailsDraft = Partial<Record<DetailField, string>>;

const LABELS: Record<DetailField, string> = {
  description: 'Description',
  definition_of_done: 'Definition of done',
  priority: 'Priority',
};

/** The draft with one field set; a field typed back to the project's value is no edit. */
export function editDraft(draft: DetailsDraft, base: Base, field: DetailField, value: string): DetailsDraft {
  const { [field]: _old, ...rest } = draft;
  return value === String(base[field]) ? rest : { ...rest, [field]: value };
}

/** Why the draft cannot be saved, or null. */
export function draftProblem(draft: DetailsDraft): string | null {
  if (draft.priority === undefined) return null;
  const p = draft.priority.trim();
  return /^-?\d+$/.test(p) && Number.isSafeInteger(Number(p)) ? null : 'Priority is a whole number.';
}

/** The PATCH body: only the edited fields. */
export function detailsPatch(draft: DetailsDraft): Partial<Pick<Project, DetailField>> {
  const { priority, ...text } = draft;
  return { ...text, ...(priority === undefined ? {} : { priority: Number(priority.trim()) }) };
}

/** The project a `version_conflict` answer carries, else null. */
export function conflictProject(err: unknown): Project | null {
  if (!(err instanceof ApiError) || err.code !== 'version_conflict') return null;
  return (err.details as { current?: Project } | undefined)?.current ?? null;
}

/** Edited fields somebody else changed too: their newer value, to show beside the draft. */
export function newerValues(draft: DetailsDraft, before: Base, now: Base): DetailsDraft {
  const out: DetailsDraft = {};
  for (const f of Object.keys(draft) as DetailField[]) {
    if (now[f] !== before[f] && String(now[f]) !== draft[f]) out[f] = String(now[f]);
  }
  return out;
}

export function ProjectDetailsForm({ project }: { project: Project }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<DetailsDraft>({});
  // The project the draft was started on: If-Match names it, so a change made meanwhile is never overwritten unseen.
  const [started, setStarted] = useState<Project | null>(null);
  const [newer, setNewer] = useState<DetailsDraft | null>(null);
  const dirty = Object.keys(draft).length > 0;
  useHoldReload(dirty);
  const base = dirty && started ? started : project;
  const refresh = (p: Project) => {
    client.setQueryData(projectKey(p.slug), p);
    void client.invalidateQueries({ queryKey: PROJECTS_KEY });
  };
  const reset = () => {
    setDraft({});
    setStarted(null);
    setNewer(null);
  };
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateProject({ params: { id: project.id }, body: detailsPatch(draft) }, { ifVersion: base.version }),
    onSuccess: (p) => {
      refresh(p);
      reset();
    },
    onError: (err) => {
      const now = conflictProject(err);
      if (!now) return;
      setNewer({ ...newer, ...newerValues(draft, base, now) });
      setStarted(now);
      refresh(now);
    },
  });
  const edit = (field: DetailField, value: string) => {
    if (!dirty) setStarted(project);
    setDraft(editDraft(draft, base, field, value));
    if (save.isError && !conflictProject(save.error)) save.reset();
  };
  return (
    <ProjectDetailsView
      base={base}
      draft={draft}
      newer={newer}
      workshop={project.kind === 'workshop'}
      saving={save.isPending}
      error={save.error && !conflictProject(save.error) ? errorMessage(save.error) : null}
      onEdit={edit}
      onTakeNewer={(f) => {
        const { [f]: _mine, ...rest } = draft;
        const { [f]: _theirs, ...left } = newer ?? {};
        setDraft(rest);
        setNewer(left);
      }}
      onSave={() => save.mutate()}
      onDiscard={() => {
        reset();
        save.reset();
      }}
    />
  );
}

export function ProjectDetailsView({
  base,
  draft,
  newer,
  workshop,
  saving,
  error,
  onEdit,
  onTakeNewer,
  onSave,
  onDiscard,
}: {
  base: Base;
  draft: DetailsDraft;
  /** After a version conflict: newer values of edited fields (empty: only other fields changed); null = none. */
  newer: DetailsDraft | null;
  /** The scheduler starts no runs for a workshop: it has no priority. */
  workshop: boolean;
  saving: boolean;
  error: string | null;
  onEdit: (field: DetailField, value: string) => void;
  onTakeNewer: (field: DetailField) => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const id = useId();
  const plain = useKitMode() === 'simple';
  const dirty = Object.keys(draft).length > 0;
  const problem = draftProblem(draft);
  const value = (f: DetailField) => draft[f] ?? String(base[f]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (dirty && !problem && !saving) onSave();
  };
  const describedBy = (f: DetailField) => (newer?.[f] === undefined ? `${id}-${f}-hint` : `${id}-${f}-newer`);
  const theirs = (f: DetailField) =>
    newer?.[f] === undefined ? null : (
      <div
        id={`${id}-${f}-newer`}
        className="flex flex-col items-start gap-1.5 rounded-md border border-yellow/50 px-2.5 py-2 text-[12px] text-tx2"
      >
        <span className="text-yellow">Changed meanwhile to:</span>
        <span className="max-h-40 w-full overflow-y-auto whitespace-pre-wrap text-tx [overflow-wrap:anywhere]">
          {newer[f] || '(empty)'}
        </span>
        <Button onClick={() => onTakeNewer(f)} label={`Use the newer ${LABELS[f].toLowerCase()}`}>
          Use this instead of mine
        </Button>
      </div>
    );
  const area = (f: 'description' | 'definition_of_done', hint: string, placeholder: string) => (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${id}-${f}`} className="text-[12px] text-tx2">
        {LABELS[f]}
      </label>
      <textarea
        data-edit-tracked
        id={`${id}-${f}`}
        dir="auto"
        rows={4}
        className={AREA}
        value={value(f)}
        maxLength={TEXT_LIMITS.body}
        placeholder={placeholder}
        aria-describedby={describedBy(f)}
        onChange={(e) => onEdit(f, e.target.value)}
      />
      <p id={`${id}-${f}-hint`} className="text-[12px] text-tx3">
        {hint}
      </p>
      {theirs(f)}
    </div>
  );
  return (
    <form
      onSubmit={submit}
      aria-label="Project details"
      className="flex min-w-0 flex-col gap-3 border-t border-bd px-4 py-3"
    >
      {area('description', 'What the project is for.', 'e.g. A web app that syncs playlists between two services.')}
      {area(
        'definition_of_done',
        'When the project counts as finished.',
        'e.g. Both services sync every night\nNo open bugs of priority 0 or 1',
      )}
      {plain || workshop ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${id}-priority`} className="text-[12px] text-tx2">
            {LABELS.priority}
          </label>
          <input
            id={`${id}-priority`}
            type="number"
            step={1}
            className={`${INPUT} max-w-[140px] aria-[invalid=true]:border-red`}
            value={value('priority')}
            aria-invalid={problem ? true : undefined}
            aria-describedby={describedBy('priority')}
            onChange={(e) => onEdit('priority', e.target.value)}
          />
          <p id={`${id}-priority-hint`} className={`text-[12px] ${problem ? 'text-red' : 'text-tx3'}`}>
            {problem ?? 'Against your other projects: a lower number gets its runs first.'}
          </p>
          {theirs('priority')}
        </div>
      )}
      {newer ? (
        <p role="alert" className="text-[13px] text-yellow">
          The project changed while you were editing.{' '}
          {dirty
            ? `Your text is kept and not saved yet.${Object.keys(newer).length ? ' The newer value is under it; Save again replaces it with yours.' : ''}`
            : 'The fields show the newer values.'}
        </p>
      ) : null}
      {error ? <ErrorLine>{error}</ErrorLine> : null}
      {dirty ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={saving || problem !== null}>
            {saving ? 'Saving…' : newer ? 'Save again' : 'Save details'}
          </Button>
          <Button onClick={onDiscard} disabled={saving}>
            Discard
          </Button>
          <span className="text-[12px] text-tx3">Not saved yet</span>
        </div>
      ) : null}
    </form>
  );
}
