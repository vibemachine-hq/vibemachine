/**
 * First-run setup wizard, onboarding v2 (VM-1750, proposal VM-1749 "install to first run in about 5 minutes"): five
 * screens from the first open to the first run, every one after the first skippable with a default.
 * 1. Setup code and owner password on one screen, with the first-run defaults (VM-1658: the browser's time zone, this
 *    address, the scheduler); one `POST /auth/setup` signs the owner in. Tools (the recommended list, installed in the
 *    background) and the git provider (the one the installer set, the built-in server by default) are not asked:
 *    Settings › Tools and Integrations change them later.
 * 2. AI account: the Accounts page's add dialog and its login flows; only a confirmed login counts (VM-1855).
 * 3. First project: from a description, new and empty, or an existing repository (URL and credential).
 * 4. First task: one line, prefilled with the template's sample task (or "plan and build" for a description).
 * 5. Ready check (`ReadyCheck`): what the first run still needs, each with a fix, and **Start the first run** at once.
 * A session flag keeps the wizard open across a reload until it is finished or skipped; the dashboard checklist
 * mirrors the same steps afterwards. Desktop: a step row; phone: "1 / 5" with progress dashes and
 * the main button pinned at full width, Back and Skip on one line under it (VM-2805).
 */
import { type Account, type AuthMe, type AuthSetupInfo, type Project, type Run, type Task } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { AddAccountDialog } from '../pages/AccountAdd.js';
import { loginConfirmed } from '../pages/AccountLogins.js';
import { ACCOUNTS_KEYS } from '../pages/AccountsPage.js';
import { FinishLoginDialog } from '../pages/FirstRunChecklist.js';
import { CommandBlock } from '../pages/provisions/AddNodeDialog.js';
import {
  FirstProjectFields,
  firstProjectBody,
  remoteTestBody,
  type FirstProjectForm,
} from '../pages/FirstProjectFields.js';
import { useRemoteCheck } from '../pages/repos/RemoteCheck.js';
import { ReadyCheck } from '../pages/ReadyCheck.js';
import { IMPORT_SETTINGS_HREF } from '../pages/settings/importSettingsLink.js';
import { useTemplates } from '../pages/templates/Templates.js';
import { Logo } from '../shell/Logo.js';

export const SETUP_INFO_KEY = ['auth', 'setup'] as const;
const ME_KEY = ['auth', 'me'] as const;
export const STEPS = ['Code and password', 'AI account', 'First project', 'First task', 'Ready check'] as const;
/** The step that sends the setup request; the steps after it run signed in. */
const SETUP_STEP = 0;
const ACCOUNT_STEP = 1;
const PROJECT_STEP = 2;
const TASK_STEP = 3;
const READY_STEP = 4;

/** How the stepper marks step `i` while on `step` (VM-1855): a skipped step is `skipped`, never `done`. */
export function stepMark(i: number, step: number, skipped: ReadonlySet<number>): 'done' | 'skipped' | null {
  if (i >= step) return null;
  return skipped.has(i) ? 'skipped' : 'done';
}

/**
 * What Skip does on a guided step (VM-2525): the step that follows and the marks it sets. A step whose thing exists (a
 * confirmed login, the project, the task) is done, not skipped; without a project the task is skipped with it.
 */
export function skipStep(
  step: number,
  exists: { account: boolean; project: boolean; task: boolean },
): { step: number; marks: [step: number, skipped: boolean][] } {
  if (step === PROJECT_STEP && !exists.project) {
    return {
      step: READY_STEP,
      marks: [
        [PROJECT_STEP, true],
        [TASK_STEP, true],
      ],
    };
  }
  const done = step === ACCOUNT_STEP ? exists.account : step === PROJECT_STEP ? exists.project : exists.task;
  return { step: step + 1, marks: [[step, !done]] };
}

/** The first task before it is added: the title as shown, and the prefilled description it is created with. */
export interface TaskDraft {
  title: string;
  description: string;
}

/** Session flag: setup is done, the guided steps are still open (VM-1657). */
export const GUIDED_KEY = 'vm-guided-setup';
/** Where the guided steps are (VM-1750): the step, the project and task created so far, the skipped steps, the first task. */
export const GUIDED_STATE_KEY = 'vm-guided-state';

export interface GuidedState {
  step: number;
  project: Pick<Project, 'id' | 'slug' | 'name'> | null;
  task: Pick<Task, 'id' | 'key' | 'title'> | null;
  skipped: number[];
  /** Kept so a reload on the First task step loses neither the title nor the owner's description (VM-2524). */
  taskDraft: TaskDraft;
}

function draftStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function guidedPending(storage: Storage | null = draftStorage()): boolean {
  try {
    return storage?.getItem(GUIDED_KEY) === '1';
  } catch {
    return false;
  }
}

function setGuided(on: boolean, storage: Storage | null = draftStorage()): void {
  try {
    if (on) storage?.setItem(GUIDED_KEY, '1');
    else {
      storage?.removeItem(GUIDED_KEY);
      storage?.removeItem(GUIDED_STATE_KEY);
    }
  } catch {
    // No session storage: the guided steps end with a reload.
  }
}

/** The guided state saved for this tab, or the start (the AI account step). */
export function loadGuided(storage: Storage | null = draftStorage()): GuidedState {
  const noDraft: TaskDraft = { title: '', description: '' };
  const start: GuidedState = { step: ACCOUNT_STEP, project: null, task: null, skipped: [], taskDraft: noDraft };
  try {
    const raw = storage?.getItem(GUIDED_STATE_KEY);
    if (!raw) return start;
    const g = JSON.parse(raw) as Partial<GuidedState>;
    const step = typeof g.step === 'number' ? Math.max(ACCOUNT_STEP, Math.min(READY_STEP, g.step)) : ACCOUNT_STEP;
    const project = g.project && typeof g.project.id === 'string' ? g.project : null;
    const task = project && g.task && typeof g.task.id === 'string' ? g.task : null;
    const skipped = Array.isArray(g.skipped) ? g.skipped.filter((n): n is number => typeof n === 'number') : [];
    const d = project ? g.taskDraft : null;
    const taskDraft =
      d && typeof d.title === 'string' && typeof d.description === 'string'
        ? { title: d.title, description: d.description }
        : noDraft;
    return { step, project, task, skipped, taskDraft };
  } catch {
    return start;
  }
}

export function saveGuided(state: GuidedState, storage: Storage | null = draftStorage()): void {
  try {
    storage?.setItem(GUIDED_STATE_KEY, JSON.stringify(state));
  } catch {
    // No session storage: a reload starts the guided steps over.
  }
}

/**
 * The setup screen entered so far (VM-1858): a reload or a phone switching apps keeps the code and the defaults for
 * this tab. Never the password; dropped once setup succeeded.
 */
export const DRAFT_KEY = 'vm-setup-draft';
export interface SetupDraft {
  code: string;
  defaults: SetupDefaults | null;
}

/** The saved draft, or null (none, unreadable, another shape). */
export function loadDraft(storage: Storage | null = draftStorage()): SetupDraft | null {
  try {
    const raw = storage?.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<SetupDraft>;
    if (typeof d.code !== 'string') return null;
    return { code: d.code, defaults: d.defaults && typeof d.defaults === 'object' ? d.defaults : null };
  } catch {
    return null;
  }
}

export function saveDraft(draft: SetupDraft | null, storage: Storage | null = draftStorage()): void {
  try {
    if (draft) storage?.setItem(DRAFT_KEY, JSON.stringify(draft));
    else storage?.removeItem(DRAFT_KEY);
  } catch {
    // No session storage: a reload starts over.
  }
}

/** First-run defaults (VM-1658): the browser's time zone, the address the wizard was opened at, the scheduler. */
export interface SetupDefaults {
  timezone: string;
  ui_url: string;
  /** null = untouched: the master's current switch (`AuthSetupInfo.scheduler`) stays. */
  scheduler: 'on' | 'off' | null;
}

/** What the browser says: its IANA time zone and this page's origin (empty when unknown, e.g. server rendering). */
export function browserDefaults(): SetupDefaults {
  let timezone = '';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  } catch {
    // No Intl time zone: the owner types it or leaves it empty (UTC).
  }
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return { timezone, ui_url: origin, scheduler: null };
}

/** Why the defaults cannot be sent (a malformed URL or time zone), else null; empty fields are simply not set. */
export function setupDefaultsProblem(d: SetupDefaults): string | null {
  const tz = d.timezone.trim();
  if (tz) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
    } catch {
      return `Unknown time zone ${tz}: use an IANA name such as Europe/Lisbon.`;
    }
  }
  const url = d.ui_url.trim();
  if (url && !/^https?:\/\/[^\s/]+/.test(url)) return 'The address must be an http(s) URL.';
  return null;
}

/** The setup body's defaults: empty fields are left out (the master keeps its own default). */
export function setupDefaultsBody(d: SetupDefaults): {
  timezone?: string;
  ui_url?: string;
  scheduler?: 'on' | 'off';
} {
  const tz = d.timezone.trim();
  const url = d.ui_url.trim().replace(/\/+$/, '');
  return {
    ...(tz ? { timezone: tz } : {}),
    ...(url ? { ui_url: url } : {}),
    ...(d.scheduler ? { scheduler: d.scheduler } : {}),
  };
}

