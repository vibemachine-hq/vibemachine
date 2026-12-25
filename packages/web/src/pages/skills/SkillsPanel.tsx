/**
 * Settings › Skills (task 148, SPEC §13.2, DESIGN `Skills`: `SkillItem` list + `SplitEditor`). Global settings show
 * the built-ins and global skills; Project › Settings › Skills shows what the project resolves (its overrides win).
 * Kind chips (All, Built-in, Custom, Overrides) filter the list; the editor shows the rendered preview or the raw
 * SKILL.md (frontmatter keys in orange) at full width (Preview | File, VM-2792), extra-file chips, "Enabled for" checkboxes per session mode (config
 * `skills.<mode>` of this layer) and the context cost. Built-ins are read-only: "Override" copies one into this scope.
 * Where the list and the skill do not fit side by side, they are two views: a tap opens the skill, Back returns.
 * An override offers Diff vs built-in and Reset to built-in; every save is a version (History, revert there).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GLOBAL_CONTROLLER_SKILLS, type ConfigDocument, type Project, type Skill } from '@vibem/shared';
import { ArrowLeft, Plus, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { lineDiff } from '../../transcript/diff.js';
import { Markdown } from '../../transcript/markdown.js';
import { DiffBlocks } from '../../transcript/Transcript.js';
import { rowsOf } from '../../ui/config.js';
import { rebase } from '../../ui/rebase.js';
import { Chip, EmptyState, Note, Pill, QueryLoadError, QueryRefreshError } from '../../ui/kit.js';
import { Button, DiscardQuestion, Segmented } from '../controls.js';
import {
  contentProblem,
  frontmatterOf,
  renameOf,
  KIND_TONE,
  NEW_SKILL,
  SKILL_MODES,
  skillKind,
  skillsListKey,
  tokensOf,
  toggledName,
  type SkillKind,
  type SkillMode,
  type SkillRow,
} from './model.js';
import { rovingTabIndex } from '../../ui/ariaKeys.js';
import { dropSentTabDraft, readTabJson, useTabDraft, writeTabDraft } from '../../ui/drafts.js';
import { useBackCloses } from '../../ui/backClose.js';
import { useMediaQuery } from '../../ui/media.js';
import { latestError } from '../../lib/latestError.js';

/** Below Tailwind's `lg` the list and the skill are two views (the `max-lg:` classes here). */
const ONE_VIEW_QUERY = '(max-width: 1023px)';

/** What the editor shows of SKILL.md. */
type SkillView = 'preview' | 'file';

type KindFilter = 'all' | SkillKind;
const FILTERS: { key: KindFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'built-in', label: 'Built-in' },
  { key: 'custom', label: 'Custom' },
  { key: 'override', label: 'Overrides' },
];

const area =
  'block w-full min-w-0 resize-y rounded-none border-0 bg-s2 px-3.5 py-3 font-mono text-[12px] leading-[1.6] text-tx outline-none! focus-visible:ring-2 focus-visible:ring-ac focus-visible:ring-inset disabled:text-tx2';

function useSkills(project: Project | null) {
  return useQuery({
    queryKey: skillsListKey(project?.id ?? null),
    queryFn: async () =>
      project
        ? ((await api.ops.listProjectSkills({ params: { id: project.id }, query: { limit: 200 } as never }))
            .items as SkillRow[])
        : winners((await api.ops.listSkills({ query: { limit: 200 } as never })).items as SkillRow[]),
  });
}

/** The global view lists what resolves: a global override hides the built-in of its name (like the project view). */
export function winners(rows: SkillRow[]): SkillRow[] {
  // `GET /skills` also returns projects' own skills for the owner: they belong to their project's view (task 451).
  const own = rows.filter((r) => r.scope !== 'project');
  const custom = new Set(own.filter((r) => r.scope !== 'builtin').map((r) => r.name));
  return own.filter((r) => r.scope !== 'builtin' || !custom.has(r.name));
}

