/**
 * Prompt builder (task 143, DESIGN `PromptBuilder`) for the global layer (Settings › Prompt builder) or a project
 * (Project › Settings › Prompts): mode sub-tabs dev/test/merge and a provenance legend; left the option groups
 * (Testing, Allowed actions, Session) with provenance per option and a pointer to the Rules page (VM-1735);
 * right the live preview of the draft (`POST …/harness/preview`) as blocks with tokens, changed blocks marked, the
 * context providers, and the version list (history of the layer) with Diff and Revert (confirmed). Discard / Save new
 * version. Version numbers are the layer's config versions, so other settings changes leave gaps (task 347).
 * A project whose mode prompt is its own edited override gets "Reset to global" (confirmed, task VM-151): the override
 * is deleted (`DELETE /projects/:id/prompts/:name`) and the project follows the global prompt again.
 */
import { STICKY_SAVE_BAR } from '../../ui/phoneBars.js';
import { keepPreviousData, useIsFetching, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, ConfigLayer, HistoryEntry, Project, PromptPreview } from '@vibem/shared';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { rowsOf, type ConfigRow } from '../../ui/config.js';
import { ProvenanceBadge } from '../../ui/ConfigEditor.js';
import { LAYER_TONE } from '../../ui/SettingField.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog, Segmented, Toggle } from '../controls.js';
import {
  BUILDER_LABELS,
  BUILDER_MODES,
  blockLayer,
  builderVersions,
  changeCount,
  clone,
  diffBuilder,
  draftValue,
  FORBIDDABLE,
  mergePatch,
  hasOwnOptions,
  OPTION_GROUPS,
  rebaseDraft,
  reflow,
  RUNTIME_FORBIDS,
  show,
  sourceOf,
  withValue,
  type BuilderMode,
  type BuilderVersion,
  type Draft,
  type OptionDef,
  timingsLine,
} from './model.js';
import { dropSentTabDraft, readTabDraft, readTabJson, useTabDraft } from '../../ui/drafts.js';

// Inputs on --s1 like every form (VM-733, DESIGN §2).
const field = 'h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx disabled:opacity-60 max-md:h-11';

/** What the tab keeps of unsaved options. */
interface KeptDraft {
  draft: Draft;
  base: Draft;
}