/** The first task's title and description for a new project (step 4's prefill). */
export function firstTaskPrefill(
  form: Pick<FirstProjectForm, 'source' | 'description' | 'name'>,
  sample: TaskDraft | null,
): TaskDraft {
  if (form.source === 'description') {
    return {
      title: `Plan ${form.name.trim() || 'the project'} and build its first step`,
      description:
        `${form.description.trim()}\n\nRead this description, build the smallest useful first step, and file the ` +
        'rest of the work as tasks.',
    };
  }
  if (sample) return sample;
  return {
    title: 'Add a README that says what this project is for',
    description: 'Write a short README: what the project does, how to run it, and how to work on it.',
  };
}

/** The body that adds the first task: ready to run; an empty description is left out. */
export function firstTaskBody(draft: TaskDraft): { title: string; description?: string; status: 'ready' } {
  return {
    title: draft.title.trim(),
    ...(draft.description ? { description: draft.description } : {}),
    status: 'ready',
  };
}

const PASSWORD_MIN = 8;

const field =
  'h-9 w-full rounded-md border border-bd bg-s1 px-3 text-tx placeholder:text-tx3 max-md:h-12 max-md:text-[15px]';
const primary =
  'inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-ac px-4 font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:order-first max-md:h-12 max-md:w-full max-md:text-[15px]';
const secondary =
  'inline-flex h-9 items-center justify-center rounded-md border border-bd bg-s2 px-4 text-tx hover:bg-s3 disabled:opacity-60 max-md:h-[50px]';
/** Back and Skip of the footer (VM-2805): buttons on desktop, small text buttons on one line under the main one on phones. */
const footerSide =
  'inline-flex h-9 items-center justify-center rounded-md border border-bd bg-s2 px-4 text-tx hover:bg-s3 disabled:opacity-60 max-md:h-11 max-md:border-transparent max-md:bg-transparent max-md:px-3 max-md:text-tx2';