export function SkillsPanel({
  project,
  doc,
  configKey,
}: {
  project: Project | null;
  doc: ConfigDocument | undefined;
  configKey: readonly unknown[];
}) {
  const qc = useQueryClient();
  const list = useSkills(project);
  const skills = useMemo(() => list.data ?? [], [list.data]);
  const [filter, setFilter] = useState<KindFilter>('all');
  // Unsaved text outlives the section (VM-2685): coming back opens its skill again.
  const draftScope = skillDraftScope(project);
  const [selected, setSelected] = useState<string | 'new' | null>(() => {
    const kept = readTabJson<KeptSkill>(draftScope);
    return kept ? (kept.id ?? 'new') : null;
  });
  // A skill opens on its preview; writing (a new skill, a fresh override, kept text) opens the file.
  const [view, setView] = useState<SkillView>(selected === null ? 'preview' : 'file');
  const open = (id: string | 'new' | null, as: SkillView) => {
    setSelected(id);
    setView(as);
  };
  // Another skill replaces the editor: unsaved text is asked about first (VM-2585).
  const [unsaved, setUnsaved] = useState(false);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const leave = (go: () => void) => (unsaved ? setLeaving(() => go) : go());
  const shown = skills.filter((s) => filter === 'all' || skillKind(s) === filter);
  const current = selected === 'new' ? null : (skills.find((s) => s.id === selected) ?? shown[0] ?? null);
  // One view at a time on narrow screens: the opened skill, else the list.
  const opened = selected === 'new' || skills.some((s) => s.id === selected);
  const toList = () => leave(() => open(null, 'preview'));
  const oneView = useMediaQuery(ONE_VIEW_QUERY) && opened;
  useBackCloses(oneView, toList);
  const box = useRef<HTMLDivElement>(null);
  const listTop = useRef(0);
  const lastOpened = useRef<string | null>(null);
  useLayoutEffect(() => {
    // The tapped row or Back button is gone: focus and scroll go where the reader is now.
    const main = document.getElementById('main');
    if (oneView) {
      if (main) main.scrollTop = 0;
      box.current?.querySelector<HTMLElement>('[data-skills-back]')?.focus({ preventScroll: true });
    } else if (lastOpened.current !== null) {
      if (main) main.scrollTop = listTop.current;
      box.current
        ?.querySelector<HTMLElement>(`[data-skill="${CSS.escape(lastOpened.current)}"]`)
        ?.focus({ preventScroll: true });
      lastOpened.current = null;
    }
  }, [oneView]);
  const pick = (id: string | 'new', as: SkillView) =>
    leave(() => {
      listTop.current = document.getElementById('main')?.scrollTop ?? 0;
      lastOpened.current = id;
      open(id, as);
    });
  const rows = rowsOf(doc);
  const enabled = Object.fromEntries(
    SKILL_MODES.map((m) => {
      const row = rows.find((r) => r.path === `skills.${m}`);
      return [m, Array.isArray(row?.value) ? (row.value as string[]) : []];
    }),
  ) as Record<SkillMode, string[]>;
  const setModes = useMutation({
    mutationFn: (v: { mode: SkillMode; names: string[] }) => {
      const body = { skills: { [v.mode]: v.names } } as never;
      return project
        ? api.ops.patchProjectConfig({ params: { id: project.id }, body }, { ifVersion: doc!.version })
        : api.ops.patchConfig({ body }, { ifVersion: doc!.version });
    },
    // Awaited: the control stays locked until the new version is loaded, else the next click sends the old one (VM-2599).
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['skills'] });
      return Promise.all([
        qc.invalidateQueries({ queryKey: configKey }),
        qc.invalidateQueries({ queryKey: ['config'] }),
      ]);
    },
  });
  // The project's name, not its slug (VM-731).
  const scopeLabel = project ? project.name : 'global';
  return (
    <div ref={box} className="flex flex-col gap-3">
      {opened ? (
        <button
          type="button"
          data-skills-back
          onClick={toList}
          className="-ml-2 inline-flex h-8 w-fit items-center gap-1 rounded-md px-2 text-[13px] text-tx2 hover:bg-s2 hover:text-tx max-md:h-11 lg:hidden"
        >
          <ArrowLeft size={14} aria-hidden="true" /> All skills
        </button>
      ) : null}
      <div className={`flex flex-wrap items-center justify-between gap-2 ${opened ? 'max-lg:hidden' : ''}`}>
        <p className="max-w-[72ch] min-w-0 flex-1 text-[13px] text-tx2 max-md:basis-full">
          {project
            ? `The skills ${project.name} gets (project > global > built-in). Overrides and custom skills made here apply to this project only.`
            : 'Built-in and global skills. Runs and controllers get the skills enabled for their mode; each costs its description in every session and its body when used.'}
        </p>
        <Button kind="primary" onClick={() => selected !== 'new' && pick('new', 'file')}>
          <Plus size={14} aria-hidden="true" />
          New skill
        </Button>
      </div>
      <div className={`flex flex-wrap gap-1.5 ${opened ? 'max-lg:hidden' : ''}`} role="group" aria-label="Kind">
        {FILTERS.map((f) => (
          <Chip
            key={f.key}
            active={filter === f.key}
            onClick={() => (selected === null ? leave(() => setFilter(f.key)) : setFilter(f.key))}
            count={
              !list.data
                ? undefined
                : f.key === 'all'
                  ? skills.length
                  : skills.filter((s) => skillKind(s) === f.key).length
            }
          >
            {f.label}
          </Chip>
        ))}
      </div>
      {list.error && !list.data ? (
        <QueryLoadError what="the skills" q={list} />
      ) : (
        <QueryRefreshError what="the skills" q={list} />
      )}
      {list.data && shown.length === 0 && !current && selected !== 'new' ? (
        // A filter with no skills: one full-width empty state with its next action, not a small card beside a
        // missing editor (VM-735).
        <EmptyState wide title={filter === 'custom' ? 'No custom skills yet' : 'No overrides yet'}>
          <p className="mb-3">
            {filter === 'custom'
              ? `A custom skill is your own SKILL.md for ${project ? project.name : 'every project'}; enable it per session mode.`
              : `An override is a copy of a built-in skill that replaces it ${project ? `in ${project.name}` : 'globally'}: open a built-in and choose Override.`}
          </p>
          {filter === 'custom' ? (
            <Button onClick={() => pick('new', 'file')}>
              <Plus size={14} aria-hidden="true" />
              New skill
            </Button>
          ) : (
            <Button onClick={() => setFilter('built-in')}>Show built-in skills</Button>
          )}
        </EmptyState>
      ) : (
        <div className="flex min-w-0 items-start gap-4 max-lg:flex-col">
          <section
            className={`flex w-[260px] shrink-0 flex-col gap-2 max-lg:w-full ${opened ? 'max-lg:hidden' : ''}`}
            aria-label="Skills"
          >
            {!list.data ? (
              list.error ? null : (
                <Note>Loading…</Note>
              )
            ) : shown.length === 0 ? (
              <Note>No skills of this kind.</Note>
            ) : (
              // The whole list on narrow screens, no inner scroller (VM-422: 5 of 11 rows showed, with no cue).
              <ul className="flex flex-col gap-1">
                {shown.map((s) => {
                  const kind = skillKind(s);
                  const modes = SKILL_MODES.filter((m) => enabled[m].includes(s.name));
                  const tokens = s.tokens_always ?? tokensOf(s.content).always;
                  const on = current?.id === s.id && selected !== 'new';
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        data-skill={s.id}
                        aria-current={on ? 'true' : undefined}
                        onClick={() => s.id !== selected && pick(s.id, 'preview')}
                        className={`flex w-full min-w-0 flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-start max-md:min-h-11 ${
                          // On narrow screens nothing is open beside the list.
                          on
                            ? 'border-bd bg-s2 max-lg:border-transparent max-lg:bg-transparent'
                            : 'border-transparent hover:bg-s2'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold">{s.name}</span>
                          <Pill tone={KIND_TONE[kind]}>{kind}</Pill>
                        </span>
                        <span className="truncate font-mono text-[11px] text-tx3">
                          {[
                            s.scope === 'builtin' ? null : `v${s.version}`,
                            modes.length
                              ? modes.join(', ')
                              : GLOBAL_CONTROLLER_SKILLS.includes(s.name)
                                ? 'Controller'
                                : 'not enabled',
                            `~${tokens} tok`,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          {selected === 'new' ? (
            <SkillEditor
              key="new"
              skill={null}
              project={project}
              scopeLabel={scopeLabel}
              enabled={enabled}
              onModes={(mode, names) => setModes.mutate({ mode, names })}
              modesBusy={setModes.isPending || !doc}
              onSelect={setSelected}
              onOpen={open}
              view={view}
              onView={setView}
              alone={opened}
              onUnsaved={setUnsaved}
            />
          ) : current ? (
            <SkillEditor
              key={current.id}
              skill={current}
              overridesGlobal={current.scope === 'project' && (current.shadows ?? []).includes('global')}
              project={project}
              scopeLabel={scopeLabel}
              enabled={enabled}
              onModes={(mode, names) => setModes.mutate({ mode, names })}
              modesBusy={setModes.isPending || !doc}
              onSelect={setSelected}
              onOpen={open}
              view={view}
              onView={setView}
              alone={opened}
              onUnsaved={setUnsaved}
            />
          ) : null}
        </div>
      )}
      {setModes.error ? <Note tone="red">{errorMessage(setModes.error)}</Note> : null}
      {leaving ? (
        <DiscardQuestion
          what={selected === 'new' ? 'the new skill' : `changes to ${current?.name ?? 'the skill'}`}
          onKeep={() => setLeaving(null)}
          onDiscard={() => {
            setLeaving(null);
            writeTabDraft(draftScope, null);
            leaving();
          }}
        />
      ) : null}
    </div>
  );
}

/** Raw SKILL.md with the frontmatter keys in orange (read-only built-ins and the diff view). */
function RawView({ text }: { text: string }) {
  const lines = text.split('\n');
  let fence = 0;
  return (
    <pre className="max-h-[70vh] min-h-[240px] overflow-auto bg-s2 px-3.5 py-3 font-mono text-[12px] leading-[1.6] whitespace-pre-wrap text-tx2">
      {lines.map((l, i) => {
        if (l.trim() === '---' && fence < 2) {
          fence++;
          return <div key={i} className="text-tx3">{`${l}`}</div>;
        }
        const kv = fence === 1 ? /^([A-Za-z_][\w-]*)(:.*)$/.exec(l) : null;
        return kv ? (
          <div key={i}>
            <span className="text-ac">{kv[1]}</span>
            {kv[2]}
          </div>
        ) : (
          <div key={i}>{l || ' '}</div>
        );
      })}
    </pre>
  );
}

const SKILL_FILE = 'SKILL.md';

/** A skill's texts by file name, SKILL.md first. */
const skillFields = (s: SkillRow | null): Record<string, string> => (s ? { [SKILL_FILE]: s.content, ...s.files } : {});

/** The unsaved text of the one skill being edited, as the tab keeps it (`id` null = a new skill). */
interface KeptSkill {
  id: string | null;
  content: string;
  files: Record<string, string>;
  /** The saved texts it was edited on, and the files that changed elsewhere since. */
  base: Record<string, string>;
  replaces: string[];
}

const skillDraftScope = (project: Project | null) => `skill:${project?.id ?? 'global'}`;

function SkillEditor({
  skill,
  project,
  scopeLabel,
  enabled,
  onModes,
  modesBusy,
  onSelect,
  onOpen,
  view,
  onView,
  alone,
  onUnsaved,
  overridesGlobal = false,
}: {
  skill: SkillRow | null;
  project: Project | null;
  scopeLabel: string;
  enabled: Record<SkillMode, string[]>;
  onModes: (mode: SkillMode, names: string[]) => void;
  modesBusy: boolean;
  onSelect: (id: string) => void;
  /** Goes to another skill (or to none) and what it shows first. */
  onOpen: (id: string | null, as: SkillView) => void;
  view: SkillView;
  onView: (v: SkillView) => void;
  /** Opened by the owner: the one view on narrow screens (else the list is). */
  alone: boolean;
  /** Whether the editor holds text that is not saved. */
  onUnsaved: (unsaved: boolean) => void;
  /** A project skill whose name a global skill has too (task 451): it overrides that one. */
  overridesGlobal?: boolean;
}) {
  const qc = useQueryClient();
  const kind = skill ? skillKind(skill) : 'custom';
  // A row of another scope (a built-in, or a global skill seen from a project) is read-only here: override it.
  const editable = !skill || (skill.scope !== 'builtin' && (project ? skill.scope === 'project' : true));
  const draftScope = skillDraftScope(project);
  const [kept] = useState(() => {
    const k = readTabJson<KeptSkill>(draftScope);
    return k && k.id === (skill?.id ?? null) ? k : null;
  });
  const [content, setContent] = useState(kept?.content ?? skill?.content ?? NEW_SKILL);
  const [files, setFiles] = useState<Record<string, string>>({ ...(kept?.files ?? skill?.files ?? {}) });
  const [tab, setTab] = useState<string>(SKILL_FILE);
  const [newFile, setNewFile] = useState<string | null>(null);
  const [diff, setDiff] = useState(false);
  // A new version of the skill (saved elsewhere, or here) keeps the unsaved edits of this editor (VM-2589).
  const base = useRef(kept?.base ?? skillFields(skill));
  const [replaces, setReplaces] = useState<string[]>(kept?.replaces ?? []);
  const show = ({ [SKILL_FILE]: text, ...rest }: Record<string, string>) => {
    setContent(text ?? '');
    setFiles(rest);
    setTab((t) => (t in rest ? t : SKILL_FILE));
  };
  useEffect(() => {
    if (!skill) return;
    const saved = skillFields(skill);
    const { next, clashes } = rebase({ [SKILL_FILE]: content, ...files }, base.current, saved);
    base.current = saved;
    show(next);
    setReplaces((r) => [...new Set([...r, ...clashes])].filter((f) => next[f] !== saved[f]));
  }, [skill]);
  /** The skill being edited stays open, also when the list around it changes. */
  const touched = () => skill && onSelect(skill.id);
  const fm = frontmatterOf(content);
  const tokens = tokensOf(content);
  const dirty = !skill || content !== skill.content || JSON.stringify(files) !== JSON.stringify(skill.files);
  const unsaved = skill ? dirty : content !== NEW_SKILL || Object.keys(files).length > 0;
  useEffect(() => {
    onUnsaved(unsaved);
    return () => onUnsaved(false);
  }, [unsaved, onUnsaved]);
  const keptText = unsaved
    ? JSON.stringify({ id: skill?.id ?? null, content, files, base: skillFields(skill), replaces } satisfies KeptSkill)
    : null;
  useTabDraft(draftScope, keptText);
  const problem = editable ? contentProblem(content) : null;
  const rename = editable ? renameOf(content, skill?.name) : null;
  useEffect(() => setDiff(false), [skill?.id]);
  const builtin = useQuery({
    queryKey: ['skills', 'builtin', skill?.name],
    queryFn: () => api.ops.getSkill({ params: { id: `builtin:${skill!.name}` } }) as Promise<Skill>,
    enabled: diff && !!skill?.overrides_builtin,
  });
  const done = (s?: Skill) => {
    if (s) {
      // In the list at once: the new skill opens without another one showing in between.
      qc.setQueryData<SkillRow[]>(skillsListKey(project?.id ?? null), (l) =>
        l ? [...l.filter((x) => x.name !== s.name), s as SkillRow] : l,
      );
    }
    void qc.invalidateQueries({ queryKey: ['skills'] });
    void qc.invalidateQueries({ queryKey: ['history'] });
    if (s) onOpen(s.id, 'file');
  };
  const create = useMutation({
    mutationFn: (body: { content: string; files: Record<string, string> }) =>
      api.ops.createSkill({ body: { ...body, ...(project ? { project: project.id } : {}) } }) as Promise<Skill>,
    onMutate: () => keptText,
    onSuccess: (s, _body, sent) => {
      dropSentTabDraft(draftScope, sent);
      done(s);
    },
  });
  const save = useMutation({
    mutationFn: (body: { content: string; files: Record<string, string> }) =>
      api.ops.patchSkill({ params: { id: skill!.id }, body }, { ifVersion: skill!.version }),
    onMutate: () => keptText,
    onSuccess: (_s, sent, keptThen) => {
      dropSentTabDraft(draftScope, keptThen);
      base.current = { [SKILL_FILE]: sent.content, ...sent.files }; // the coming version is this editor's own
      setReplaces([]);
      done();
    },
    // Changed elsewhere (409): load that version; the edits stay.
    onError: () => void qc.invalidateQueries({ queryKey: ['skills'] }),
  });
  const remove = useMutation({
    mutationFn: () => api.ops.deleteSkill({ params: { id: skill!.id } }),
    onSuccess: () => {
      writeTabDraft(draftScope, null);
      done();
      onOpen(null, 'preview');
    },
  });
  const busy = create.isPending || save.isPending || remove.isPending;
  const error = latestError(create, save, remove);
  const fileNames = Object.keys(files).sort();
  const editingFile = tab !== 'SKILL.md' && tab in files;
  const text = useRef<HTMLTextAreaElement>(null);
  // Edit gives way to Save, and the text gets the focus.
  const [startEdit, setStartEdit] = useState(false);
  useEffect(() => {
    if (!startEdit) return;
    text.current?.focus();
    setStartEdit(false);
  }, [startEdit]);
  const meta = skill
    ? [
        skill.scope === 'builtin' ? 'shipped with VibeMachine' : skill.scope === 'project' ? scopeLabel : 'global',
        overridesGlobal
          ? `overrides global ${skill.name}`
          : skill.overrides_builtin
            ? `overrides built-in ${skill.name}`
            : null,
        skill.scope === 'builtin' ? null : `v${skill.version}`,
        `~${tokens.always} tok always · ~${tokens.onUse} used`,
      ]
    : [scopeLabel, `~${tokens.always} tok always · ~${tokens.onUse} used`];
  return (
    <section
      className={`flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-bd bg-s1 max-lg:w-full ${alone ? '' : 'max-lg:hidden'}`}
      aria-label={skill ? `Skill ${skill.name}` : 'New skill'}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-bd px-3.5 py-2.5">
        <span className="font-mono text-[13px] font-semibold">{skill?.name ?? (fm?.name || 'new skill')}</span>
        <Pill tone={KIND_TONE[kind]}>{skill ? kind : 'new'}</Pill>
        <span className="min-w-0 basis-full font-mono text-[11px] text-tx3 md:flex-1 md:basis-auto">
          {meta.filter(Boolean).join(' · ')}
        </span>
        <span className="flex flex-wrap gap-1.5">
          {skill && !editable ? (
            // Secondary: New skill is the page's one primary action (VM-735).
            <Button
              disabled={busy}
              onClick={() => create.mutate({ content: skill.content, files: { ...skill.files } })}
              title={`A copy of ${skill.name} in this scope replaces it here`}
            >
              {project ? 'Override in this project' : 'Override globally'}
            </Button>
          ) : null}
          {skill && editable && skill.overrides_builtin ? (
            <Button onClick={() => setDiff((d) => !d)} disabled={busy}>
              {diff ? 'Hide diff' : 'Diff vs built-in'}
            </Button>
          ) : null}
          {skill && editable ? (
            <Button
              kind="danger"
              disabled={busy}
              onClick={() => {
                const what = skill.overrides_builtin
                  ? `Reset ${skill.name} to the built-in? This removes the override.`
                  : `Delete the skill ${skill.name}?`;
                if (window.confirm(what)) remove.mutate();
              }}
            >
              {skill.overrides_builtin ? 'Reset to built-in' : 'Delete'}
            </Button>
          ) : null}
          {skill && editable && !dirty && view === 'preview' && !editingFile ? (
            <Button
              onClick={() => {
                setDiff(false);
                onView('file');
                setStartEdit(true);
              }}
            >
              Edit
            </Button>
          ) : skill && editable ? (
            <Button
              kind="primary"
              disabled={busy || !dirty || !!problem}
              onClick={() => save.mutate({ content, files })}
            >
              {`Save v${skill.version + 1}`}
            </Button>
          ) : null}
          {!skill ? (
            <>
              <Button
                onClick={() => {
                  writeTabDraft(draftScope, null);
                  onOpen(null, 'preview');
                }}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button kind="primary" disabled={busy || !!problem} onClick={() => create.mutate({ content, files })}>
                Create
              </Button>
            </>
          ) : null}
        </span>
      </div>
      {/* Beside Save: it says what saving replaces (VM-2589). */}
      {skill && dirty && replaces.length > 0 ? (
        <div role="status" className="border-b border-bd">
          <Note tone="yellow">
            <span className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 basis-60">
                {`${replaces.join(', ')} changed elsewhere (now v${skill.version}). Your unsaved text is kept; saving it replaces that change.`}
              </span>
              <Button
                disabled={busy}
                onClick={() => {
                  setReplaces([]);
                  show(skillFields(skill));
                }}
              >
                {`Discard mine, show v${skill.version}`}
              </Button>
            </span>
          </Note>
        </div>
      ) : null}
      {/* "Enabled for" sits above the text, so it stays in view however long the skill is (VM-735). */}
      {skill ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-bd px-3.5 py-2">
          <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">
            {`Enabled for · ${scopeLabel}`}
          </span>
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            {SKILL_MODES.map((m) => (
              <label key={m} className="flex min-h-8 items-center gap-1.5 text-[13px] max-md:min-h-11">
                <input
                  type="checkbox"
                  checked={enabled[m].includes(skill.name)}
                  disabled={modesBusy}
                  onChange={(e) => onModes(m, toggledName(enabled[m], skill.name, e.target.checked))}
                  className="size-4 accent-[var(--ac)]"
                />
                {m}
              </label>
            ))}
          </span>
          {skill.scope !== 'builtin' ? (
            <Link
              to={`/activity/history?entity=skill&id=${encodeURIComponent(skill.id)}`}
              className="ml-auto text-[12px] text-blue hover:underline"
            >
              Version history
            </Link>
          ) : null}
        </div>
      ) : (
        <p className="border-b border-bd px-3.5 py-2 text-[12px] text-tx3">
          Enable it for session modes after creating it.
        </p>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1" role="tablist" aria-label="Skill files">
          {['SKILL.md', ...fileNames].map((f, i, all) => (
            <span key={f} className="inline-flex items-center">
              <button
                type="button"
                role="tab"
                aria-selected={tab === f}
                tabIndex={rovingTabIndex(all, i, (x) => x === tab)}
                onClick={() => setTab(f)}
                className={`inline-flex h-6 items-center rounded-full px-2.5 font-mono text-[11px] max-md:h-9 ${
                  tab === f ? 'bg-s3 font-semibold text-tx' : 'text-tx3 hover:bg-s2'
                }`}
              >
                {f}
              </button>
              {editable && f !== 'SKILL.md' && tab === f ? (
                <button
                  type="button"
                  aria-label={`Remove ${f}`}
                  onClick={() => {
                    const { [f]: _gone, ...rest } = files;
                    touched();
                    setFiles(rest);
                    setTab('SKILL.md');
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-full text-tx3 hover:bg-s2 hover:text-red max-md:size-9"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </span>
          ))}
          {editable ? (
            newFile === null ? (
              <button
                type="button"
                onClick={() => setNewFile('')}
                className="inline-flex h-6 items-center rounded-full px-2.5 text-[11px] text-tx3 hover:bg-s2 max-md:h-9"
              >
                + file
              </button>
            ) : (
              <form
                className="inline-flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const path = newFile.trim();
                  if (!path || path === 'SKILL.md' || path in files) return;
                  touched();
                  setFiles({ ...files, [path]: '' });
                  setTab(path);
                  setNewFile(null);
                }}
              >
                <input
                  aria-label="New file path"
                  autoFocus
                  value={newFile}
                  placeholder="reference/notes.md"
                  onChange={(e) => setNewFile(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && setNewFile(null)}
                  className="h-7 w-44 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] max-md:h-9"
                />
                <Button type="submit" disabled={!newFile.trim()}>
                  Add
                </Button>
              </form>
            )
          ) : null}
        </div>
        {/* An extra file has no preview, and the diff is a view of its own. */}
        {editingFile || (diff && skill?.overrides_builtin) ? null : (
          <Segmented<SkillView>
            label="View"
            value={view}
            options={['preview', 'file']}
            labels={{ preview: 'Preview', file: 'File' }}
            onChange={onView}
          />
        )}
      </div>
      {diff && skill?.overrides_builtin ? (
        <div className="border-t border-bd p-3.5">
          {builtin.error ? (
            <QueryLoadError what="the built-in skill" q={builtin} />
          ) : !builtin.data ? (
            <Note>Loading the built-in…</Note>
          ) : builtin.data.content === content ? (
            <Note>
              {Object.keys(files).length
                ? 'SKILL.md is the same as the built-in; only the extra files differ.'
                : 'Same text as the built-in.'}
            </Note>
          ) : (
            <DiffBlocks
              wrap
              files={[
                (() => {
                  const lines = lineDiff(builtin.data.content, content);
                  return {
                    path: `${scopeLabel}/SKILL.md`, // `.md` last: shown as plain text
                    status: 'M' as const,
                    lines,
                    add: lines.filter((l) => l.k === 'add').length,
                    del: lines.filter((l) => l.k === 'del').length,
                  };
                })(),
              ]}
            />
          )}
        </div>
      ) : (
        <div className="min-w-0 border-t border-bd">
          {editingFile ? (
            <>
              <p className="px-3.5 py-2 text-[12px] text-tx3">
                Extra files are copied next to SKILL.md; reference them from it by path.
              </p>
              <textarea
                aria-label={`File ${tab}`}
                data-edit-tracked
                value={files[tab]}
                disabled={!editable}
                rows={Math.min(28, Math.max(12, files[tab]!.split('\n').length + 1))}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                onChange={(e) => {
                  touched();
                  setFiles({ ...files, [tab]: e.target.value });
                }}
                className={area}
              />
            </>
          ) : view === 'preview' ? (
            <article aria-label="Preview" className="flex min-w-0 flex-col gap-2 px-4 py-3">
              {fm ? (
                <>
                  <p className="text-[12px] text-tx2">
                    <span className="text-tx3">Description: </span>
                    {fm.description || <span className="text-red">missing</span>}
                  </p>
                  <Markdown text={fm.body} className="min-w-0 text-[13px]" />
                </>
              ) : (
                <p className="text-[12px] text-red">No frontmatter block.</p>
              )}
            </article>
          ) : editable ? (
            <textarea
              ref={text}
              aria-label="SKILL.md"
              data-edit-tracked
              value={content}
              rows={Math.min(28, Math.max(12, content.split('\n').length + 1))}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              onChange={(e) => {
                touched();
                setContent(e.target.value);
              }}
              className={area}
            />
          ) : (
            <RawView text={content} />
          )}
        </div>
      )}
      {problem && dirty ? (
        <Note tone="yellow">{problem}</Note>
      ) : rename ? (
        <Note>
          {`Saving renames ${rename.from} to ${rename.to}: modes that enable ${rename.from} follow, and the old name keeps working in the CLI.`}
        </Note>
      ) : null}
      {error ? <Note tone="red">{errorMessage(error)}</Note> : null}
    </section>
  );
}
