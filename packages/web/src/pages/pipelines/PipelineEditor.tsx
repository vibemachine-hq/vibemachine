/**
 * Pipeline editor (task VM-990, SPEC §17.45.7): general settings with the owner-only approval and runs_may_run
 * switches, triggers, the steps (drag or ↑/↓ to reorder; a target picker from nodes and integrations, a command
 * editor, env, timeout, retries, on failure) and rollback steps, variables and secrets (picked by name from the vault,
 * never a value), input builds (VM-3142) and rules (conditions, concurrency, windows, loop guard), the last two folded to one line (VM-2783);
 * or the whole definition as YAML. The draft is held by the caller; this component only edits it.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import {
  CI_CONCLUSIONS,
  PIPELINE_BUILDS_MAX,
  type Integration,
  type Node,
  type PipelineStep,
  type PipelineTarget,
  type PipelineTrigger,
  type RunStats,
  type Secret,
} from '@vibem/shared';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical, Plus, Trash2 } from 'lucide-react';
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { api, errorMessage } from '../../lib/api.js';
import { readSecrets } from '../../lib/secrets.js';
import { usePointerDrag } from '../../ui/dnd.js';
import { CommandLine } from '../../ui/CommandLine.js';
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { LoadError, Pill } from '../../ui/kit.js';
import { AREA, Button, INPUT, Segmented, Toggle } from '../controls.js';
import {
  COMMAND_KINDS,
  GIT_ACTION_FIELDS,
  GIT_ACTION_LABELS,
  PROJECT_KINDS,
  TARGET_KINDS,
  TARGET_LABELS,
  TRIGGER_LABELS,
  TRIGGER_TYPES,
  agentCostText,
  agentInputChoices,
  typicalUsage,
  conditionsText,
  draftFromDoc,
  gitActionPatch,
  headersText,
  lineProblems,
  linesProblem,
  linesText,
  kvText,
  yamlErrorParts,
  moveItem,
  newStep,
  newTrigger,
  bodyHelp,
  buildVars,
  buildsText,
  bodyText,
  parseBody,
  parseConditions,
  parseHeaders,
  parseKv,
  parseList,
  rulesText,
  stepSummary,
  targetEntity,
  targetKind,
  targetSettings,
  varsText,
  withTargetKind,
  yamlDoc,
  type Draft,
  type TargetEntity,
  type TargetKind,
  type TriggerType,
} from './model.js';
import { ExpertOnly } from '../../ui/simple.js';
import { describeCron } from '../../ui/cronText.js';
import { useProjectMap } from '../../ui/projects.js';
import { buildName } from '../builds/buildModel.js';
import { useProjectBuilds } from '../builds/buildQueries.js';

const SELECT = `${INPUT} pr-7`;
const MONO_AREA = `${AREA} font-mono text-[12px]`;
/** A field a failed save named (VM-1820): red border; `aria-invalid` marks it. */
const BAD = 'aria-[invalid=true]:border-red';

/** The fields the last failed save named, by schema path (`name`, `steps.0.target.ssh.host`; VM-1820). */
const InvalidPaths = createContext<ReadonlySet<string>>(new Set());
/** The schema path of the step a form belongs to (`steps.0`, `rollback_steps.1`). */
const StepPath = createContext('');
/** `aria-invalid` for a field path: true when the last save named it, else absent. */
function useInvalid(): (path: string) => true | undefined {
  const paths = useContext(InvalidPaths);
  return (path) => (paths.has(path) ? true : undefined);
}
/** The definition is only looked at (its project is in the trash): folds and steps open, nothing can be changed. */
const ReadOnly = createContext(false);

/** Fields that cannot be changed while the editor is read-only; what opens a step or a section stays outside of it. */
function Fields({ children }: { children: ReactNode }) {
  if (!useContext(ReadOnly)) return children;
  return (
    // No examples: in a field that is off they read like stored values.
    <fieldset disabled className="contents [&_::placeholder]:text-transparent">
      {children}
    </fieldset>
  );
}

/** A button that changes the definition: not there while the editor is read-only. */
function EditButton(props: ComponentProps<typeof Button>) {
  return useContext(ReadOnly) ? null : <Button {...props} />;
}

/** A narrow input (numbers, times): the shared look without its full width. */
const NARROW = INPUT.replace('w-full ', '');

/** Pickers' data: nodes, integrations and vault secrets (names only). */
type PickerRead = Pick<UseQueryResult<unknown>, 'data' | 'error' | 'isFetching' | 'refetch'>;

/**
 * What the editor's parts show of a read, taken while the hook renders: TanStack re-renders the hook's component only
 * for the fields it read there, so an error first read inside a folded section would never arrive (VM-2628).
 */
export const pickerRead = ({ data, error, isFetching, refetch }: PickerRead): PickerRead => ({
  data,
  error,
  isFetching,
  refetch,
});

/** The help under a picker whose list could not be read; undefined when it was, or is still loading. */
const unreadHelp = (what: string, read: PickerRead) =>
  read.error && read.data === undefined ? `Could not load ${what}: ${errorMessage(read.error)}` : undefined;