export function SetupWizard({
  resume = false,
  onGuided,
  onDone,
}: {
  /** Setup is done: continue with the guided steps where this tab left them. */
  resume?: boolean;
  /** The setup request succeeded: the gate keeps the wizard for the guided steps. */
  onGuided?: () => void;
  /** The guided steps finished or were skipped (the page's address may have been set to where to go). */
  onDone?: () => void;
} = {}) {
  const client = useQueryClient();
  const info = useQuery({
    queryKey: SETUP_INFO_KEY,
    queryFn: () => api.ops.getAuthSetup() as Promise<AuthSetupInfo>,
    staleTime: Infinity,
    retry: 1,
    enabled: !resume,
  });
  // A reload before the setup request keeps what was entered (VM-1858); after it, where the guided steps were.
  const [draft] = useState(() => (resume ? null : loadDraft()));
  const [guided] = useState(() => (resume ? loadGuided() : null));
  const [step, setStep] = useState(guided?.step ?? SETUP_STEP);
  // Templates need a signed-in owner: none before the setup request is done (VM-1981).
  const templates = useTemplates({ enabled: step > SETUP_STEP });
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(() => new Set(guided?.skipped ?? []));
  const markSkipped = (i: number, on: boolean) =>
    setSkipped((prev) => {
      const next = new Set(prev);
      if (on) next.add(i);
      else next.delete(i);
      return next;
    });
  const [project, setProject] = useState<GuidedState['project']>(guided?.project ?? null);
  const [task, setTask] = useState<GuidedState['task']>(guided?.task ?? null);
  const [taskDraft, setTaskDraft] = useState<TaskDraft>(guided?.taskDraft ?? { title: '', description: '' });
  useEffect(() => {
    if (step > SETUP_STEP) saveGuided({ step, project, task, skipped: [...skipped], taskDraft });
  }, [step, project, task, skipped, taskDraft]);
  const [form, setForm] = useState<FirstProjectForm>({
    source: 'new',
    name: '',
    description: '',
    url: '',
    credential: null,
    template: 'generic',
    sample: false,
  });
  const projectBody = firstProjectBody(form);
  // An existing repository is tested before the project is created (VM-2185).
  const remote = useRemoteCheck(remoteTestBody(form));
  /** Ends the guided steps; `to` = the address the app opens at (a run, a fix page), else where it was. */
  const finish = (to?: string) => {
    setGuided(false);
    if (to && typeof window !== 'undefined') window.history.replaceState(null, '', to);
    // The setup answer seeded `/auth/me` without `first_run` (VM-1678): fetch it again, so the dashboard's first-run
    // checklist shows right away instead of after the cache's minute.
    void client.invalidateQueries({ queryKey: ME_KEY });
    onDone?.();
  };
  const createProject = useMutation({
    mutationFn: () =>
      api.ops.createProject({ body: ('body' in projectBody ? projectBody.body : {}) as never }) as Promise<Project>,
    onSuccess: (p) => {
      void client.invalidateQueries({ queryKey: ['projects'] });
      setProject({ id: p.id, slug: p.slug, name: p.name });
      const sample = templates.data?.find((t) => t.name === form.template)?.sample_task ?? null;
      setTaskDraft(firstTaskPrefill(form, sample));
      markSkipped(PROJECT_STEP, false);
      setStep(TASK_STEP);
    },
  });
  const createTask = useMutation({
    mutationFn: () =>
      api.ops.createTask({
        params: { id: project!.id },
        body: firstTaskBody(taskDraft),
      }) as Promise<Task>,
    onSuccess: (t) => {
      void client.invalidateQueries({ queryKey: ['tasks'] });
      setTask({ id: t.id, key: t.key, title: t.title });
      markSkipped(TASK_STEP, false);
      setStep(READY_STEP);
    },
  });
  const [code, setCode] = useState(draft?.code ?? '');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [defaults, setDefaults] = useState<SetupDefaults>(() => draft?.defaults ?? browserDefaults());
  useEffect(() => {
    if (step === SETUP_STEP && !resume) saveDraft({ code, defaults });
  }, [step, code, defaults, resume]);
  const defaultsProblem = setupDefaultsProblem(defaults);
  const setup = useMutation({
    mutationFn: () =>
      api.ops.authSetup({
        // No tools and no git choice (VM-1750): the master's recommended list and the installer's provider stay.
        body: { password, setup_code: code, ...setupDefaultsBody(defaults) },
      }) as Promise<AuthMe>,
    onSuccess: (me) => {
      // Signed in: the guided steps follow; the gate keeps the wizard while the flag is set.
      saveDraft(null);
      setGuided(true);
      onGuided?.();
      setStep(ACCOUNT_STEP);
      client.setQueryData(ME_KEY, me);
    },
  });
  const wizardAccounts = useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    enabled: step >= ACCOUNT_STEP,
  });
  const hasAccount = (wizardAccounts.data ?? []).length > 0;
  const [addingAccount, setAddingAccount] = useState(false);
  const accountsConfirmed = (wizardAccounts.data ?? []).some(loginConfirmed);
  const short = password !== '' && password.length < PASSWORD_MIN;
  const mismatch = repeat !== '' && repeat !== password;
  const busy = setup.isPending || createProject.isPending || createTask.isPending || remote.pending;
  const canContinue =
    !busy &&
    [
      code.replace(/[\s-]/g, '').length > 0 &&
        password.length >= PASSWORD_MIN &&
        repeat === password &&
        defaultsProblem === null,
      hasAccount,
      project !== null || !('problem' in projectBody),
      project !== null && taskDraft.title.trim().length > 0,
      false,
    ][step]!;
  const next = (e: FormEvent) => {
    e.preventDefault();
    if (!canContinue) return;
    if (step === SETUP_STEP) setup.mutate();
    else if (step === PROJECT_STEP && !project) void remote.gate().then((go) => go && createProject.mutate());
    else if (step === TASK_STEP && !task) createTask.mutate();
    else {
      // Continue on the AI account step without a confirmed login counts as skipped, not done (VM-1855).
      if (step === ACCOUNT_STEP) markSkipped(step, !accountsConfirmed);
      setStep(step === PROJECT_STEP && task ? READY_STEP : step + 1);
    }
  };
  const skip = () => {
    if (step === READY_STEP) return finish();
    const to = skipStep(step, { account: accountsConfirmed, project: project !== null, task: task !== null });
    for (const [i, on] of to.marks) markSkipped(i, on);
    setStep(to.step);
  };
  const continueLabel =
    step === SETUP_STEP
      ? setup.isPending
        ? 'Setting up…'
        : 'Set up and sign in'
      : step === PROJECT_STEP && !project
        ? createProject.isPending
          ? 'Creating…'
          : remote.pending
            ? 'Testing access…'
            : remote.blocked
              ? 'Create anyway'
              : 'Create project'
        : step === TASK_STEP && !task
          ? createTask.isPending
            ? 'Adding…'
            : 'Add task'
          : `Continue — ${(STEPS[step + 1] ?? STEPS[READY_STEP]).toLowerCase()}`;
  // Only on the step it belongs to: a refused project is not a problem of the ready check (VM-2525).
  const error =
    setup.error ?? (step === PROJECT_STEP ? createProject.error : step === TASK_STEP ? createTask.error : null);

  const body = (content: ReactNode) => (
    <section aria-label={STEPS[step]} className="flex flex-1 flex-col gap-3 px-6 py-5 max-md:px-4">
      {content}
      {error && !(setup.error && isCodeError(setup.error)) ? (
        <p role="alert" className="text-red">
          {setup.error ? setupError(setup.error) : errorMessage(error)}
        </p>
      ) : null}
    </section>
  );
  /** Phones: the main button at full width, Back and Skip on one line under it, about 110 px in all (VM-2805). */
  const footer = (main: ReactNode, note?: ReactNode) => (
    <footer
      className={`sticky bottom-0 flex items-center gap-3 border-t border-bd bg-s1 px-6 py-3 max-md:flex-wrap max-md:justify-between max-md:gap-y-1 max-md:px-4 ${
        step === SETUP_STEP
          ? 'max-md:pb-[max(12px,env(safe-area-inset-bottom))]'
          : 'max-md:pb-[max(4px,env(safe-area-inset-bottom))]'
      }`}
    >
      {step > ACCOUNT_STEP ? (
        <button
          type="button"
          className={footerSide}
          onClick={() => setStep(step === READY_STEP && !project ? PROJECT_STEP : step - 1)}
          disabled={busy}
        >
          Back
        </button>
      ) : null}
      <p className="flex-1 text-[12px] text-tx3 max-md:hidden">{FOOTNOTES[step]}</p>
      {note}
      {step > SETUP_STEP ? (
        <button type="button" className={`${footerSide} max-md:ml-auto`} disabled={busy} onClick={skip}>
          {step === READY_STEP ? 'Finish later' : 'Skip'}
        </button>
      ) : null}
      {main}
    </footer>
  );

  return (
    <main className="flex min-h-full flex-col items-center bg-bg px-4 py-7 max-md:px-0 max-md:py-0">
      <form
        onSubmit={next}
        noValidate
        className="flex w-full max-w-[720px] flex-col rounded-lg border border-bd bg-s1 max-md:min-h-dvh max-md:rounded-none max-md:border-0"
      >
        <header className="flex flex-col gap-4 border-b border-bd px-6 pt-5 pb-4 max-md:px-4">
          <div className="flex items-center justify-between gap-3">
            <Logo />
            <span className="font-mono text-[12px] text-tx3 md:hidden" aria-hidden="true">
              {`${step + 1} / ${STEPS.length}`}
            </span>
          </div>
          <h1 className="text-[22px] font-[650]">Set up VibeMachine</h1>
          <Stepper step={step} skipped={skipped} />
        </header>
        {step === READY_STEP ? (
          <ReadyCheck
            project={project}
            task={task}
            onStep={(s) => setStep(s === 'account' ? ACCOUNT_STEP : s === 'project' ? PROJECT_STEP : TASK_STEP)}
            onLink={(href) => finish(href)}
            onStarted={(run: Run, p) => finish(`/projects/${encodeURIComponent(p.slug)}/runs/${run.id}`)}
            layout={({ checks, summary, start }) => (
              <>
                {body(
                  <>
                    <h2 className="text-[16px] font-[650]">Ready check</h2>
                    <p className="text-tx2">
                      What the first run needs. Fix what is missing here, or finish now: the dashboard keeps this
                      checklist.
                    </p>
                    {checks}
                  </>,
                )}
                {footer(
                  <button type="button" className={primary} disabled={start.disabled} onClick={start.run}>
                    {start.label}
                  </button>,
                  summary,
                )}
              </>
            )}
          />
        ) : (
          <>
            {body(
              step === SETUP_STEP ? (
                <>
                  <CodeStep
                    code={code}
                    setCode={setCode}
                    error={setup.isError && isCodeError(setup.error)}
                    installKind={info.data?.install_kind ?? null}
                  />
                  <PasswordStep
                    password={password}
                    setPassword={setPassword}
                    repeat={repeat}
                    setRepeat={setRepeat}
                    short={short}
                    mismatch={mismatch}
                    restored={draft !== null && draft.code !== '' && password === ''}
                  />
                  <DefaultsFields
                    value={defaults}
                    scheduler={defaults.scheduler ?? info.data?.scheduler ?? 'on'}
                    onChange={setDefaults}
                    problem={defaultsProblem}
                  />
                  <p className="text-[12px] text-tx3" data-testid="setup-deferred">
                    Later, with defaults: the recommended tools install on every node in the background (Settings ›
                    Tools), new projects keep their repositories on {gitLabel(info.data?.git.provider)} (Integrations
                    adds GitHub, Gitea and others), and notifications are offered after the first run.
                  </p>
                </>
              ) : step === ACCOUNT_STEP ? (
                <AccountStep
                  adding={addingAccount}
                  setAdding={setAddingAccount}
                  onMove={() => finish(IMPORT_SETTINGS_HREF)}
                />
              ) : step === PROJECT_STEP ? (
                project ? (
                  <>
                    <h2 className="text-[16px] font-[650]">First project</h2>
                    <p className="text-tx2">
                      <b className="font-semibold">{project.name}</b> is created.
                    </p>
                  </>
                ) : (
                  <FirstProjectFields
                    form={form}
                    setForm={setForm}
                    problem={'problem' in projectBody ? projectBody.problem : null}
                    showSample={false}
                    withDescription
                    remoteCheck={remote.view}
                  />
                )
              ) : (
                <TaskStep
                  project={project}
                  title={task ? task.title : taskDraft.title}
                  setTitle={(title) => setTaskDraft((d) => ({ ...d, title }))}
                  added={task !== null}
                />
              ),
            )}
            {footer(
              step === ACCOUNT_STEP && !hasAccount ? (
                <button
                  type="button"
                  className={primary}
                  disabled={wizardAccounts.isPending}
                  onClick={() => setAddingAccount(true)}
                >
                  Add an AI account
                </button>
              ) : (
                <button type="submit" className={primary} disabled={!canContinue}>
                  {continueLabel}
                </button>
              ),
            )}
          </>
        )}
      </form>
    </main>
  );
}