export function PromptBuilder({
  project,
  doc,
  configKey,
}: {
  /** null = the global layer. */
  project: Project | null;
  doc: ConfigDocument | undefined;
  /** Query key of `doc`, refreshed after a save. */
  configKey: readonly unknown[];
}) {
  const qc = useQueryClient();
  const layer: 'global' | 'project' = project ? 'project' : 'global';
  const [mode, setMode] = useState<BuilderMode>('dev');
  const saved = useMemo<Draft>(() => {
    const pb = (doc?.data as Record<string, unknown> | undefined)?.['prompt_builder'];
    return pb && typeof pb === 'object' ? clone(pb as Draft) : {};
  }, [doc]);
  // Unsaved options outlive the section (VM-2685), with the version they were edited on.
  const draftScope = `prompt-builder:${project?.id ?? 'global'}`;
  const [kept] = useState(() => readTabJson<KeptDraft>(draftScope));
  const [draft, setDraft] = useState<Draft>(kept?.draft ?? saved);
  const prevSaved = useRef(kept?.base ?? saved);
  useEffect(() => {
    if (!doc) return;
    const prev = prevSaved.current;
    prevSaved.current = saved;
    setDraft((d) => rebaseDraft(d, prev, saved));
  }, [saved, doc]);
  const dirty = !!doc && JSON.stringify(draft) !== JSON.stringify(saved);
  const keptText = dirty ? JSON.stringify({ draft, base: saved } satisfies KeptDraft) : null;
  useTabDraft(draftScope, doc ? keptText : readTabDraft(draftScope));
  const rows = useMemo(() => new Map(rowsOf(doc).map((r) => [r.path, r])), [doc]);
  const explain = useMemo(() => new Map([...rows].map(([p, r]) => [p, r.source as ConfigLayer])), [rows]);

  const history = useQuery({
    queryKey: ['history', layer === 'global' ? 'config' : 'project', project?.id ?? 'global'],
    queryFn: async () =>
      (
        await api.ops.listHistory({
          query: {
            entity: layer === 'global' ? 'config' : 'project',
            id: project?.id ?? 'global',
            limit: 200,
          } as never,
        })
      ).items as HistoryEntry[],
  });
  const versions = useMemo(() => builderVersions(history.data ?? [], layer), [history.data, layer]);
  // A Revert right after a save must wait for the refreshed document and history: with the old ones it would revert
  // to the wrong version and patch against stale options (VM-1140).
  const docFetching = useIsFetching({ queryKey: configKey }) > 0;

  const preview = useQuery({
    queryKey: ['harness', 'preview', project?.id ?? 'global', mode, JSON.stringify(draft)],
    queryFn: () =>
      (project
        ? api.ops.previewProjectHarness({ params: { id: project.id }, body: { mode, prompt_builder: draft } })
        : api.ops.previewHarness({ body: { mode, prompt_builder: draft } })) as Promise<PromptPreview>,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const base = useQuery({
    queryKey: ['harness', 'saved', project?.id ?? 'global', mode],
    queryFn: () =>
      (project
        ? api.ops.getProjectHarness({ params: { id: project.id }, query: { mode } as never })
        : api.ops.getHarness({ query: { mode } as never })) as Promise<PromptPreview>,
  });

  const save = useMutation({
    mutationFn: (target: Draft) => {
      const body = { prompt_builder: mergePatch(saved, target) };
      return project
        ? api.ops.patchProjectConfig({ params: { id: project.id }, body: body as never }, { ifVersion: doc!.version })
        : api.ops.patchConfig({ body: body as never }, { ifVersion: doc!.version });
    },
    onMutate: () => keptText,
    onSuccess: (_doc, _target, sent) => dropSentTabDraft(draftScope, sent),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: configKey });
      void qc.invalidateQueries({ queryKey: ['config'] });
      void qc.invalidateQueries({ queryKey: ['history'] });
      void qc.invalidateQueries({ queryKey: ['harness'] });
    },
  });

  const [resetting, setResetting] = useState(false);
  const reset = useMutation({
    mutationFn: () => api.ops.deletePrompt({ params: { id: project!.id, name: mode } }),
    onSuccess: () => setResetting(false),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['harness'] });
      void qc.invalidateQueries({ queryKey: ['prompts'] });
    },
  });
  // A failed reset of one mode is not shown on another.
  useEffect(() => reset.reset(), [mode]);
  /** The project runs this mode with its own edited prompt (not the global one). */
  const ownPrompt = project && base.data?.base?.scope === 'project' ? base.data.base : null;

  const set = (m: BuilderMode | null, key: string, value: unknown) => {
    save.reset();
    setDraft((d) => withValue(d, m, key, value));
  };
  /** Effective value of an option: the draft's, else the saved chain below the edited layer, else explain. */
  const valueOf = (m: BuilderMode | null, key: string): unknown => {
    const own = draftValue(draft, m, key);
    if (own !== undefined) return own;
    const row = rows.get(`prompt_builder.${m ? `${m}.` : ''}${key}`);
    if (!row) return undefined;
    if (row.source === layer) return (row as ConfigRow).overridden.at(-1)?.value;
    return row.value;
  };
  const savedBlocks = new Map((base.data?.blocks ?? []).map((b) => [b.id, b.text]));
  const rulesHref = project ? `/projects/${project.slug}/settings?section=rules` : '/settings/rules';
  /** The Task types block of the settings (VM-1841): research and design rules live there. */
  const taskTypesHref = (m: BuilderMode) =>
    `${project ? `/projects/${project.slug}/settings` : '/settings'}?setting=${encodeURIComponent(`task_types.${m}.write_paths`)}`;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Segmented label="Mode" value={mode} options={BUILDER_MODES} labels={BUILDER_LABELS} onChange={setMode} />
        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-tx3" aria-label="Provenance legend">
          <ProvenanceBadge source="default" />
          <ProvenanceBadge source="global" />
          {project ? <ProvenanceBadge source="project" /> : null}
          <span>where each option comes from</span>
        </span>
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] items-start gap-3 max-lg:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-3">
          {hasOwnOptions(mode) ? null : (
            <Card>
              <p className="px-4 py-3 text-[13px] text-tx2" data-testid="dev-options-note">
                {`${mode[0]!.toUpperCase()}${mode.slice(1)} tasks run in dev runs: the dev options and the dev rules apply. Write paths and tasks per run are `}
                <Link className="text-ac hover:underline" to={taskTypesHref(mode)}>
                  Task types
                </Link>
                {' settings.'}
              </p>
            </Card>
          )}
          {OPTION_GROUPS[mode].map((g) => (
            <Card key={g.title}>
              <CardHeader title={g.title} />
              <ul className="divide-y divide-bd">
                {g.options.map((o) => (
                  <OptionRow
                    key={o.key}
                    def={o}
                    value={valueOf(mode, o.key)}
                    source={sourceOf(explain, mode, o.key, draft, saved, layer)}
                    own={draftValue(draft, mode, o.key) !== undefined}
                    onChange={(v) => set(mode, o.key, v)}
                    onReset={() => set(mode, o.key, undefined)}
                  />
                ))}
              </ul>
            </Card>
          ))}
          <Card>
            <CardHeader title="Rules" />
            <p className="px-4 py-3 text-[13px] text-tx2" data-testid="rules-link">
              {'Run instructions in plain words (for every run and per mode) are versioned on the '}
              <Link className="text-ac hover:underline" to={rulesHref}>
                Rules
              </Link>
              {' page; the preview shows each rule block with its source and version.'}
            </p>
          </Card>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <Card>
            <CardHeader
              title="Preview"
              right={
                preview.data ? (
                  <span className="font-mono" title="Estimated tokens of the harness">
                    {`${preview.data.tokens} tokens`}
                  </span>
                ) : undefined
              }
            />
            {preview.error ? (
              <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(preview.error)}</ErrorLine>
            ) : !preview.data ? (
              <Note>Loading…</Note>
            ) : (
              <div
                className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto p-3 max-lg:max-h-none"
                aria-label="Harness blocks"
              >
                {preview.data.base ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="min-w-0 flex-1 text-[12px] text-tx3">
                      {`Base: the edited ${preview.data.base.scope} ${mode} prompt v${preview.data.base.version}`}
                    </p>
                    {ownPrompt ? (
                      <Button onClick={() => setResetting(true)} disabled={reset.isPending}>
                        Reset to global
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {reset.error ? <ErrorLine className="text-[12px]">{errorMessage(reset.error)}</ErrorLine> : null}
                {preview.data.blocks.map((b) => {
                  const changed = savedBlocks.size > 0 && savedBlocks.get(b.id) !== b.text;
                  const src = [...new Set(b.sources.map((s) => s.source))].filter((s) => s !== 'default');
                  const from = blockLayer(b.sources);
                  return (
                    <section
                      key={b.id}
                      data-layer={from}
                      className="min-w-0 rounded-md border border-l-[3px] px-2.5 py-2"
                      style={{
                        borderColor: changed ? 'var(--ac)' : 'var(--bd)',
                        // The provenance edge (VM-733, DESIGN §4 PromptBlock).
                        borderLeftColor: `var(--${LAYER_TONE[from]})`,
                        background: changed ? 'color-mix(in srgb, var(--ac) 7%, transparent)' : undefined,
                      }}
                      aria-label={`Block ${b.id}${changed ? ' (changed)' : ''}`}
                    >
                      <header className="mb-1 flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx3">
                          {b.rule
                            ? `## ${b.rule.name} · ${b.rule.scope} v${b.rule.version} · ${b.tokens} tokens`
                            : `## ${b.id} · ${from} · ${b.tokens} tokens`}
                        </span>
                        {b.rule ? (
                          <Link
                            className="shrink-0 text-[11px] text-ac hover:underline"
                            to={b.rule.scope === 'global' ? '/settings/rules' : rulesHref}
                            aria-label={`Edit the ${b.rule.scope} rules ${b.rule.name}`}
                          >
                            Rules
                          </Link>
                        ) : null}
                        {changed ? <Pill tone="ac">changed</Pill> : null}
                        {src.map((s) => (
                          <ProvenanceBadge key={s} source={s as ConfigLayer} />
                        ))}
                      </header>
                      <pre className="font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap [overflow-wrap:anywhere] text-tx2">
                        {reflow(b.text)}
                      </pre>
                    </section>
                  );
                })}
                {preview.data.permissions ? (
                  <section
                    data-generated="permissions"
                    className="min-w-0 rounded-md border border-dashed px-2.5 py-2"
                    style={{ borderColor: 'var(--teal)' }}
                    aria-label="Block permissions (generated)"
                  >
                    <header className="mb-1 flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx3">
                        {`## permissions · ${preview.data.permissions.role} · ${preview.data.permissions.tokens} tokens`}
                      </span>
                      <Pill tone="teal">generated</Pill>
                    </header>
                    <p className="mb-1.5 text-[12px] text-tx3">
                      {'Added after the harness from the role’s permissions as they are now; each run fixes them at ' +
                        'its start. Change them in '}
                      <Link
                        className="text-ac hover:underline"
                        to={
                          project ? `/projects/${project.slug}/settings?section=permissions` : '/settings/permissions'
                        }
                      >
                        Permissions
                      </Link>
                      .
                    </p>
                    <pre className="font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap [overflow-wrap:anywhere] text-tx2">
                      {reflow(preview.data.permissions.text)}
                    </pre>
                  </section>
                ) : null}
                {preview.data.timings ? (
                  <p className="text-[12px] text-tx3">{timingsLine(preview.data.timings)}</p>
                ) : null}
                <p className="text-[12px] text-tx3">
                  {`Then per run: ${(preview.data.context ?? [])
                    .map((c) => `${c.name.replace('_', ' ')} ≤ ${c.budget_tokens} tokens`)
                    .join(' · ')}`}
                </p>
              </div>
            )}
          </Card>
          <Versions
            versions={versions}
            current={draft}
            loading={!history.data}
            error={history.error ? errorMessage(history.error) : null}
            onRevert={(v) => save.mutate(v.builder)}
            reverting={save.isPending || history.isFetching || docFetching}
          />
        </div>
      </div>
      {dirty || save.error ? (
        <div
          data-testid="save-bar"
          className={`${STICKY_SAVE_BAR} flex items-center gap-2 rounded-lg border border-bd bg-s1 px-4 py-2.5 shadow-lg`}
        >
          <span className="min-w-0 flex-1 text-[13px]">
            {save.error ? (
              <span role="alert" className="text-red">
                {errorMessage(save.error)}
              </span>
            ) : dirty ? (
              <strong className="font-semibold">{`${changeCount(diffBuilder(saved, draft).length)} unsaved`}</strong>
            ) : (
              <span className="text-tx3">{`Saved · config v${doc?.version ?? '…'}`}</span>
            )}
          </span>
          <Button onClick={() => setDraft(saved)} disabled={!dirty || save.isPending}>
            Discard
          </Button>
          <Button
            kind="primary"
            onClick={() => save.mutate(draft)}
            disabled={!dirty || !doc || save.isPending}
            title={doc ? `Saved as config v${doc.version + 1}` : undefined}
          >
            {save.isPending ? 'Saving…' : 'Save new version'}
          </Button>
        </div>
      ) : null}
      {resetting && ownPrompt ? (
        <Dialog
          title={`Reset the ${mode} prompt to global?`}
          onClose={() => setResetting(false)}
          actions={
            <>
              <Button onClick={() => setResetting(false)}>Cancel</Button>
              <Button kind="primary" disabled={reset.isPending} onClick={() => reset.mutate()}>
                {reset.isPending ? 'Resetting…' : 'Reset to global'}
              </Button>
            </>
          }
        >
          {`The project's own ${mode} prompt (v${ownPrompt.version}) is deleted and its runs use the global ${mode} prompt again. Its versions stay in the activity log. The builder options are not changed.`}
          {reset.error ? <ErrorLine className="mt-2">{errorMessage(reset.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

function OptionRow({
  def,
  value,
  source,
  own,
  onChange,
  onReset,
}: {
  def: OptionDef;
  value: unknown;
  source: ConfigLayer;
  own: boolean;
  onChange: (v: unknown) => void;
  onReset: () => void;
}) {
  const head = (control: ReactNode) => (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      {/* At least 8 rem: the control wraps below rather than the label into three lines (VM-733). */}
      <span className="min-w-[8rem] flex-1 text-[13px]">{def.label}</span>
      <span className="flex shrink-0 items-center gap-2">
        {control}
        <ProvenanceBadge source={source} />
        {own ? (
          <button
            type="button"
            onClick={onReset}
            className="text-[11px] text-blue hover:underline"
            title="Use the lower layer"
          >
            Reset
          </button>
        ) : null}
      </span>
    </div>
  );
  if (def.kind === 'bool') {
    return (
      <li className="px-4 py-1.5">{head(<Toggle on={value === true} label={def.label} onChange={onChange} />)}</li>
    );
  }
  if (def.kind === 'enum') {
    return (
      <li className="px-4 py-2">
        {head(
          <select
            aria-label={def.label}
            value={String(value ?? '')}
            onChange={(e) => onChange(e.target.value)}
            className={field}
          >
            {def.choices.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>,
        )}
        {def.hint ? <p className="mt-1 text-[11px] text-tx3">{def.hint}</p> : null}
      </li>
    );
  }
  if (def.kind === 'count') {
    return (
      <li className="px-4 py-2">
        {head(
          <select
            aria-label={def.label}
            value={value === null || value === undefined ? '' : String(value)}
            onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
            className={field}
          >
            {def.none !== undefined || value === null || value === undefined ? (
              <option value="">{def.none ?? '–'}</option>
            ) : null}
            {Array.from({ length: Math.min(def.max, 20) + 1 }, (_, i) => i)
              .filter((i) => def.key !== 'max_tasks' || i > 0)
              .map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
          </select>,
        )}
      </li>
    );
  }
  if (def.kind === 'list') {
    const list = Array.isArray(value) ? (value as string[]) : [];
    return (
      <li className="flex flex-col gap-1.5 px-4 py-2">
        {head(null)}
        <textarea
          data-edit-tracked
          aria-label={def.label}
          value={list.join('\n')}
          rows={Math.max(2, list.length + 1)}
          onChange={(e) =>
            onChange(
              e.target.value
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean),
            )
          }
          placeholder="checkout flow&#10;Cyrillic input"
          className="w-full rounded-md border border-bd bg-s1 px-2.5 py-1.5 text-[12px] text-tx"
        />
        {def.hint ? <span className="text-[11px] text-tx3">{def.hint}</span> : null}
      </li>
    );
  }
  const list = Array.isArray(value) ? (value as string[]) : [];
  return (
    <li className="flex flex-col gap-2 px-4 py-2">
      {head(null)}
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 max-md:grid-cols-1" role="group" aria-label="Not allowed">
        {FORBIDDABLE.map(([k, label]) => (
          <label key={k} className="flex items-start gap-1.5 text-[12px] max-md:min-h-11 max-md:items-center">
            <input
              type="checkbox"
              className="mt-0.5 shrink-0 max-md:mt-0"
              checked={list.includes(k)}
              onChange={(e) => onChange(e.target.checked ? [...list, k] : list.filter((x) => x !== k))}
            />
            {/* The pill wraps under the label when the column is narrow, never over the next column. */}
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span>{label}</span>
              {RUNTIME_FORBIDS.has(k) ? (
                // A grey pill, not a bare word (VM-733, DESIGN §4 PromptOption).
                <span className="shrink-0 whitespace-nowrap" title="Also enforced in the run container">
                  <Pill tone="tx3">enforced by runtime</Pill>
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
    </li>
  );
}

function Versions({
  versions,
  current,
  loading,
  error,
  onRevert,
  reverting,
}: {
  versions: readonly BuilderVersion[];
  current: Draft;
  loading: boolean;
  error: string | null;
  onRevert: (v: BuilderVersion) => void;
  reverting: boolean;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<BuilderVersion | null>(null);
  return (
    <Card>
      <CardHeader title="Versions" right={<span className="font-mono">{versions.length || ''}</span>} />
      {versions.length > 0 ? (
        <p className="px-4 pt-2 text-[11px] text-tx3">
          Numbered like config versions: saving other settings counts too, so gaps are normal.
        </p>
      ) : null}
      {error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{error}</ErrorLine>
      ) : loading ? (
        <Note>Loading…</Note>
      ) : versions.length === 0 ? (
        <Note>No saved builder options yet — the defaults apply.</Note>
      ) : (
        <ul className="divide-y divide-bd" aria-label="Prompt builder versions">
          {versions.map((v, i) => {
            const vsNow = diffBuilder(current, v.builder);
            return (
              <li key={`${v.version}-${v.at}`} className="flex flex-col gap-1.5 px-4 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px]">
                  <span className="font-mono font-semibold">{`v${v.version}`}</span>
                  {i === 0 ? <Pill tone="green">current</Pill> : null}
                  <span className="min-w-0 truncate text-tx3">{`${v.actor} · ${ago(v.at)} · ${changeCount(v.changes.length)}`}</span>
                  <span className="flex-1" />
                  <Button onClick={() => setOpen(open === v.version ? null : v.version)}>
                    {open === v.version ? 'Hide' : 'Diff'}
                  </Button>
                  {i > 0 ? (
                    <Button onClick={() => setConfirm(v)} disabled={reverting || vsNow.length === 0}>
                      Revert
                    </Button>
                  ) : null}
                </div>
                {open === v.version ? (
                  <ul className="flex flex-col gap-0.5 font-mono text-[11px]" aria-label={`Changes in v${v.version}`}>
                    {v.changes.length === 0 ? (
                      <li className="text-tx3">no builder options (defaults and lower layers)</li>
                    ) : null}
                    {v.changes.map((c) => (
                      <li key={c.path} className="[overflow-wrap:anywhere]">
                        <span className="text-tx2">{c.path}</span>{' '}
                        <span className="text-red line-through">{show(c.from)}</span> →{' '}
                        <span className="text-green">{show(c.to)}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {confirm ? (
        <Dialog
          title={`Revert to v${confirm.version}?`}
          onClose={() => setConfirm(null)}
          actions={
            <>
              <Button onClick={() => setConfirm(null)}>Cancel</Button>
              <Button
                kind="primary"
                disabled={reverting}
                onClick={() => {
                  onRevert(confirm);
                  setConfirm(null);
                }}
              >
                Revert
              </Button>
            </>
          }
        >
          {`The builder options of v${confirm.version} are saved as a new version (${changeCount(
            diffBuilder(current, confirm.builder).length,
          )} to the current options). Unsaved edits are replaced.`}
        </Dialog>
      ) : null}
    </Card>
  );
}