export function usePickers() {
  const nodes = useQuery({
    queryKey: ['pipelines', 'pickers', 'nodes'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 30_000,
  });
  const integrations = useQuery({
    queryKey: ['pipelines', 'pickers', 'integrations'],
    queryFn: async () => (await api.ops.listIntegrations({ query: { limit: 200 } as never })).items as Integration[],
    staleTime: 30_000,
  });
  const secrets = useQuery({
    queryKey: ['pipelines', 'pickers', 'secrets'],
    queryFn: readSecrets,
    staleTime: 30_000,
  });
  return {
    nodes: nodes.data ?? [],
    integrations: integrations.data ?? [],
    secrets: secrets.data ?? [],
    /** Behind each list: an empty one that is not read does not say there is none (VM-2628). */
    reads: {
      nodes: pickerRead(nodes),
      integrations: pickerRead(integrations),
      secrets: pickerRead(secrets),
    },
  };
}
type Pickers = ReturnType<typeof usePickers>;

/** What a typical run of `mode` used in the project over the last 30 days (VM-1192); null without runs. */
function useTypicalUsage(projectId: string | null, mode: string | null) {
  const q = useQuery({
    queryKey: ['pipelines', 'typical-usage', projectId, mode],
    queryFn: async () => {
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const stats = (await api.ops.getRunStats({
        query: { project: projectId!, mode: mode!, group_by: 'mode', since } as never,
      })) as RunStats;
      return typicalUsage(mode!, stats.groups[0]);
    },
    enabled: projectId !== null && mode !== null,
    staleTime: 60_000,
  });
  return q.data ?? null;
}

/** Secret names a pipeline may use: global (no project list) ones and those allowed for its project. */
export function usableSecrets(secrets: readonly Secret[], projectId: string | null): string[] {
  return secrets
    .filter((s) => (projectId ? s.project_ids.length === 0 || s.project_ids.includes(projectId) : true))
    .map((s) => s.name)
    .sort();
}

export function PipelineEditor({
  draft,
  onChange,
  projectId,
  pipelineId = null,
  onInvalid,
  initialYaml = null,
  invalid,
  switchSlot,
  readOnly = false,
}: {
  draft: Draft;
  onChange: (d: Draft) => void;
  projectId: string | null;
  /** The stored pipeline's id (the webhook trigger's address); null for a new one. */
  pipelineId?: string | null;
  /** The YAML view's text while it does not parse (Save waits for it), else null. */
  onInvalid?: (text: string | null) => void;
  /** Such text from a kept draft: the editor opens on it (VM-2685). */
  initialYaml?: string | null;
  /** The fields the last failed save named (VM-1820): marked, and their steps opened. */
  invalid?: ReadonlySet<string>;
  /** Where the Form | YAML switch goes: the page's row of views (VM-2783; null until it is there). Else above the form. */
  switchSlot?: HTMLElement | null;
  /** Only to look at: `onChange` is never called. */
  readOnly?: boolean;
}) {
  const [view, setView] = useState<'form' | 'yaml'>(initialYaml === null ? 'form' : 'yaml');
  const [yamlText, setYamlText] = useState<string | null>(initialYaml);
  const [yamlError, setYamlError] = useState<string | null>(null);
  const pickers = usePickers();
  const secretList = usableSecrets(pickers.secrets, projectId);
  const listId = useId();
  const global = projectId === null;
  // The drafts the YAML text was written from or parsed to (each one: typing is faster than rendering). Any other draft
  // (Discard, a save, a newer version) writes the text again (VM-2581).
  const yamlDrafts = useRef(new WeakSet<Draft>(initialYaml === null ? [] : [draft]));
  const showYaml = async (d: Draft) => {
    yamlDrafts.current.add(d);
    const { stringify } = await import('yaml');
    setYamlText(stringify(yamlDoc(d), { lineWidth: 0 }));
    setYamlError(null);
    onInvalid?.(null);
  };
  const refreshYaml = useEffectEvent((d: Draft) => {
    if (view === 'yaml' && !yamlDrafts.current.has(d)) void showYaml(d);
  });
  useEffect(() => refreshYaml(draft), [draft]);
  // Leaving the YAML view parses it into the draft; a parse error keeps it open with the message.
  const switchTo = async (next: 'form' | 'yaml') => {
    if (next === 'yaml') {
      // The YAML could not hold a line the form cannot read: it is fixed first (the page lists it, VM-2580).
      if (lineProblems(draft).length) return;
      await showYaml(draft);
      setView('yaml');
      return;
    }
    if (!readOnly && yamlText !== null && !(await applyYaml(yamlText))) return;
    setView('form');
  };
  const applyYaml = async (text: string): Promise<boolean> => {
    try {
      const { parse } = await import('yaml');
      const next = draftFromDoc(parse(text), global);
      yamlDrafts.current.add(next);
      onChange(next);
      setYamlError(null);
      onInvalid?.(null);
      return true;
    } catch (e) {
      // The parser's own message: its code frame ends in a caret line (errorMessage would add a period to it).
      setYamlError(e instanceof Error ? e.message : errorMessage(e));
      onInvalid?.(text);
      return false;
    }
  };
  // Text from a kept draft: parsed once for its message.
  const checkKept = useEffectEvent(() => {
    if (initialYaml !== null) void applyYaml(initialYaml);
  });
  useEffect(() => checkKept(), []);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => onChange({ ...draft, [k]: v });
  const paths = invalid ?? NO_PATHS;
  const viewSwitch = (
    <Segmented
      label="Editor view"
      value={view}
      options={['form', 'yaml'] as const}
      labels={{ form: 'Form', yaml: 'YAML' }}
      onChange={(v) => void switchTo(v)}
    />
  );
  return (
    <ReadOnly.Provider value={readOnly}>
      <InvalidPaths.Provider value={paths}>
        <div className="flex min-w-0 flex-col gap-4">
          <datalist id={listId}>
            {secretList.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          {switchSlot === undefined ? viewSwitch : switchSlot ? createPortal(viewSwitch, switchSlot) : null}
          {view === 'yaml' ? (
            <section aria-label="YAML" className="flex min-w-0 flex-col gap-2">
              <p className="text-[12px] text-tx3">
                The whole definition
                <ExpertOnly>
                  , as <code className="font-mono">vibem pipeline add -f</code> reads it
                </ExpertOnly>
                .{readOnly ? null : ' Edits apply when you switch back to the form or save.'}
              </p>
              <textarea
                aria-label="Pipeline YAML"
                spellCheck={false}
                readOnly={readOnly}
                value={yamlText ?? ''}
                onChange={(e) => {
                  setYamlText(e.target.value);
                  void applyYaml(e.target.value);
                }}
                rows={Math.min(40, Math.max(12, (yamlText ?? '').split('\n').length + 2))}
                className={MONO_AREA}
              />
              {yamlError ? <YamlError message={yamlError} /> : null}
            </section>
          ) : (
            <>
              <Section title="General">
                <Fields>
                  <Row label="Name">
                    <input
                      aria-label="Name"
                      aria-invalid={paths.has('name') || undefined}
                      value={draft.name}
                      onChange={(e) => set('name', e.target.value)}
                      placeholder="deploy-web"
                      className={`${INPUT} ${BAD} font-mono`}
                    />
                  </Row>
                  <Row label="Description">
                    <textarea
                      aria-label="Description"
                      aria-invalid={paths.has('description') || undefined}
                      value={draft.description}
                      onChange={(e) => set('description', e.target.value)}
                      rows={2}
                      placeholder="What it does and when"
                      className={`${AREA} ${BAD}`}
                    />
                  </Row>
                  <Switch
                    label="Enabled"
                    on={draft.enabled}
                    onChange={(v) => set('enabled', v)}
                    help="Off: nothing starts it: no trigger, no Run, no Rerun."
                  />
                  <Switch
                    label="Approval"
                    on={draft.approval}
                    onChange={(v) => set('approval', v)}
                    help="Triggered runs and runs started by others wait for your approval in the inbox; your own Run counts as approval. Only the owner can turn it off."
                  />
                  {global ? null : (
                    <Switch
                      label="Runs may run it"
                      on={draft.runs_may_run}
                      onChange={(v) => set('runs_may_run', v)}
                      help="Agent runs of the project may start it manually. Only the owner can turn it on."
                    />
                  )}
                </Fields>
              </Section>
              <TriggersSection
                triggers={draft.triggers}
                onChange={(t) => set('triggers', t)}
                secretsList={listId}
                global={global}
                pipelineId={pipelineId}
              />
              <StepsSection
                title="Steps"
                zone="main"
                steps={draft.steps}
                onChange={(s) => set('steps', s)}
                pickers={pickers}
                listId={listId}
                global={global}
                projectId={projectId}
                vars={draft.vars}
                before={[]}
                noRollback={draft.rollback_steps.length === 0}
              />
              <StepsSection
                title="Rollback steps"
                zone="rollback"
                help="Run after a step that fails with “on failure: rollback”."
                steps={draft.rollback_steps}
                onChange={(s) => set('rollback_steps', s)}
                pickers={pickers}
                listId={listId}
                global={global}
                projectId={projectId}
                vars={draft.vars}
                before={draft.steps}
              />
              <FoldSection
                title="Variables and secrets"
                summary={varsText(draft)}
                startOpen={varsText(draft) !== 'none'}
                force={linesProblem(draft.vars) !== null || named(paths, ['vars', 'secrets'])}
              >
                <Row
                  label="Variables"
                  help={
                    'KEY=value per line; steps get them as environment variables. Several lines: KEY="first\\nsecond".'
                  }
                >
                  <TextLines
                    label="Variables"
                    value={linesText(draft.vars, kvText)}
                    problem={linesProblem(draft.vars)}
                    onChange={(t) => set('vars', parseKv(t))}
                    placeholder={'APP_URL=https://app.example.com'}
                  />
                </Row>
                <Row label="Secrets" help="A vault secret by name, as an environment variable. Values never show here.">
                  <SecretRefs
                    refs={draft.secrets}
                    onChange={(s) => set('secrets', s)}
                    listId={listId}
                    empty={secretList.length === 0}
                    read={pickers.reads.secrets}
                  />
                </Row>
              </FoldSection>
              {projectId ? (
                <FoldSection
                  title="Input builds"
                  summary={buildsText(draft.builds)}
                  startOpen={draft.builds.length > 0}
                  force={named(paths, ['builds'])}
                >
                  <BuildInputs builds={draft.builds} onChange={(b) => set('builds', b)} projectId={projectId} />
                </FoldSection>
              ) : null}
              <RulesSection rules={draft.rules} onChange={(r) => set('rules', r)} />
            </>
          )}
        </div>
      </InvalidPaths.Provider>
    </ReadOnly.Provider>
  );
}

const NO_PATHS: ReadonlySet<string> = new Set();

function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-bd bg-s1 px-4 py-3 max-md:px-3"
    >
      <header>
        <h3 className="text-[14px] font-[650]">{title}</h3>
        {help ? <p className="text-[12px] text-tx3">{help}</p> : null}
      </header>
      {children}
    </section>
  );
}

/** Whether a failed save named one of these fields of the definition, or something in them. */
function named(paths: ReadonlySet<string>, fields: readonly string[]): boolean {
  return [...paths].some((p) => fields.includes(p.split('.')[0]!));
}

/** A section that is one line (`Rules: queue, at most 10 per hour`) until it is opened (VM-2783). */
function FoldSection({
  title,
  summary,
  startOpen = false,
  force,
  children,
}: {
  title: string;
  summary: string;
  startOpen?: boolean;
  /** Something in it needs a fix: it opens, and stays open once that is fixed. */
  force: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen || force);
  if (force && !open) setOpen(true);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-bd bg-s1 px-4 py-3 max-md:px-3 max-md:py-1.5"
    >
      <h3 className="min-w-0 text-[14px]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full min-w-0 items-center gap-1.5 text-start max-md:min-h-11"
        >
          <Icon size={14} aria-hidden="true" className="shrink-0 text-tx3" />
          <span className="min-w-0">
            <span className="font-[650]">{open ? title : `${title}:`}</span>
            {open ? null : <span className="text-[13px] text-tx2">{` ${summary}`}</span>}
          </span>
        </button>
      </h3>
      {open ? <Fields>{children}</Fields> : null}
    </section>
  );
}