const FOOTNOTES = [
  'A new code is printed on every start until setup is done.',
  'Optional: add more accounts later in Integrations › AI.',
  'Optional: the built-in git server keeps a new project’s repositories.',
  'Optional: anything else goes on the board later.',
  'The dashboard keeps this checklist until the first run reaches review.',
] as const;

const GIT_LABELS: Record<string, string> = {
  builtin: 'the built-in git server',
  gitea: 'the Gitea the installer set',
  none: 'their own remote hosts',
};

function gitLabel(provider: string | undefined): string {
  return GIT_LABELS[provider ?? 'builtin'] ?? provider ?? GIT_LABELS.builtin!;
}

function isCodeError(err: unknown): boolean {
  return /setup.code|forbidden/i.test(errorMessage(err));
}

function setupError(err: unknown): string {
  const msg = errorMessage(err);
  if (/rate|429|too many/i.test(msg)) return 'Too many attempts. Wait a minute and try again.';
  if (/already set|409|conflict/i.test(msg)) return 'This master is already set up. Reload the page to sign in.';
  return msg;
}

function Stepper({ step, skipped }: { step: number; skipped: ReadonlySet<number> }) {
  return (
    <>
      <ol className="flex flex-wrap items-center gap-x-5 gap-y-2 max-md:hidden" aria-label="Setup steps">
        {STEPS.map((s, i) => {
          const mark = stepMark(i, step, skipped);
          return (
            <li
              key={s}
              title={mark === 'skipped' ? 'Skipped' : undefined}
              aria-current={i === step ? 'step' : undefined}
              className={`flex items-center gap-2 text-[13px] ${i === step ? 'font-semibold text-tx' : mark === 'done' ? 'text-tx2' : 'text-tx3'}`}
            >
              <span
                className={`inline-flex size-6 items-center justify-center rounded-full font-mono text-[12px] ${
                  mark === 'done'
                    ? 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-green'
                    : i === step
                      ? 'bg-ac text-ac-tx'
                      : mark === 'skipped'
                        ? 'border border-dashed border-bd text-tx3'
                        : 'border border-bd'
                }`}
                aria-hidden="true"
              >
                {mark === 'done' ? <Check size={13} /> : mark === 'skipped' ? '–' : i + 1}
              </span>
              {s}
              {mark ? <span className="sr-only">{`(${mark})`}</span> : null}
            </li>
          );
        })}
      </ol>
      <div
        className="flex gap-1.5 md:hidden"
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={1}
        aria-valuemax={STEPS.length}
        aria-valuenow={step + 1}
      >
        {STEPS.map((s, i) => (
          <span key={s} className={`h-1 flex-1 rounded-full ${i <= step ? 'bg-ac' : 'bg-s3'}`} />
        ))}
      </div>
    </>
  );
}

/** Step 4: the first task, one line (VM-1750); the description comes from the template or the project description. */
function TaskStep({
  project,
  title,
  setTitle,
  added,
}: {
  project: GuidedState['project'];
  title: string;
  setTitle: (v: string) => void;
  added: boolean;
}) {
  return (
    <>
      <h2 className="text-[16px] font-[650]">First task</h2>
      {project ? (
        <>
          <p className="text-tx2">
            One line is enough: the agent reads the project and works it out. Add more tasks on the board later.
          </p>
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Task
            <input
              className={field}
              value={title}
              maxLength={200}
              autoFocus
              autoComplete="off"
              disabled={added}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {added ? <p className="text-[13px] text-tx2">Added to {project.name}, ready for the first run.</p> : null}
        </>
      ) : (
        <p className="text-tx2">A task needs a project: go back one step, or skip to the ready check.</p>
      )}
    </>
  );
}

/** Where the master prints its setup code: the compose service log or the native unit's journal (VM-622). */
// One command per install kind (VM-1658), the same in INSTALL.md and the README.
export const COMPOSE_LOG_CMD = "docker logs vibem-master-1 2>&1 | grep 'Setup code:'";
export const NATIVE_LOG_CMD = "journalctl -u vibemachine-master | grep 'Setup code:'";