function Row({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[140px_minmax(0,1fr)] items-start gap-3 text-[13px] max-md:grid-cols-1 max-md:gap-1">
      <span className="pt-2 text-tx2 max-md:pt-0">{label}</span>
      <div className="flex min-w-0 flex-col gap-1">
        {children}
        {help ? <span className="text-[12px] text-tx3">{help}</span> : null}
      </div>
    </div>
  );
}

function Switch({
  label,
  on,
  onChange,
  help,
}: {
  label: string;
  on: boolean;
  onChange: (v: boolean) => void;
  help: string;
}) {
  return (
    <div className="flex min-w-0 items-start gap-3 text-[13px]">
      <Toggle on={on} label={label} onChange={onChange} />
      <div className="min-w-0 pt-1.5 max-md:pt-3">
        <span className="font-medium">{label}</span>
        <p className="text-[12px] text-tx3">{help}</p>
      </div>
    </div>
  );
}

/** A textarea of lines, parsed by the caller on every change; `problem` names the line that cannot be read (VM-2580). */
function TextLines({
  label,
  value,
  onChange,
  problem = null,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  problem?: string | null;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <>
      <textarea
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? id : undefined}
        value={value}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        rows={Math.max(2, value.split('\n').length)}
        placeholder={placeholder}
        className={`${MONO_AREA} ${BAD}`}
      />
      {problem ? (
        <p id={id} className="text-[12px] break-words text-red">
          {problem}
        </p>
      ) : null}
    </>
  );
}

/** A text input that edits a list (`a, b`) and keeps what is typed. */
function ListInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: readonly string[] | undefined;
  onChange: (v: string[]) => void;
  placeholder?: string;
}) {
  const joined = (value ?? []).join(', ');
  const [text, setText] = useState(joined);
  useEffect(() => {
    if (parseList(text).join(', ') !== joined) setText(joined);
    // Only an outside change resets the text.
  }, [joined]);
  return (
    <input
      aria-label={label}
      value={text}
      placeholder={placeholder}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseList(e.target.value));
      }}
      className={`${INPUT} font-mono`}
    />
  );
}