function CodeStep({
  code,
  setCode,
  error,
  installKind,
}: {
  code: string;
  setCode: (v: string) => void;
  error: boolean;
  installKind: AuthSetupInfo['install_kind'] | null;
}) {
  return (
    <>
      <h2 className="text-[16px] font-[650]">Enter the setup code</h2>
      <p className="text-tx2">It proves you are the one who installed this master. Find it in the master log:</p>
      {installKind ? (
        <>
          <p className="text-[12px] text-tx3">
            {installKind === 'native' ? 'Native install (systemd)' : 'Docker Compose install'}
          </p>
          <CommandBlock
            text={installKind === 'native' ? NATIVE_LOG_CMD : COMPOSE_LOG_CMD}
            label={installKind === 'native' ? 'Native install log command' : 'Docker Compose log command'}
            wrap="words"
          />
        </>
      ) : (
        <p className="text-[12px] text-tx3">Checking the install type…</p>
      )}
      <label className="vm-label mt-2 block" htmlFor="setup-code">
        Setup code
      </label>
      <input
        id="setup-code"
        aria-label="Setup code"
        autoFocus
        autoComplete="one-time-code"
        spellCheck={false}
        placeholder="XXXX-XXXX-XXXX-XXXX"
        className={`${field} h-[52px] border-2 border-[var(--ac)] font-mono text-[17px] tracking-wider uppercase max-md:h-[52px]`}
        value={code}
        onChange={(e) => setCode(e.target.value)}
        aria-invalid={error}
        aria-describedby="setup-code-help"
      />
      {error ? (
        <p role="alert" className="text-red">
          Wrong setup code: copy it from the master log.
        </p>
      ) : null}
      <p id="setup-code-help" className="text-[12px] text-tx3">
        16 characters, dashes optional. Wrong guesses are rate limited.
      </p>
    </>
  );
}

function PasswordStep(p: {
  password: string;
  setPassword: (v: string) => void;
  repeat: string;
  setRepeat: (v: string) => void;
  short: boolean;
  mismatch: boolean;
  /** Back after a reload (VM-1858): the password is never kept, the code and the defaults are. */
  restored?: boolean;
}) {
  return (
    <>
      <h2 className="mt-3 text-[16px] font-[650]">Choose the owner password</h2>
      <p className="text-tx2">It signs you in to this master. Long passphrases are welcome.</p>
      {p.restored ? (
        <p className="text-[13px] text-tx2" data-testid="setup-restored">
          The page was reloaded: enter the password again. Your setup code and defaults are kept.
        </p>
      ) : null}
      <label className="vm-label mt-2 block" htmlFor="new-password">
        Password
      </label>
      <input
        id="new-password"
        type="password"
        autoComplete="new-password"
        className={field}
        value={p.password}
        onChange={(e) => p.setPassword(e.target.value)}
      />
      {p.short ? <p className="text-yellow">At least 8 characters.</p> : null}
      <label className="vm-label mt-2 block" htmlFor="repeat-password">
        Repeat password
      </label>
      <input
        id="repeat-password"
        type="password"
        autoComplete="new-password"
        className={field}
        value={p.repeat}
        onChange={(e) => p.setRepeat(e.target.value)}
      />
      {p.mismatch ? <p className="text-red">The passwords differ.</p> : null}
    </>
  );
}