function SecretRefs({
  refs,
  onChange,
  listId,
  empty,
  read,
}: {
  refs: Draft['secrets'];
  onChange: (r: Draft['secrets']) => void;
  listId: string;
  empty: boolean;
  read: PickerRead;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {refs.map((r, i) => (
        <div key={i} className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
          <input
            aria-label={`Secret ${i + 1} variable`}
            value={r.env}
            placeholder="DEPLOY_KEY"
            onChange={(e) => onChange(refs.map((x, j) => (j === i ? { ...x, env: e.target.value } : x)))}
            className={`${INPUT} font-mono md:w-48`}
          />
          <span className="text-tx3">←</span>
          <input
            aria-label={`Secret ${i + 1} name`}
            list={listId}
            value={r.secret}
            placeholder="vault secret"
            onChange={(e) => onChange(refs.map((x, j) => (j === i ? { ...x, secret: e.target.value } : x)))}
            className={`${INPUT} min-w-0 flex-1 font-mono`}
          />
          <EditButton
            square
            label={`Remove secret ${r.env || i + 1}`}
            onClick={() => onChange(refs.filter((_, j) => j !== i))}
          >
            <Trash2 size={13} aria-hidden="true" />
          </EditButton>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <EditButton label="Add secret" onClick={() => onChange([...refs, { env: '', secret: '' }])}>
          <Plus size={13} aria-hidden="true" /> Secret
        </EditButton>
        {empty && read.data !== undefined ? (
          <span className="text-[12px] text-tx3">
            No secret is usable here yet (<EntityLink to={{ kind: 'secret' }}>Settings › Secrets</EntityLink>).
          </span>
        ) : null}
      </div>
      {read.error && read.data === undefined ? (
        <LoadError
          what="the vault secrets"
          error={read.error}
          retrying={read.isFetching}
          onRetry={() => void read.refetch()}
        />
      ) : null}
    </div>
  );
}

/** The recommended builds a run takes (VM-3142): the package, its channel and the name the steps know it by. */
function BuildInputs({
  builds,
  onChange,
  projectId,
}: {
  builds: Draft['builds'];
  onChange: (b: Draft['builds']) => void;
  projectId: string;
}) {
  const bad = useInvalid();
  const id = useId();
  const q = useProjectBuilds(projectId);
  const slug = useProjectMap().get(projectId)?.slug;
  const recorded = q.data ?? [];
  const packages = [...new Set(recorded.map((b) => b.package))].sort();
  const edit = (i: number, part: Partial<Draft['builds'][number]>) =>
    onChange(builds.map((b, j) => (j === i ? { ...b, ...part } : b)));
  return (
    <div className="flex min-w-0 flex-col gap-3 text-[13px]">
      <p className="text-[12px] text-tx3">
        The recommended build of a package, fixed when the run starts. Steps get its version, commit, file or image as
        variables.
      </p>
      <datalist id={`${id}-packages`}>
        {packages.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      {builds.map((b, i) => {
        const same = recorded.filter((r) => r.package === b.package);
        const now = same.find((r) => r.recommended && r.channel === b.channel);
        return (
          <div key={i} className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-2 max-md:flex-wrap">
              <input
                aria-label={`Build ${i + 1} package`}
                aria-invalid={bad(`builds.${i}.package`)}
                list={`${id}-packages`}
                value={b.package}
                placeholder="package"
                onChange={(e) => edit(i, { package: e.target.value.trim() })}
                className={`${INPUT} ${BAD} min-w-0 flex-1 font-mono max-md:basis-full`}
              />
              <input
                aria-label={`Build ${i + 1} channel`}
                aria-invalid={bad(`builds.${i}.channel`)}
                list={`${id}-channels-${i}`}
                value={b.channel}
                placeholder="channel"
                onChange={(e) => edit(i, { channel: e.target.value.trim() })}
                className={`${NARROW} ${BAD} w-28 min-w-0 font-mono max-md:flex-1`}
              />
              <datalist id={`${id}-channels-${i}`}>
                {[...new Set(same.map((r) => r.channel))].map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
              <span className="text-tx3">as</span>
              <input
                aria-label={`Build ${i + 1} name`}
                aria-invalid={bad(`builds.${i}.name`)}
                value={b.name}
                placeholder="app"
                onChange={(e) => edit(i, { name: e.target.value.trim() })}
                className={`${NARROW} ${BAD} w-36 min-w-0 font-mono max-md:flex-1`}
              />
              <EditButton
                square
                label={`Remove build ${b.name || i + 1}`}
                onClick={() => onChange(builds.filter((_, j) => j !== i))}
              >
                <Trash2 size={13} aria-hidden="true" />
              </EditButton>
            </div>
            {b.package && b.channel && q.data ? (
              <p className="text-[12px] [overflow-wrap:anywhere] text-tx3">
                {now ? (
                  <>
                    Recommended now:{' '}
                    <EntityLink to={slug ? { kind: 'build', project: slug, id: now.id } : null} className={ENTITY_HIT}>
                      {buildName(now)}
                    </EntityLink>
                  </>
                ) : (
                  <span className="text-yellow">
                    No recommended build in this channel: a run fails until there is one.
                  </span>
                )}
              </p>
            ) : null}
            {/^[a-z][a-z0-9-]*$/.test(b.name) ? (
              <p className="font-mono text-[12px] [overflow-wrap:anywhere] text-tx3">
                {buildVars(b.name, now).join(' ')}
              </p>
            ) : null}
          </div>
        );
      })}
      {builds.length < PIPELINE_BUILDS_MAX ? (
        <div>
          <EditButton
            label="Add build"
            onClick={() => onChange([...builds, { name: '', package: '', channel: 'stable' }])}
          >
            <Plus size={13} aria-hidden="true" /> Build
          </EditButton>
        </div>
      ) : null}
      {q.error && q.data === undefined ? (
        <LoadError what="the builds" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      ) : null}
    </div>
  );
}

// ── triggers and rules ──────────────────────────────────────────────────────

function TriggersSection({
  triggers,
  onChange,
  secretsList,
  global,
  pipelineId,
}: {
  triggers: PipelineTrigger[];
  onChange: (t: PipelineTrigger[]) => void;
  secretsList: string;
  /** A global pipeline: no `ci` trigger (it watches the project's repos, VM-1845). */
  global: boolean;
  pipelineId: string | null;
}) {
  const put = (i: number, t: PipelineTrigger) => onChange(triggers.map((x, j) => (j === i ? t : x)));
  return (
    <Section
      title="Triggers"
      help="When it runs. Each trigger fires once per event; events of pipelines never trigger."
    >
      {triggers.length === 0 ? <p className="text-[12px] text-tx3">No trigger: it never starts on its own.</p> : null}
      <Fields>
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Triggers">
          {triggers.map((t, i) => (
            <li key={i} className="flex min-w-0 flex-wrap items-start gap-2 rounded-md border border-bd bg-s2 p-2">
              <select
                aria-label={`Trigger ${i + 1} type`}
                value={t.type}
                onChange={(e) => put(i, newTrigger(e.target.value as TriggerType))}
                className={`${SELECT} md:w-44`}
              >
                {TRIGGER_TYPES.filter((type) => !(global && type === 'ci' && t.type !== 'ci')).map((type) => (
                  <option key={type} value={type}>
                    {TRIGGER_LABELS[type]}
                  </option>
                ))}
              </select>
              <div className="flex min-w-0 flex-1 flex-wrap gap-2">
                <TriggerFields
                  t={t}
                  i={i}
                  onChange={(x) => put(i, x)}
                  secretsList={secretsList}
                  pipelineId={pipelineId}
                />
              </div>
              <EditButton
                square
                label={`Remove trigger ${i + 1}`}
                onClick={() => onChange(triggers.filter((_, j) => j !== i))}
              >
                <Trash2 size={13} aria-hidden="true" />
              </EditButton>
            </li>
          ))}
        </ul>
      </Fields>
      <div>
        <EditButton
          label="Add trigger"
          onClick={() => onChange([...triggers, newTrigger(triggers.length ? 'merge' : 'manual')])}
        >
          <Plus size={13} aria-hidden="true" /> Trigger
        </EditButton>
      </div>
    </Section>
  );
}

function TriggerFields({
  t,
  i,
  onChange,
  secretsList,
  pipelineId,
}: {
  t: PipelineTrigger;
  i: number;
  onChange: (t: PipelineTrigger) => void;
  secretsList: string;
  pipelineId: string | null;
}) {
  const field = (key: string, placeholder: string, opts: { list?: string; width?: string } = {}) => (
    <input
      aria-label={`Trigger ${i + 1} ${key}`}
      value={String((t as Record<string, unknown>)[key] ?? '')}
      placeholder={placeholder}
      list={opts.list}
      onChange={(e) => onChange({ ...t, [key]: e.target.value } as PipelineTrigger)}
      className={`${INPUT} font-mono ${opts.width ?? 'md:w-40'} max-md:flex-1`}
    />
  );
  switch (t.type) {
    case 'manual':
      return <span className="pt-2 text-[12px] text-tx3">The Run button, the CLI or the controller.</span>;
    case 'task':
      return (
        <>
          <select
            aria-label={`Trigger ${i + 1} status`}
            value={t.to}
            onChange={(e) => onChange({ ...t, to: e.target.value as 'verified' | 'done' })}
            className={`${SELECT} md:w-32`}
          >
            <option value="done">done</option>
            <option value="verified">verified</option>
          </select>
          {field('milestone', 'milestone (any)')}
          {field('task_type', 'type (any)')}
          <ListInput
            label={`Trigger ${i + 1} labels`}
            value={t.labels}
            onChange={(labels) => onChange({ ...t, labels })}
            placeholder="labels (any)"
          />
          {t.to === 'verified' ? (
            <span className="basis-full text-[12px] text-yellow">
              Only tasks with Owner review stop at verified; every other task goes straight to done and does not start
              this pipeline.
            </span>
          ) : null}
        </>
      );
    case 'milestone_done':
      return field('milestone', 'milestone (any)');
    case 'merge':
      return (
        <>
          {field('repo', 'repo (any)')}
          {field('branch', 'branch (merge_to)')}
        </>
      );
    case 'tag':
      return (
        <>
          {field('repo', 'repo (any)')}
          {field('pattern', 'pattern, e.g. v*')}
        </>
      );
    case 'schedule': {
      // The expression in words beside it, as Automations › Schedules shows it (VM-1252).
      const words = describeCron(t.cron);
      return (
        <>
          {field('cron', '0 3 * * *', { width: 'md:w-56' })}
          <span className="pt-2 text-[12px] text-tx3" data-testid="cron-words">
            {t.cron.trim() ? (words ?? 'custom cron expression (minute hour day month weekday)') : ''}
          </span>
        </>
      );
    }
    case 'webhook':
      return (
        <>
          {field('secret', 'signing secret', { list: secretsList, width: 'md:w-56' })}
          <WebhookAddress pipelineId={pipelineId} />
        </>
      );
    case 'ci':
      // A completed CI workflow run of the project's repos (VM-1845): the Nightly, by name or file.
      return (
        <>
          {field('workflow', 'workflow, e.g. nightly.yml', { width: 'md:w-48' })}
          {field('branch', 'branch (any)')}
          <select
            aria-label={`Trigger ${i + 1} conclusion`}
            value={t.conclusion ?? ''}
            onChange={(e) => {
              const { conclusion: _drop, ...rest } = t;
              onChange(
                e.target.value ? { ...rest, conclusion: e.target.value as (typeof CI_CONCLUSIONS)[number] } : rest,
              );
            }}
            className={`${SELECT} md:w-40`}
          >
            <option value="">any conclusion</option>
            {CI_CONCLUSIONS.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </>
      );
  }
}

/** What the caller of a webhook trigger needs (VM-2629): the address, which has the pipeline's id, and the signature. */
function WebhookAddress({ pipelineId }: { pipelineId: string | null }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <div className="flex min-w-0 basis-full flex-col gap-1 text-[12px] text-tx3" data-testid="webhook-address">
      {pipelineId ? (
        <CommandLine command={`${origin}/api/v1/pipelines/${pipelineId}/hooks`} />
      ) : (
        <p>The address to call shows here once the pipeline is created.</p>
      )}
      <p className="[overflow-wrap:anywhere]">
        POST a JSON body with the header{' '}
        <code className="font-mono text-tx2">{'X-VibeMachine-Signature: sha256=<hex>'}</code>, the HMAC-SHA256 of the
        body with the signing secret as the key.
      </p>
    </div>
  );
}

function RulesSection({ rules, onChange }: { rules: Draft['rules']; onChange: (r: Draft['rules']) => void }) {
  const paths = useContext(InvalidPaths);
  const r = rules ?? {};
  const windows = r.windows ?? [];
  const setWin = (w: typeof windows) => onChange({ ...r, windows: w });
  return (
    <FoldSection
      title="Rules"
      summary={rulesText(rules)}
      force={linesProblem(r.if) !== null || named(paths, ['rules'])}
    >
      <Row label="Conditions" help="path = value per line on the trigger's event data; a, b = one of several values.">
        <TextLines
          label="Conditions"
          value={linesText(r.if, conditionsText)}
          problem={linesProblem(r.if)}
          onChange={(t) => onChange({ ...r, if: parseConditions(t) as NonNullable<typeof r.if> })}
          placeholder="data.labels = deploy"
        />
      </Row>
      <Row
        label="Concurrency"
        help="queue: one at a time · replace: a new trigger cancels the current run · skip: a new trigger is ignored while one runs"
      >
        <Segmented
          label="Concurrency"
          value={r.concurrency ?? 'queue'}
          options={['queue', 'replace', 'skip'] as const}
          onChange={(v) => onChange({ ...r, concurrency: v })}
        />
      </Row>
      <Row label="Windows" help="Days (mon-fri, sat,sun, daily) and hours in the owner's timezone.">
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Windows">
          {windows.map((w, i) => (
            <li key={i} className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                aria-label={`Window ${i + 1} days`}
                value={w.days}
                onChange={(e) => setWin(windows.map((x, j) => (j === i ? { ...x, days: e.target.value } : x)))}
                className={`${INPUT} font-mono md:w-36 max-md:flex-1`}
              />
              <input
                aria-label={`Window ${i + 1} from`}
                type="time"
                value={w.from}
                onChange={(e) => setWin(windows.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))}
                className={`${NARROW} w-28`}
              />
              <span className="text-tx3">–</span>
              <input
                aria-label={`Window ${i + 1} to`}
                type="time"
                value={w.to}
                onChange={(e) => setWin(windows.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))}
                className={`${NARROW} w-28`}
              />
              <EditButton
                square
                label={`Remove window ${i + 1}`}
                onClick={() => setWin(windows.filter((_, j) => j !== i))}
              >
                <Trash2 size={13} aria-hidden="true" />
              </EditButton>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <EditButton
            label="Add window"
            onClick={() => setWin([...windows, { days: 'mon-fri', from: '08:00', to: '20:00' }])}
          >
            <Plus size={13} aria-hidden="true" /> Window
          </EditButton>
          {windows.length ? (
            <Segmented
              label="Outside the windows"
              value={r.window_policy ?? 'wait'}
              options={['wait', 'skip'] as const}
              labels={{ wait: 'wait for the next', skip: 'skip' }}
              onChange={(v) => onChange({ ...r, window_policy: v })}
            />
          ) : null}
        </div>
      </Row>
      <Row label="At most per hour" help="Loop guard: more triggers in an hour are skipped (default 10).">
        <NumberInput
          label="At most per hour"
          value={r.max_per_hour}
          onChange={(v) => onChange({ ...r, max_per_hour: v })}
          placeholder="10"
        />
      </Row>
    </FoldSection>
  );
}

function NumberInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  placeholder?: string;
}) {
  return (
    <input
      aria-label={label}
      type="number"
      inputMode="numeric"
      value={value ?? ''}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      className={`${NARROW} w-28`}
    />
  );
}

// ── steps ───────────────────────────────────────────────────────────────────

function StepsSection({
  title,
  help,
  zone,
  steps,
  onChange,
  pickers,
  listId,
  global,
  projectId,
  vars,
  before,
  noRollback = false,
}: {
  title: string;
  help?: string;
  zone: string;
  steps: PipelineStep[];
  onChange: (s: PipelineStep[]) => void;
  pickers: Pickers;
  listId: string;
  global: boolean;
  projectId: string | null;
  vars: Record<string, string>;
  /** Steps that run before these (the main steps, for rollback steps): their outputs are inputs too. */
  before: readonly PipelineStep[];
  /** Main steps of a pipeline without rollback steps: "on failure: rollback" has nothing to run (VM-1251). */
  noRollback?: boolean;
}) {
  const readOnly = useContext(ReadOnly);
  // Steps open for editing by index; a new step opens itself.
  const [open, setOpen] = useState<Set<number>>(() => new Set(steps.length === 1 ? [0] : []));
  // React keys that go along with a step when it moves, so the focus does too; never made of what the step's fields edit
  // (VM-2650). Steps past the known ones (YAML, Discard) get new ones.
  const [ids, setIds] = useState<number[]>(() => steps.map((_, i) => i));
  const freeId = Math.max(-1, ...ids) + 1;
  const keys = steps.map((_, i) => ids[i] ?? freeId + i);
  // A step a failed save named opens, so its marked field is in view (VM-1820).
  const zonePath = zone === 'rollback' ? 'rollback_steps' : 'steps';
  const paths = useContext(InvalidPaths);
  useEffect(() => {
    const named = new Set<number>();
    for (const p of paths) {
      const m = new RegExp(`^${zonePath}\\.(\\d+)(?:\\.|$)`).exec(p);
      if (m) named.add(Number(m[1]));
    }
    if (named.size) setOpen((o) => new Set([...o, ...named]));
  }, [paths, zonePath]);
  const dropZone = `pipeline-steps-${zone}`;
  const dnd = usePointerDrag<number>((from, hit) => {
    if (hit.zone !== dropZone) return;
    move(from, hit.index);
  });
  const move = (from: number, to: number) => {
    if (readOnly || to < 0 || to >= steps.length || from === to) return;
    onChange(moveItem(steps, from, to));
    setIds(moveItem(keys, from, to));
    setOpen((o) => {
      const shifted = new Set<number>();
      const order = moveItem(
        steps.map((_, i) => i),
        from,
        to,
      );
      order.forEach((old, now) => o.has(old) && shifted.add(now));
      return shifted;
    });
  };
  const dragging = dnd.drag?.item ?? null;
  const slot = dragging !== null && dnd.drag?.hit?.zone === dropZone ? dnd.drag.hit.index : null;
  const toggle = (i: number) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });
  let seen = 0;
  return (
    <Section title={title} {...(help ? { help } : {})}>
      {readOnly && steps.length === 0 ? <p className="text-[12px] text-tx3">None.</p> : null}
      <ol data-drop-zone={dropZone} aria-label={title} className="flex min-w-0 flex-col gap-2">
        {steps.map((s, i) => {
          if (i === dragging) return null;
          const gap =
            slot === seen ? (
              <li aria-hidden="true" className="h-10 list-none rounded-md border border-dashed border-ac/60 bg-s2" />
            ) : null;
          seen++;
          const isOpen = open.has(i);
          return (
            <Fragment key={keys[i]}>
              {gap}
              <li
                data-drag-item={String(i)}
                aria-label={`Step ${s.name}`}
                className="flex min-w-0 flex-col rounded-md border border-bd bg-s2"
                onKeyDown={(e) => {
                  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                  e.preventDefault();
                  move(i, i + (e.key === 'ArrowUp' ? -1 : 1));
                }}
              >
                <div
                  {...(readOnly ? {} : dnd.bind(i, String(i)))}
                  className="flex min-w-0 items-center gap-1.5 px-2 py-1.5 max-md:py-0.5"
                >
                  {readOnly ? null : (
                    <span
                      title="Drag to reorder (or Alt+↑/↓)"
                      className="flex cursor-grab touch-none items-center self-stretch text-tx3"
                    >
                      <GripVertical size={14} aria-hidden="true" />
                    </span>
                  )}
                  <span className="w-5 shrink-0 text-right font-mono text-[11px] text-tx3">{i + 1}.</span>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggle(i)}
                    className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-start max-md:min-h-11"
                  >
                    {isOpen ? (
                      <ChevronDown size={14} className="shrink-0 text-tx3" aria-hidden="true" />
                    ) : (
                      <ChevronRight size={14} className="shrink-0 text-tx3" aria-hidden="true" />
                    )}
                    <span className="min-w-0 truncate font-mono text-[13px] font-semibold">
                      {s.name || '(unnamed)'}
                    </span>
                    <Pill mono tone={targetKind(s.target) === 'agent' ? 'yellow' : 'tx2'}>
                      {targetKind(s.target)}
                    </Pill>
                    <span className="min-w-0 truncate font-mono text-[12px] text-tx3 max-md:hidden">
                      {stepSummary(s)}
                    </span>
                  </button>
                  <span className="flex shrink-0 gap-1">
                    <EditButton square label={`Move ${s.name} up`} disabled={i === 0} onClick={() => move(i, i - 1)}>
                      <ArrowUp size={13} aria-hidden="true" />
                    </EditButton>
                    <EditButton
                      square
                      label={`Move ${s.name} down`}
                      disabled={i === steps.length - 1}
                      onClick={() => move(i, i + 1)}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </EditButton>
                    <EditButton
                      square
                      label={`Remove step ${s.name}`}
                      onClick={() => {
                        onChange(steps.filter((_, j) => j !== i));
                        setIds(keys.filter((_, j) => j !== i));
                        setOpen(new Set([...open].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j))));
                      }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </EditButton>
                  </span>
                </div>
                {isOpen ? (
                  <StepPath.Provider value={`${zonePath}.${i}`}>
                    <Fields>
                      <StepForm
                        step={s}
                        onChange={(x) => onChange(steps.map((y, j) => (j === i ? x : y)))}
                        pickers={pickers}
                        listId={listId}
                        global={global}
                        projectId={projectId}
                        inputChoices={agentInputChoices(vars, [...before, ...steps.slice(0, i)])}
                        failover={zone === 'rollback' ? 'none' : noRollback ? 'no-rollback-steps' : 'rollback'}
                      />
                    </Fields>
                  </StepPath.Provider>
                ) : null}
              </li>
            </Fragment>
          );
        })}
        {slot !== null && slot >= seen ? (
          <li aria-hidden="true" className="h-10 list-none rounded-md border border-dashed border-ac/60 bg-s2" />
        ) : null}
      </ol>
      <div>
        <EditButton
          label={zone === 'main' ? 'Add step' : 'Add rollback step'}
          onClick={() => {
            onChange([...steps, newStep(steps, global)]);
            setIds([...keys, Math.max(-1, ...keys) + 1]);
            setOpen(new Set([...open, steps.length]));
          }}
        >
          <Plus size={13} aria-hidden="true" /> Step
        </EditButton>
      </div>
      {dnd.drag ? (
        <div
          ref={dnd.previewRef}
          aria-hidden="true"
          className="pointer-events-none fixed top-0 left-0 z-50 flex items-center gap-1.5 rounded-md bg-s1 px-2 py-1.5 text-[13px] shadow-2xl ring-1 ring-ac/60 will-change-transform"
          style={{ width: dnd.drag.width }}
        >
          <GripVertical size={14} className="shrink-0 text-tx3" aria-hidden="true" />
          <span className="font-mono font-semibold">{steps[dnd.drag.item]?.name}</span>
        </div>
      ) : null}
    </Section>
  );
}