/** The first-run defaults on the last setup step (VM-1658): shown, editable, with the scheduler note and switch. */
function DefaultsFields({
  value,
  scheduler,
  onChange,
  problem,
}: {
  value: SetupDefaults;
  /** The switch as shown: the owner's choice, else the master's current value. */
  scheduler: 'on' | 'off';
  onChange: (v: SetupDefaults) => void;
  problem: string | null;
}) {
  const edit = (patch: Partial<SetupDefaults>) => onChange({ ...value, ...patch });
  return (
    <fieldset className="mt-2 flex flex-col gap-3 rounded-md border border-bd p-4 max-md:p-3" aria-label="Defaults">
      <legend className="vm-label px-1">Defaults</legend>
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
          Time zone (quiet hours, digest)
          <input
            className={`${field} font-mono`}
            value={value.timezone}
            placeholder="UTC"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => edit({ timezone: e.target.value })}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
          Address of this UI (links in notifications)
          <input
            className={`${field} font-mono`}
            value={value.ui_url}
            placeholder="http://192.0.2.10:3100"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => edit({ ui_url: e.target.value })}
          />
        </label>
      </div>
      <label className="flex cursor-pointer items-start gap-2.5 text-[13px]">
        <input
          type="checkbox"
          role="switch"
          aria-label="Scheduler"
          className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
          checked={scheduler === 'on'}
          onChange={(e) => edit({ scheduler: e.target.checked ? 'on' : 'off' })}
        />
        <span data-testid="setup-scheduler-note">
          {scheduler === 'on'
            ? 'Scheduler on: runs start on their own when tasks are ready (2 at a time) and use your AI accounts.'
            : 'Scheduler off: runs start only when you press Run now. Turn it on later on the dashboard.'}
        </span>
      </label>
      {problem ? <p className="text-[12px] text-red">{problem}</p> : null}
    </fieldset>
  );
}

/**
 * Step 5 (VM-1657): the Accounts page's add dialog with its login flows; the accounts added so far. An owner who moves
 * from another master leaves the wizard for the settings import (VM-2823), which brings the accounts along.
 */
function AccountStep({
  adding,
  setAdding,
  onMove,
}: {
  adding: boolean;
  setAdding: (on: boolean) => void;
  onMove: () => void;
}) {
  const client = useQueryClient();
  const accounts = useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const list = accounts.data ?? [];
  return (
    <>
      <h2 className="text-[16px] font-[650]">Add an AI account</h2>
      <p className="text-tx2">
        Runs work with a Claude or Codex subscription or an API key. Sign in through the provider&apos;s login or paste
        a key; the credential stays in this master&apos;s vault and on the node that runs the session.
      </p>
      {list.length ? (
        <ul className="flex flex-col gap-1.5" aria-label="AI accounts">
          {list.map((a) => (
            <AccountRow key={a.id} account={a} />
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-tx3">{accounts.isPending ? 'Loading…' : 'No account yet.'}</p>
      )}
      {/* The first account is the step's main button, in the footer (VM-2805). */}
      {list.length ? (
        <div>
          <button type="button" className={secondary} onClick={() => setAdding(true)}>
            Add another account
          </button>
        </div>
      ) : null}
      <p className="text-[13px] text-tx3">
        Moving from another master?{' '}
        <button type="button" className="text-blue hover:underline max-md:min-h-11" onClick={onMove}>
          Import its settings
        </button>{' '}
        instead: they bring the AI accounts and integrations along.
      </p>
      {adding ? (
        <AddAccountDialog
          onClose={() => setAdding(false)}
          onCreated={() => void client.invalidateQueries({ queryKey: ACCOUNTS_KEYS.list })}
        />
      ) : null}
    </>
  );
}

/** An account of step 5: ✓ with a confirmed login, else "Login not finished" and Log in (VM-1855). */
function AccountRow({ account: a }: { account: Account }) {
  const [login, setLogin] = useState(false);
  const ok = loginConfirmed(a);
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-md border border-bd px-3 py-2">
      {ok ? <Check size={14} className="text-green" aria-hidden="true" /> : null}
      <span className="font-semibold">{a.name}</span>
      <span className="font-mono text-[12px] text-tx3">{`${a.provider} · ${a.kind}`}</span>
      {ok ? null : (
        <>
          <span className="text-[12px] text-yellow">Login not finished</span>
          <button type="button" className={`${secondary} ml-auto`} onClick={() => setLogin(true)}>
            Log in
          </button>
        </>
      )}
      {login ? <FinishLoginDialog account={a} onClose={() => setLogin(false)} /> : null}
    </li>
  );
}