/** A YAML parse error (VM-1252): where it is, the parser's sentence, and its code frame preformatted. */
function YamlError({ message }: { message: string }) {
  const p = yamlErrorParts(message);
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-1 text-[12px] text-red">
      <p className="break-words">
        <span className="font-semibold">{p.where ? `YAML error at ${p.where}` : 'YAML error'}</span>: {p.message}
      </p>
      {p.frame ? (
        <pre className="overflow-x-auto rounded-md border border-bd bg-s2 px-2 py-1 font-mono text-[12px] text-tx2">
          {p.frame}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * The "on failure" choices of a step (VM-1251, SPEC §17.45.1), matching what Save accepts: a rollback step stops or
 * continues the rollback (it cannot fail over to rollback); a main step may fail over to rollback only when the
 * pipeline has rollback steps — until then the choice shows, disabled, with the reason.
 */
export type OnFailureChoice = 'rollback' | 'no-rollback-steps' | 'none';
export const NO_ROLLBACK_STEPS = 'rollback needs a rollback step below';
export function onFailureOptions(failover: OnFailureChoice): readonly ('stop' | 'continue' | 'rollback')[] {
  return failover === 'none' ? (['stop', 'continue'] as const) : (['stop', 'continue', 'rollback'] as const);
}

function StepForm({
  step,
  onChange,
  pickers,
  listId,
  global,
  projectId,
  inputChoices,
  failover,
}: {
  step: PipelineStep;
  onChange: (s: PipelineStep) => void;
  pickers: Pickers;
  listId: string;
  global: boolean;
  projectId: string | null;
  inputChoices: string[];
  /** What "on failure: rollback" can do here (VM-1251): offered, not offered (a rollback step), or not yet possible. */
  failover: OnFailureChoice;
}) {
  const kind = targetKind(step.target);
  const t = targetSettings(step.target);
  const setT = (patch: Record<string, unknown>) =>
    onChange({ ...step, target: { [kind]: { ...t, ...patch } } as PipelineStep['target'] });
  const typical = useTypicalUsage(projectId, kind === 'agent' ? String(t.mode ?? 'test') : null);
  const at = useContext(StepPath);
  const bad = useInvalid();
  const cost = agentCostText(step, typical);
  // Script steps first (VM-1192): the agent check is the exception, listed apart.
  const kinds = TARGET_KINDS.filter((k) => k !== 'agent' && !(global && PROJECT_KINDS.includes(k)));
  return (
    <div className="flex min-w-0 flex-col gap-3 border-t border-bd px-3 py-3 max-md:px-2">
      <Row label="Name">
        <input
          aria-label="Step name"
          aria-invalid={bad(`${at}.name`)}
          value={step.name}
          onChange={(e) => onChange({ ...step, name: e.target.value })}
          className={`${INPUT} ${BAD} font-mono md:w-60`}
        />
      </Row>
      <Row label="Target">
        <select
          aria-label="Target"
          value={kind}
          onChange={(e) => onChange(withTargetKind(step, e.target.value as TargetKind))}
          className={`${SELECT} md:w-60`}
        >
          <optgroup label="Commands and deploys">
            {kinds.map((k) => (
              <option key={k} value={k}>
                {TARGET_LABELS[k]}
              </option>
            ))}
          </optgroup>
          {global ? null : (
            <optgroup label="Only when a script cannot check it">
              <option value="agent">{TARGET_LABELS.agent}</option>
            </optgroup>
          )}
        </select>
      </Row>
      {kind === 'agent' ? (
        <p className="rounded-md border border-yellow/40 bg-yellow/10 px-3 py-2 text-[12px] text-tx2" role="note">
          An agent check starts a run of this project and spends tokens on every pipeline run. Use it only for what a
          script cannot check (a page reads right, release notes match the tasks); a command step is cheaper and
          repeatable.
        </p>
      ) : null}
      <TargetFields kind={kind} t={t} setT={setT} pickers={pickers} listId={listId} inputChoices={inputChoices} />
      {COMMAND_KINDS.includes(kind) ? (
        <Row
          label="Command"
          help={
            kind === 'publish'
              ? 'Writes the export into $VIBEM_EXPORT_DIR and stops at the first command that fails. Empty = the folder above is published as it is.'
              : 'Run with sh -c. Values arrive as environment variables ($APP_URL), never pasted in.'
          }
        >
          <textarea
            aria-label="Command"
            aria-invalid={bad(`${at}.run`)}
            value={step.run ?? ''}
            spellCheck={false}
            onChange={(e) => onChange({ ...step, run: e.target.value })}
            rows={Math.max(3, (step.run ?? '').split('\n').length)}
            placeholder={kind === 'publish' ? 'scripts/export.sh "$VIBEM_EXPORT_DIR"' : 'scripts/deploy.sh'}
            className={`${MONO_AREA} ${BAD}`}
          />
        </Row>
      ) : null}
      {cost ? (
        <p className="rounded-md bg-s3 px-3 py-2 text-[12px] text-tx2" role="note">
          {cost}
        </p>
      ) : null}
      <Row label="Env" help={'KEY=value per line, for this step only. Several lines: KEY="first\\nsecond".'}>
        <TextLines
          label="Step env"
          value={linesText(step.env, kvText)}
          problem={linesProblem(step.env)}
          onChange={(text) => onChange({ ...step, env: parseKv(text) })}
        />
      </Row>
      <Row label="Limits">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-tx3">
          <label className="flex items-center gap-1.5">
            timeout
            <NumberInput
              label="Timeout minutes"
              value={step.timeout_minutes}
              onChange={(v) => onChange({ ...step, timeout_minutes: v })}
              placeholder="15"
            />
            min
          </label>
          <label className="flex items-center gap-1.5">
            retries
            <NumberInput
              label="Retries"
              value={step.retries}
              onChange={(v) => onChange({ ...step, retries: v })}
              placeholder="0"
            />
          </label>
          {step.retries ? (
            <label className="flex items-center gap-1.5">
              every
              <NumberInput
                label="Retry delay seconds"
                value={step.retry_delay_seconds}
                onChange={(v) => onChange({ ...step, retry_delay_seconds: v })}
                placeholder="30"
              />
              s
            </label>
          ) : null}
        </div>
      </Row>
      <Row label="On failure">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Segmented
            label="On failure"
            value={step.on_failure ?? 'stop'}
            options={onFailureOptions(failover)}
            unavailable={failover === 'no-rollback-steps' ? { rollback: NO_ROLLBACK_STEPS } : undefined}
            onChange={(v) => onChange({ ...step, on_failure: v })}
          />
          {failover === 'no-rollback-steps' ? <span className="text-[12px] text-tx3">{NO_ROLLBACK_STEPS}</span> : null}
        </span>
      </Row>
    </div>
  );
}

/** "Open pi5": the page of the node or integration a target names (VM-2162); 44 px tall on a phone. */
function OpenEntity({ e }: { e: TargetEntity }) {
  return (
    <span className="text-[12px] text-tx3">
      Open{' '}
      <EntityLink
        to={e.ref}
        className="font-mono text-tx2 max-md:inline-flex max-md:min-h-11 max-md:items-center"
        title={e.ref.kind === 'node' ? `Node ${e.label}` : `Integration ${e.label}`}
      >
        {e.label}
      </EntityLink>
    </span>
  );
}

function TargetFields({
  kind,
  t,
  setT,
  pickers,
  listId,
  inputChoices,
}: {
  kind: TargetKind;
  t: Record<string, unknown>;
  setT: (patch: Record<string, unknown>) => void;
  pickers: Pickers;
  listId: string;
  inputChoices: string[];
}) {
  const readOnly = useContext(ReadOnly);
  const at = useContext(StepPath);
  const bad = useInvalid();
  // The node or integration the target names, as a link to its page (VM-2162).
  const named = targetEntity({ [kind]: t } as PipelineTarget, pickers.nodes, pickers.integrations);
  const open = named?.exists ? <OpenEntity e={named} /> : null;
  const text = (
    key: string,
    label: string,
    placeholder = '',
    opts: { list?: string; after?: ReactNode; help?: string } = {},
  ) => (
    <Row label={label} help={opts.help}>
      <input
        aria-label={label}
        aria-invalid={bad(`${at}.target.${kind}.${key}`)}
        value={t[key] === undefined || t[key] === null ? '' : String(t[key])}
        placeholder={placeholder}
        list={opts.list}
        onChange={(e) => setT({ [key]: e.target.value })}
        className={`${INPUT} ${BAD} font-mono`}
      />
      {opts.after}
    </Row>
  );
  const secret = (key: string, label: string) => text(key, label, 'vault secret', { list: listId });
  const nodePick = () => (
    <Row label="Node" help={unreadHelp('the nodes', pickers.reads.nodes)}>
      <select
        aria-label="Node"
        value={String(t.node ?? '')}
        onChange={(e) => setT({ node: e.target.value })}
        className={SELECT}
      >
        <option value="">Any ready node</option>
        {pickers.nodes.map((n) => (
          <option key={n.id} value={n.name}>
            {n.name} ({n.status})
          </option>
        ))}
      </select>
      {open}
    </Row>
  );
  const reposList = () => (
    <Row label="Repos" help="Checked out fresh at the trigger's commits; empty = all of the project's.">
      <ListInput
        label="Repos"
        value={t.repos as string[] | undefined}
        onChange={(v) => setT({ repos: v })}
        placeholder="web, api"
      />
    </Row>
  );
  const integrationPick = (provider: string) => {
    const list = pickers.integrations.filter((i) => i.provider === provider);
    return (
      <Row
        label="Integration"
        help={
          pickers.reads.integrations.data === undefined
            ? unreadHelp('the integrations', pickers.reads.integrations)
            : list.length
              ? undefined
              : `No ${provider} integration yet (Integrations › Deploy).`
        }
      >
        <select
          aria-label="Integration"
          value={String(t.integration ?? '')}
          onChange={(e) => setT({ integration: e.target.value })}
          className={SELECT}
        >
          <option value="">Choose…</option>
          {list.map((i) => (
            <option key={i.id} value={i.name}>
              {i.name}
              {i.enabled ? '' : ' (disabled)'}
            </option>
          ))}
          {t.integration && !list.some((i) => i.name === t.integration) ? (
            <option value={String(t.integration)}>{String(t.integration)}</option>
          ) : null}
        </select>
        {open}
      </Row>
    );
  };
  switch (kind) {
    case 'node': {
      const node = pickers.nodes.find((n) => n.name === t.node);
      const targets = node?.deploy_targets?.names ?? [
        ...new Set(pickers.nodes.flatMap((n) => n.deploy_targets?.names ?? [])),
      ];
      return (
        <>
          {nodePick()}
          {reposList()}
          <Row label="Docker target" help="A deploy target the owner declared on the node; empty = no Docker access.">
            <select
              aria-label="Docker target"
              value={String(t.docker_target ?? '')}
              onChange={(e) => setT({ docker_target: e.target.value })}
              className={SELECT}
            >
              <option value="">None</option>
              {targets.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
              {t.docker_target && !targets.includes(String(t.docker_target)) ? (
                <option value={String(t.docker_target)}>{String(t.docker_target)}</option>
              ) : null}
            </select>
          </Row>
        </>
      );
    }
    case 'ssh':
      return (
        <>
          {text('host', 'Host', '192.0.2.10')}
          {text('user', 'User', 'deploy')}
          <Row label="Port">
            <NumberInput
              label="Port"
              value={t.port as number | undefined}
              onChange={(v) => setT({ port: v })}
              placeholder="22"
            />
          </Row>
          {secret('key_secret', 'Key secret')}
          {secret('password_secret', 'Password secret')}
          <HostKey
            value={t.host_key as string | null | undefined}
            onClear={() => setT({ host_key: undefined, host_public_key: undefined })}
          />
        </>
      );
    case 'docker':
      return (
        <>
          {text('url', 'Engine URL', 'tcp://192.0.2.10:2376 or ssh://deploy@192.0.2.10')}
          {secret('ca_secret', 'CA secret')}
          {secret('cert_secret', 'Cert secret')}
          {secret('key_secret', 'Key secret')}
          <HostKey
            value={t.host_key as string | null | undefined}
            onClear={() => setT({ host_key: undefined, host_public_key: undefined })}
          />
        </>
      );
    case 'portainer':
      return (
        <>
          {integrationPick('portainer')}
          {text('endpoint', 'Environment', 'id or name')}
          {text('stack', 'Stack', 'web')}
          {text('file', 'Compose file', 'docker-compose.yml')}
        </>
      );
    case 'kubernetes': {
      const helm = (t.helm ?? {}) as Record<string, string>;
      const setHelm = (k: string, v: string) => setT({ helm: { ...helm, [k]: v } });
      return (
        <>
          {integrationPick('kubernetes')}
          {text('namespace', 'Namespace', 'default')}
          <Row label="Manifests" help="Files or directories of the checkout; or a Helm chart below.">
            <ListInput
              label="Manifests"
              value={t.manifests as string[] | undefined}
              onChange={(v) => setT({ manifests: v })}
              placeholder="k8s/"
            />
          </Row>
          <Row label="Helm chart">
            <div className="grid min-w-0 grid-cols-3 gap-2 max-md:grid-cols-1">
              {(['chart', 'release', 'values'] as const).map((k) => (
                <input
                  key={k}
                  aria-label={`Helm ${k}`}
                  value={helm[k] ?? ''}
                  placeholder={k}
                  onChange={(e) => setHelm(k, e.target.value)}
                  className={`${INPUT} font-mono`}
                />
              ))}
            </div>
          </Row>
        </>
      );
    }
    case 'http':
      return (
        <>
          <Row label="Request">
            <div className="flex min-w-0 gap-2">
              <select
                aria-label="Method"
                value={String(t.method ?? 'GET')}
                onChange={(e) => setT({ method: e.target.value })}
                className={`${NARROW} w-28 shrink-0 pr-7`}
              >
                {['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
              <input
                aria-label="URL"
                value={String(t.url ?? '')}
                placeholder="https://app.example.com/health"
                onChange={(e) => setT({ url: e.target.value })}
                className={`${INPUT} min-w-0 flex-1 font-mono`}
              />
            </div>
          </Row>
          <Row label="Headers" help="Name: value per line; secret:NAME sends a vault secret.">
            <TextLines
              label="Headers"
              value={linesText(t.headers as Record<string, string | { secret: string }> | undefined, headersText)}
              problem={linesProblem(t.headers as object | undefined)}
              onChange={(x) => setT({ headers: parseHeaders(x) })}
              placeholder="Authorization: secret:DEPLOY_TOKEN"
            />
          </Row>
          {t.method && !['GET', 'HEAD'].includes(String(t.method)) ? (
            <Row label="Body" help={bodyHelp(t.body, t.headers as object | undefined)}>
              <TextLines label="Body" value={bodyText(t.body)} onChange={(x) => setT({ body: parseBody(x) })} />
            </Row>
          ) : null}
          <Row label="Expect status">
            <ListInput
              label="Expect status"
              value={(t.expect_status as number[] | undefined)?.map(String)}
              onChange={(v) => setT({ expect_status: v.map(Number).filter((n) => Number.isInteger(n)) })}
              placeholder="200"
            />
          </Row>
        </>
      );
    case 'git': {
      const action = String(t.action ?? 'merge');
      const fields = GIT_ACTION_FIELDS[action as keyof typeof GIT_ACTION_FIELDS] ?? [];
      const labels: Record<string, [string, string]> = {
        from: ['From branch', 'develop'],
        into: ['Into branch', 'main'],
        name: ['Tag', 'v1.2.0 or v{{steps.version.outputs.value}}'],
        ref:
          action === 'read_file' || action === 'set_version'
            ? ['Branch', 'develop']
            : action === 'run_ci' || action === 'wait_ci'
              ? ['Ref', 'the branch or tag the workflow runs on']
              : ['Ref', action === 'tag' ? 'main' : 'main, a tag or a commit'],
        path: ['File', 'package.json'],
        field: ['JSON field', 'version (empty: the whole one-line file)'],
        message: [action === 'tag' ? 'Message (annotated)' : 'Commit message', ''],
        workflow: ['Workflow', 'nightly.yml'],
        run_id: ['Run ID', '{{steps.<run_ci step>.outputs.run_id}}'],
        sha: ['Commit', '{{steps.<merge step>.outputs.sha}}'],
        version: ['Version', '1.2.0 or {{vars.VERSION}}'],
      };
      const helps: Record<string, string> = {
        run_id: 'Empty: the newest run of the workflow on the ref.',
        sha: 'Without a run ID: the newest run of this commit.',
      };
      return (
        <>
          <Row label="Action">
            <select
              aria-label="Git action"
              value={action}
              onChange={(e) => setT(gitActionPatch(t, e.target.value))}
              className={`${SELECT} md:w-96`}
            >
              {Object.entries(GIT_ACTION_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </Row>
          {text('repo', 'Repo', "the project's only repo")}
          {text('integration', 'Integration', 'repo_host', { after: open })}
          {fields.map((k) => (
            <Fragment key={k}>
              {k === 'message' ? (
                // Several lines: a one-line input would join them (VM-2686).
                <Row label={labels[k]![0]}>
                  <textarea
                    aria-label={labels[k]![0]}
                    aria-invalid={bad(`${at}.target.${kind}.${k}`)}
                    value={String(t[k] ?? '')}
                    onChange={(e) => setT({ [k]: e.target.value })}
                    rows={Math.max(2, String(t[k] ?? '').split('\n').length)}
                    className={`${AREA} ${BAD}`}
                  />
                </Row>
              ) : k === 'inputs' ? (
                <Row label="Inputs" help="The workflow's inputs: name=value per line.">
                  <TextLines
                    label="Inputs"
                    value={linesText(t.inputs as Record<string, string> | undefined, kvText)}
                    problem={linesProblem(t.inputs as object | undefined)}
                    onChange={(x) => setT({ inputs: parseKv(x) })}
                    placeholder="force=true"
                  />
                </Row>
              ) : k === 'files' ? (
                <Row
                  label="Files"
                  help="One per line. The first is a JSON file such as package.json, whose version is the branch's."
                >
                  <textarea
                    aria-label="Files"
                    aria-invalid={bad(`${at}.target.git.files`)}
                    value={((t.files as string[] | undefined) ?? []).join('\n')}
                    spellCheck={false}
                    onChange={(e) => setT({ files: e.target.value.split('\n') })}
                    rows={Math.max(2, (t.files as string[] | undefined)?.length ?? 0)}
                    placeholder="package.json"
                    className={`${MONO_AREA} ${BAD}`}
                  />
                </Row>
              ) : k === 'bump' ? (
                <Row label="Write">
                  <Segmented
                    label="Version written"
                    value={t.bump === 'patch' ? 'next patch' : 'this version'}
                    options={['this version', 'next patch'] as const}
                    onChange={(v) => setT({ bump: v === 'next patch' ? 'patch' : undefined })}
                  />
                </Row>
              ) : (
                text(k, labels[k]![0], labels[k]![1], { help: helps[k] })
              )}
            </Fragment>
          ))}
        </>
      );
    }
    case 'publish': {
      const author = (t.author ?? {}) as Record<string, string>;
      return (
        <>
          <p className="rounded-md bg-s3 px-3 py-2 text-[12px] text-tx2" role="note">
            The export becomes one commit on top of the destination&apos;s branch. It is scanned first, and nothing is
            pushed before you approve the diff in the inbox.
          </p>
          {text('to', 'Destination', 'public-site', { help: 'A repo of this project, on any git host.' })}
          {text('branch', 'Branch', "the destination's merge branch")}
          <Row label="Author" help="The only author of the publish commits.">
            <div className="grid min-w-0 grid-cols-2 gap-2 max-md:grid-cols-1">
              {(['name', 'email'] as const).map((k) => (
                <input
                  key={k}
                  aria-label={`Author ${k}`}
                  aria-invalid={bad(`${at}.target.publish.author.${k}`)}
                  value={author[k] ?? ''}
                  placeholder={k === 'name' ? 'Release Bot' : 'release@example.com'}
                  onChange={(e) => setT({ author: { ...author, [k]: e.target.value } })}
                  className={`${INPUT} ${BAD} font-mono`}
                />
              ))}
            </div>
          </Row>
          {text('dir', 'Folder', 'a fresh folder the command fills', {
            help: 'The folder of the checkout that is published, such as dist or docs.',
          })}
          <Row label="Check" help="Run in the exported folder; if it fails, nothing is published.">
            <textarea
              aria-label="Check"
              aria-invalid={bad(`${at}.target.publish.check`)}
              value={String(t.check ?? '')}
              spellCheck={false}
              onChange={(e) => setT({ check: e.target.value })}
              rows={Math.max(2, String(t.check ?? '').split('\n').length)}
              placeholder="test -f LICENSE"
              className={`${MONO_AREA} ${BAD}`}
            />
          </Row>
          <Row label="Commit message">
            <textarea
              aria-label="Commit message"
              aria-invalid={bad(`${at}.target.publish.message`)}
              value={String(t.message ?? '')}
              onChange={(e) => setT({ message: e.target.value })}
              rows={Math.max(2, String(t.message ?? '').split('\n').length)}
              placeholder="Publish <tag or date>"
              className={`${AREA} ${BAD}`}
            />
          </Row>
          {text('tag', 'Tag', 'none, v1.2.0 or {{trigger.ref}}', { help: 'A new tag on the publish commit.' })}
          <Row label="Largest file">
            <span className="flex items-center gap-1.5 text-[12px] text-tx3">
              <NumberInput
                label="Largest file MB"
                value={t.max_file_mb as number | undefined}
                onChange={(v) => setT({ max_file_mb: v })}
                placeholder="10"
              />
              MB
            </span>
          </Row>
          <Row label="Allowed findings" help="One per line: a fingerprint from the step's log, or a private address.">
            <textarea
              aria-label="Allowed findings"
              value={((t.allow as string[] | undefined) ?? []).join('\n')}
              spellCheck={false}
              onChange={(e) => setT({ allow: e.target.value.split('\n') })}
              rows={2}
              className={MONO_AREA}
            />
          </Row>
          {nodePick()}
          {reposList()}
        </>
      );
    }
    case 'agent':
      return (
        <>
          <Row
            label="Mode"
            help={
              t.mode === 'research'
                ? 'Starts a dev run that follows the research task rules (research write paths and guards).'
                : 'Starts a test run.'
            }
          >
            <Segmented
              label="Agent mode"
              value={String(t.mode ?? 'test') as 'research' | 'test'}
              options={['test', 'research'] as const}
              onChange={(v) => setT({ mode: v })}
            />
          </Row>
          <Row label="Instruction">
            <textarea
              aria-label="Instruction"
              value={String(t.instruction ?? '')}
              onChange={(e) => setT({ instruction: e.target.value })}
              rows={3}
              placeholder="Check that the release notes match the merged tasks."
              className={AREA}
            />
          </Row>
          <Row
            label="Inputs"
            help="Variables or earlier steps' outputs (build.image) whose values the run gets. Never secrets."
          >
            <div className="flex min-w-0 flex-col gap-1.5">
              <ListInput
                label="Inputs"
                value={t.inputs as string[] | undefined}
                onChange={(v) => setT({ inputs: v })}
              />
              {inputChoices.length && !readOnly ? (
                <div className="flex min-w-0 flex-wrap gap-1" aria-label="Add an input">
                  {inputChoices
                    .filter((c) => !((t.inputs as string[] | undefined) ?? []).includes(c))
                    .map((c) => (
                      <button
                        key={c}
                        type="button"
                        title={
                          c.endsWith('.')
                            ? `An output of step ${c.slice(0, -1)}: type its key after the dot`
                            : `Variable ${c}`
                        }
                        onClick={() => setT({ inputs: [...((t.inputs as string[] | undefined) ?? []), c] })}
                        className="rounded border border-bd bg-s1 px-1.5 py-0.5 font-mono text-[11px] text-tx2 hover:border-ac max-md:py-1.5"
                      >
                        + {c}
                      </button>
                    ))}
                </div>
              ) : null}
            </div>
          </Row>
          <Row label="Token cap">
            <NumberInput
              label="Token cap"
              value={t.token_cap as number | undefined}
              onChange={(v) => setT({ token_cap: v })}
              placeholder="200000"
            />
          </Row>
        </>
      );
  }
}

/** The pinned host key (set on the first connection or dry-run); clearing it pins anew next time. */
function HostKey({ value, onClear }: { value: string | null | undefined; onClear: () => void }) {
  return (
    <Row label="Host key" help={value ? undefined : 'Pinned on the first connection or dry-run.'}>
      {value ? (
        <div className="flex min-w-0 items-center gap-2">
          <code className="min-w-0 truncate font-mono text-[12px] text-tx2" title={value}>
            {value}
          </code>
          <EditButton onClick={onClear}>Unpin</EditButton>
        </div>
      ) : (
        <span className="pt-2 text-[12px] text-tx3">not pinned yet</span>
      )}
    </Row>
  );
}
