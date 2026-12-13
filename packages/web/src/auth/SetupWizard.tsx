/**
 * First-run setup wizard (task 379, artboards SetupWizard / SetupPhone): setup code → owner password → tools every
 * node preinstalls → git provider, then one `POST /auth/setup {password, setup_code, tools, git}`. The catalog, the
 * default list, the deploy-time git provider and the choices come from the public `GET /auth/setup` (only before
 * setup). The git step (task VM-44) offers the built-in server, a Gitea instance (URL, owner, admin token pasted into
 * the vault, "Test connection" with capability badges via `POST /auth/setup/git-test`) or a generic remote host; the
 * choice becomes the default for new projects; "Decide later" keeps the deploy-time one. A wrong code sends the owner
 * back to step 1. Desktop: a step row; phone: "1 / 6" with progress dashes and a pinned Continue.
 * Guided first run (VM-1657): after the setup request the owner is signed in and the wizard goes on with steps 5–6,
 * both skippable — an AI account (the Accounts page's add dialog and its login flows) and the first project (new, or an
 * existing repository URL with its credential; optionally the template's sample task). A session flag keeps the wizard
 * open across a reload until it is finished or skipped; the dashboard checklist takes over from there.
 */
import {
  isSshRemoteUrl,
  repoRemoteProblem,
  type Account,
  type AuthMe,
  type AuthSetupInfo,
  type GitProviderInfo,
  type Project,
  type SecretInput,
  type SetupGitChoice,
} from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { AddAccountDialog } from '../pages/AccountAdd.js';
import { loginConfirmed } from '../pages/AccountLogins.js';
import { ACCOUNTS_KEYS } from '../pages/AccountsPage.js';
import { FinishLoginDialog } from '../pages/FirstRunChecklist.js';
import { CommandBlock } from '../pages/provisions/AddNodeDialog.js';
import { TemplatePicker, useTemplates } from '../pages/templates/Templates.js';
import { CAPABILITIES, providerUrlProblem } from '../pages/settings/GitSettings.js';
import { Logo } from '../shell/Logo.js';
import { SecretField } from '../ui/SecretField.js';

type Tool = AuthSetupInfo['tools'][number];
export type Preset = 'recommended' | 'minimal' | 'none' | 'custom';

export const SETUP_INFO_KEY = ['auth', 'setup'] as const;
const ME_KEY = ['auth', 'me'] as const;
const STEPS = [
  'Setup code',
  'Owner password',
  'Tools to preinstall',
  'Git provider',
  'AI account',
  'First project',
] as const;
/** The step that sends the setup request; the steps after it run signed in (VM-1657). */
const SETUP_STEP = 3;
const ACCOUNT_STEP = SETUP_STEP + 1;

/**
 * How the stepper marks step `i` while on `step` (VM-1855): the code is only `entered` (the server checks it at the
 * finish), a skipped step — or the AI account step left without a confirmed login — is `skipped`, never `done`.
 */
export function stepMark(i: number, step: number, skipped: ReadonlySet<number>): 'entered' | 'done' | 'skipped' | null {
  if (i >= step) return null;
  if (i === 0) return 'entered';
  return skipped.has(i) ? 'skipped' : 'done';
}

/** Session flag (VM-1657): setup is done, the guided steps 5–6 are still open. */
export const GUIDED_KEY = 'vm-guided-setup';
export function guidedPending(): boolean {
  try {
    return sessionStorage.getItem(GUIDED_KEY) === '1';
  } catch {
    return false;
  }
}
function setGuided(on: boolean): void {
  try {
    if (on) sessionStorage.setItem(GUIDED_KEY, '1');
    else sessionStorage.removeItem(GUIDED_KEY);
  } catch {
    // No session storage: the guided steps end with a reload.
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

/** A repo name from a remote URL (`https://host/me/app.git` → `app`), for an existing repository (VM-1657). */
export function repoNameFromUrl(url: string): string {
  const last =
    url
      .trim()
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
      .split(/[/:]/)
      .pop() ?? '';
  const name = last.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
  return name || 'app';
}

export interface FirstProjectForm {
  source: 'new' | 'existing';
  name: string;
  url: string;
  credential: SecretInput | null;
  template: string;
  sample: boolean;
}

/** The `POST /projects` body of the first project, or why it cannot be sent yet (VM-1657). */
export function firstProjectBody(f: FirstProjectForm): { body: Record<string, unknown> } | { problem: string } {
  const name = f.name.trim();
  if (!name) return { problem: 'Name the project.' };
  const body: Record<string, unknown> = { name, ...(f.template !== 'generic' ? { template: f.template } : {}) };
  if (f.sample) body.sample_task = true;
  if (f.source === 'existing') {
    const url = f.url.trim();
    if (!url) return { problem: 'Paste the repository URL.' };
    const problem = repoRemoteProblem(url);
    if (problem) return { problem };
    const value =
      f.credential && typeof f.credential === 'object' && 'value' in f.credential ? f.credential.value.trim() : '';
    body.repos = [
      {
        name: repoNameFromUrl(url),
        role: 'code',
        remote: url,
        ...(value && !isSshRemoteUrl(url) ? { credential: { value } } : {}),
      },
    ];
  }
  return { body };
}
const PASSWORD_MIN = 8;

const PRESET_LABELS: Record<Preset, string> = {
  recommended: 'Recommended',
  minimal: 'Minimal (agents only)',
  none: 'None',
  custom: 'Custom',
};

/** The tool names a preset selects (`custom` keeps the current selection). */
export function presetTools(preset: Preset, tools: readonly Tool[], current: readonly string[]): string[] {
  if (preset === 'recommended') return tools.filter((t) => t.recommended).map((t) => t.name);
  if (preset === 'minimal') return tools.filter((t) => t.recommended && t.category === 'agent').map((t) => t.name);
  if (preset === 'none') return [];
  return [...current];
}

/** Which preset a selection equals (else `custom`). */
export function presetOf(selected: readonly string[], tools: readonly Tool[]): Preset {
  const same = (a: readonly string[]) => a.length === selected.length && a.every((n) => selected.includes(n));
  for (const p of ['recommended', 'minimal', 'none'] as const) if (same(presetTools(p, tools, []))) return p;
  return 'custom';
}

/** `≈ 1.3 GB` / `≈ 420 MB` of the selected tools per node. */
export function sizeLabel(selected: readonly string[], tools: readonly Tool[]): string {
  const mb = tools.filter((t) => selected.includes(t.name)).reduce((s, t) => s + t.size_mb, 0);
  return mb >= 1000 ? `≈ ${(mb / 1024).toFixed(1)} GB` : `≈ ${Math.round(mb)} MB`;
}

const GIT_LABELS: Record<string, string> = {
  builtin: 'Built-in git server',
  gitea: 'Gitea',
  none: 'Generic remote host',
};

/** The wizard's git choice: one of the master's choices, or `keep` = decide later (the deploy-time provider). */
export type GitPick = SetupGitChoice['kind'] | 'keep';

export interface GiteaForm {
  url: string;
  owner: string;
  token: SecretInput | null;
}

/** The `git` of the setup body for a pick (undefined = keep), or a reason it cannot be sent yet. */
export function setupGitChoice(pick: GitPick, form: GiteaForm): SetupGitChoice | undefined | { problem: string } {
  if (pick === 'keep') return undefined;
  if (pick !== 'gitea') return { kind: pick };
  const url = form.url.trim();
  const problem = providerUrlProblem(url);
  if (problem) return { problem };
  const token = form.token && typeof form.token === 'object' && 'value' in form.token ? form.token.value.trim() : '';
  if (!token) return { problem: 'Paste the admin token.' };
  return { kind: 'gitea', url, token, ...(form.owner.trim() ? { owner: form.owner.trim() } : {}) };
}

function isProblem(c: ReturnType<typeof setupGitChoice>): c is { problem: string } {
  return c !== undefined && 'problem' in c;
}

const field =
  'h-9 w-full rounded-md border border-bd bg-s1 px-3 text-tx placeholder:text-tx3 max-md:h-12 max-md:text-[15px]';
const primary =
  'inline-flex h-9 items-center justify-center rounded-md bg-ac px-4 font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:h-[50px] max-md:w-full max-md:text-[15px]';
const secondary =
  'inline-flex h-9 items-center justify-center rounded-md border border-bd bg-s2 px-4 text-tx hover:bg-s3 disabled:opacity-60 max-md:h-[50px]';

export function SetupWizard({
  resume = false,
  onGuided,
  onDone,
}: {
  /** Setup is done: start at the guided steps (VM-1657). */
  resume?: boolean;
  /** The setup request succeeded: the gate keeps the wizard for steps 5–6. */
  onGuided?: () => void;
  /** Steps 5–6 finished or skipped. */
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
  const [step, setStep] = useState(resume ? SETUP_STEP + 1 : 0);
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(() => new Set());
  const markSkipped = (i: number, on: boolean) =>
    setSkipped((prev) => {
      const next = new Set(prev);
      if (on) next.add(i);
      else next.delete(i);
      return next;
    });
  const [project, setProject] = useState<FirstProjectForm>({
    source: 'new',
    name: '',
    url: '',
    credential: null,
    template: 'generic',
    sample: true,
  });
  const projectBody = firstProjectBody(project);
  const finish = () => {
    setGuided(false);
    // The setup answer seeded `/auth/me` without `first_run` (VM-1678): fetch it again, so the dashboard's first-run
    // checklist shows right away instead of after the cache's minute.
    void client.invalidateQueries({ queryKey: ME_KEY });
    onDone?.();
  };
  const createProject = useMutation({
    mutationFn: () =>
      api.ops.createProject({ body: ('body' in projectBody ? projectBody.body : {}) as never }) as Promise<Project>,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['projects'] });
      finish();
    },
  });
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [selected, setSelected] = useState<string[] | null>(null);
  const tools = info.data?.tools ?? [];
  const chosen = selected ?? info.data?.default_tools ?? [];
  const choices = info.data?.git.choices ?? [];
  const deployed = info.data?.git.provider ?? 'builtin';
  const [pick, setPick] = useState<GitPick | null>(null);
  // Default: the deploy-time provider when it can be chosen, else the built-in server (task VM-44).
  const gitPick: GitPick =
    pick ??
    ((choices as string[]).includes(deployed)
      ? (deployed as GitPick)
      : choices.includes('builtin')
        ? 'builtin'
        : 'keep');
  const [gitea, setGitea] = useState<GiteaForm>({ url: '', owner: '', token: null });
  const [defaults, setDefaults] = useState<SetupDefaults>(browserDefaults);
  const defaultsProblem = setupDefaultsProblem(defaults);
  const gitChoice = setupGitChoice(gitPick, gitea);
  const setup = useMutation({
    mutationFn: () =>
      api.ops.authSetup({
        body: {
          password,
          setup_code: code,
          ...(info.data ? { tools: chosen } : {}),
          ...(gitChoice && !isProblem(gitChoice) ? { git: gitChoice } : {}),
          ...setupDefaultsBody(defaults),
        },
      }) as Promise<AuthMe>,
    onSuccess: (me) => {
      // Signed in: the guided steps follow (VM-1657); the gate keeps the wizard while the flag is set.
      setGuided(true);
      onGuided?.();
      setStep(SETUP_STEP + 1);
      client.setQueryData(ME_KEY, me);
    },
    onError: (err) => {
      if (isCodeError(err)) setStep(0);
    },
  });
  const wizardAccounts = useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    enabled: step >= ACCOUNT_STEP,
  });
  const accountsConfirmed = (wizardAccounts.data ?? []).some(loginConfirmed);
  const short = password !== '' && password.length < PASSWORD_MIN;
  const mismatch = repeat !== '' && repeat !== password;
  const canContinue = [
    code.replace(/[\s-]/g, '').length > 0,
    password.length >= PASSWORD_MIN && repeat === password,
    true,
    !setup.isPending && !isProblem(gitChoice) && defaultsProblem === null,
    true,
    !createProject.isPending && !('problem' in projectBody),
  ][step]!;
  const next = (e: FormEvent) => {
    e.preventDefault();
    if (!canContinue) return;
    if (step === SETUP_STEP) setup.mutate();
    else if (step === STEPS.length - 1) createProject.mutate();
    else {
      setup.reset();
      // Continue on the AI account step without a confirmed login counts as skipped, not done (VM-1855).
      if (step === ACCOUNT_STEP) markSkipped(step, !accountsConfirmed);
      setStep(step + 1);
    }
  };
  const continueLabel =
    step === SETUP_STEP
      ? setup.isPending
        ? 'Setting up…'
        : 'Finish setup and sign in'
      : step === STEPS.length - 1
        ? createProject.isPending
          ? 'Creating…'
          : 'Create project and finish'
        : `Continue — ${STEPS[step + 1]!.toLowerCase()}`;
  const guided = step > SETUP_STEP;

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
        <section aria-label={STEPS[step]} className="flex flex-1 flex-col gap-3 px-6 py-5 max-md:px-4">
          {step === 0 ? (
            <CodeStep
              code={code}
              setCode={setCode}
              error={setup.isError && isCodeError(setup.error)}
              installKind={info.data?.install_kind ?? null}
            />
          ) : step === 1 ? (
            <PasswordStep
              password={password}
              setPassword={setPassword}
              repeat={repeat}
              setRepeat={setRepeat}
              short={short}
              mismatch={mismatch}
            />
          ) : step === 2 ? (
            info.data ? (
              <ToolsStep tools={tools} selected={chosen} onChange={setSelected} />
            ) : (
              <p className="text-tx2">
                {info.isPending
                  ? 'Loading the tool catalog…'
                  : 'The tool catalog is not available; nodes install the recommended tools. Change it later in Settings › Tools.'}
              </p>
            )
          ) : step === SETUP_STEP + 1 ? (
            <AccountStep />
          ) : step === SETUP_STEP + 2 ? (
            <ProjectStep
              form={project}
              setForm={setProject}
              problem={'problem' in projectBody ? projectBody.problem : null}
            />
          ) : (
            <GitStep
              provider={deployed}
              choices={choices}
              pick={gitPick}
              setPick={setPick}
              gitea={gitea}
              setGitea={setGitea}
              code={code}
              problem={isProblem(gitChoice) ? gitChoice.problem : null}
              tools={chosen.length}
            />
          )}
          {step === SETUP_STEP ? (
            <DefaultsFields
              value={defaults}
              scheduler={defaults.scheduler ?? info.data?.scheduler ?? 'on'}
              onChange={setDefaults}
              problem={defaultsProblem}
            />
          ) : null}
          {createProject.isError ? (
            <p role="alert" className="text-red">
              {errorMessage(createProject.error)}
            </p>
          ) : null}
          {setup.isError && !isCodeError(setup.error) ? (
            <p role="alert" className="text-red">
              {setupError(setup.error)}
            </p>
          ) : null}
        </section>
        <footer className="sticky bottom-0 flex items-center gap-3 border-t border-bd bg-s1 px-6 py-3 max-md:flex-col-reverse max-md:items-stretch max-md:px-4 max-md:pb-[max(12px,env(safe-area-inset-bottom))]">
          {step > 0 && step !== SETUP_STEP + 1 ? (
            <button
              type="button"
              className={secondary}
              onClick={() => setStep(step - 1)}
              disabled={setup.isPending || createProject.isPending}
            >
              Back
            </button>
          ) : null}
          <p className="flex-1 text-[12px] text-tx3 max-md:hidden">{FOOTNOTES[step]}</p>
          {guided ? (
            <button
              type="button"
              className={secondary}
              disabled={createProject.isPending}
              onClick={() => {
                if (step === STEPS.length - 1) return finish();
                markSkipped(step, true);
                setStep(step + 1);
              }}
            >
              {step === STEPS.length - 1 ? 'Skip and finish' : 'Skip'}
            </button>
          ) : null}
          <button type="submit" className={primary} disabled={!canContinue}>
            {continueLabel}
          </button>
        </footer>
      </form>
    </main>
  );
}

const FOOTNOTES = [
  'A new code is printed on every start until setup is done.',
  'You can change it later in Settings › Security.',
  'Nodes never ask: they receive this list from the master on join.',
  'One request sets everything; you are signed in afterwards.',
  'Optional: add more accounts later in Settings › Accounts.',
  'Optional: the dashboard checklist picks up from here.',
] as const;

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
            // The code is only checked by the server at Finish, so step 1 gets no ✓ before that (task 398).
            <li
              key={s}
              title={
                mark === 'entered' ? 'The code is checked when you finish' : mark === 'skipped' ? 'Skipped' : undefined
              }
              aria-current={i === step ? 'step' : undefined}
              className={`flex items-center gap-2 text-[13px] ${i === step ? 'font-semibold text-tx' : mark === 'done' ? 'text-tx2' : 'text-tx3'}`}
            >
              <span
                className={`inline-flex size-6 items-center justify-center rounded-full font-mono text-[12px] ${
                  mark === 'done'
                    ? 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-green'
                    : i === step
                      ? 'bg-ac text-ac-tx'
                      : mark === 'entered'
                        ? 'border border-bd text-tx2'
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
}) {
  return (
    <>
      <h2 className="text-[16px] font-[650]">Choose the owner password</h2>
      <p className="text-tx2">It signs you in to this master. Long passphrases are welcome.</p>
      <label className="vm-label mt-2 block" htmlFor="new-password">
        Password
      </label>
      <input
        id="new-password"
        type="password"
        autoFocus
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

function ToolsStep({
  tools,
  selected,
  onChange,
}: {
  tools: readonly Tool[];
  selected: readonly string[];
  onChange: (v: string[]) => void;
}) {
  const preset = presetOf(selected, tools);
  const groups = new Map<string, Tool[]>();
  for (const t of tools) groups.set(t.category, [...(groups.get(t.category) ?? []), t]);
  const toggle = (name: string) =>
    onChange(selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name]);
  return (
    <>
      <h2 className="text-[16px] font-[650]">Which tools should every node install right away?</h2>
      <p className="text-tx2">Anything else installs on first use. Change it later in Settings › Tools.</p>
      <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Preset">
        {(['recommended', 'minimal', 'none', 'custom'] as const).map((p) => (
          <button
            key={p}
            type="button"
            role="radio"
            aria-checked={preset === p}
            onClick={() => onChange(presetTools(p, tools, selected))}
            className={`h-8 rounded-md border px-3 text-[12px] max-md:h-10 ${
              preset === p
                ? 'border-[var(--ac)] bg-[color-mix(in_srgb,var(--ac)_10%,transparent)] font-semibold text-tx'
                : 'border-bd bg-s1 text-tx2 hover:text-tx'
            }`}
          >
            {PRESET_LABELS[p]}
          </button>
        ))}
        <span className="ml-auto text-[12px] text-tx2 max-md:ml-0 max-md:w-full">
          {`${selected.length} selected · `}
          <b className="font-mono">{sizeLabel(selected, tools)}</b> per node
        </span>
      </div>
      <div className="flex flex-col gap-3">
        {[...groups.entries()].map(([category, items]) => (
          <fieldset key={category} className="rounded-md border border-bd">
            <legend className="vm-label ml-3 px-1">{category}</legend>
            <ul className="divide-y divide-s3">
              {items.map((t) => (
                <li key={t.name}>
                  <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 hover:bg-s2 max-md:py-3">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
                      checked={selected.includes(t.name)}
                      onChange={() => toggle(t.name)}
                    />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-x-2">
                        <span className="font-mono text-[12px] font-semibold">{t.name}</span>
                        {t.recommended ? <span className="text-[11px] text-ac">★ recommended</span> : null}
                      </span>
                      <span className="text-[12px] text-tx2">{t.description}</span>
                    </span>
                    <span className="shrink-0 text-right font-mono text-[11px] text-tx3">
                      <span className="block">{t.source}</span>
                      <span className="block">{t.size_mb ? `${Math.round(t.size_mb)} MB` : '—'}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        ))}
      </div>
    </>
  );
}

const GIT_HINTS: Record<SetupGitChoice['kind'], string> = {
  builtin: 'Repositories live on this master. Nothing else to run; good for a single machine.',
  gitea: 'Your Gitea creates the repositories, scoped tokens per run and pull requests.',
  none: 'Each project brings its own remote URL (an https credential or an SSH deploy key, added per repo).',
};

function GitStep({
  provider,
  choices,
  pick,
  setPick,
  gitea,
  setGitea,
  code,
  problem,
  tools,
}: {
  provider: string;
  choices: readonly SetupGitChoice['kind'][];
  pick: GitPick;
  setPick: (p: GitPick) => void;
  gitea: GiteaForm;
  setGitea: (f: GiteaForm) => void;
  code: string;
  problem: string | null;
  tools: number;
}) {
  const test = useMutation({
    mutationFn: (git: SetupGitChoice) =>
      api.ops.authSetupGitTest({ body: { setup_code: code, git } }) as Promise<GitProviderInfo>,
  });
  const edit = (patch: Partial<GiteaForm>) => {
    test.reset();
    setGitea({ ...gitea, ...patch });
  };
  const choice = setupGitChoice('gitea', gitea);
  const urlProblem = gitea.url.trim() ? providerUrlProblem(gitea.url.trim()) : null;
  if (choices.length === 0) {
    // A master with a fixed provider (no registry): show it, nothing to choose.
    return (
      <>
        <h2 className="text-[16px] font-[650]">Git provider</h2>
        <p className="text-tx2">Projects keep their repositories here. It was chosen when this master was deployed.</p>
        <div className="flex items-center gap-3 rounded-md border-2 border-[var(--ac)] px-4 py-3">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-semibold">{GIT_LABELS[provider] ?? provider}</span>
            <span className="font-mono text-[12px] text-tx3">{`VIBEM_GIT_PROVIDER=${provider}`}</span>
          </span>
        </div>
        <Summary items={[['Tools to preinstall', tools ? `${tools} per node` : 'none (first use installs)']]} />
      </>
    );
  }
  const options: GitPick[] = [...choices, 'keep'];
  return (
    <>
      <h2 className="text-[16px] font-[650]">Git provider</h2>
      <p className="text-tx2">
        Where new projects keep their repositories. Integrations › Git adds more providers later; each project keeps the
        one it was created with.
      </p>
      <fieldset className="flex flex-col gap-2" aria-label="Git provider">
        {options.map((o) => {
          const on = pick === o;
          return (
            <label
              key={o}
              className={`flex cursor-pointer items-start gap-3 rounded-md border px-4 py-3 ${
                on ? 'border-2 border-[var(--ac)] bg-[color-mix(in_srgb,var(--ac)_6%,transparent)]' : 'border-bd'
              }`}
            >
              <input
                type="radio"
                name="git-provider"
                className="mt-1 size-4 shrink-0 accent-[var(--ac)]"
                checked={on}
                onChange={() => {
                  test.reset();
                  setPick(o);
                }}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2 font-semibold">
                  {o === 'keep' ? 'Decide later' : GIT_LABELS[o]}
                  {o === 'builtin' ? <span className="text-[11px] font-normal text-tx3">default</span> : null}
                  {o === provider ? (
                    <span className="font-mono text-[11px] font-normal text-tx3">{`VIBEM_GIT_PROVIDER=${provider}`}</span>
                  ) : null}
                </span>
                <span className="text-[12px] text-tx2">
                  {o === 'keep'
                    ? `Keep ${GIT_LABELS[provider] ?? provider} for now and choose in Integrations › Git.`
                    : GIT_HINTS[o]}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {pick === 'gitea' ? (
        <div className="flex flex-col gap-3 rounded-md border border-bd p-4 max-md:p-3">
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Gitea URL
            <input
              className={`${field} font-mono`}
              value={gitea.url}
              placeholder="http://gitea.lan:3000"
              autoComplete="off"
              onChange={(e) => edit({ url: e.target.value })}
              aria-invalid={urlProblem !== null}
            />
            {urlProblem ? <span className="text-red">{urlProblem}</span> : null}
          </label>
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Owner (organisation or user; empty = the token&apos;s user)
            <input
              className={field}
              value={gitea.owner}
              maxLength={100}
              autoComplete="off"
              onChange={(e) => edit({ owner: e.target.value })}
            />
          </label>
          <SecretField
            label="Admin token"
            value={gitea.token}
            onChange={(token) => edit({ token })}
            placeholder="Paste the Gitea admin token"
            hint="A Gitea access token of an admin (Site Administration or the user's Settings › Applications)."
            pasteOnly
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={secondary}
              disabled={isProblem(choice) || test.isPending}
              onClick={() => !isProblem(choice) && choice && test.mutate(choice)}
            >
              {test.isPending ? 'Testing…' : 'Test connection'}
            </button>
            {problem && gitea.url.trim() ? <span className="text-[12px] text-tx3">{problem}</span> : null}
          </div>
          <GitTestResult result={test.data} error={test.error} />
        </div>
      ) : null}
      <Summary
        items={[
          ['Tools to preinstall', tools ? `${tools} per node` : 'none (first use installs)'],
          [
            'New projects',
            pick === 'keep'
              ? (GIT_LABELS[provider] ?? provider)
              : pick === 'gitea'
                ? `Gitea${gitea.url.trim() ? ` at ${gitea.url.trim()}` : ''}`
                : GIT_LABELS[pick],
          ],
        ]}
      />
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

/** Step 5 (VM-1657): the Accounts page's add dialog with its login flows; the accounts added so far. */
function AccountStep() {
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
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
      <div>
        <button type="button" className={secondary} onClick={() => setAdding(true)}>
          {list.length ? 'Add another account' : 'Add an AI account'}
        </button>
      </div>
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

/** Step 6 (VM-1657): a new project or an existing repository, a template and its sample task. */
function ProjectStep({
  form,
  setForm,
  problem,
}: {
  form: FirstProjectForm;
  setForm: (f: FirstProjectForm) => void;
  problem: string | null;
}) {
  const templates = useTemplates();
  const sample = templates.data?.find((t) => t.name === form.template)?.sample_task ?? null;
  const edit = (patch: Partial<FirstProjectForm>) => setForm({ ...form, ...patch });
  const url = form.url.trim();
  const ssh = url !== '' && isSshRemoteUrl(url);
  const urlProblem = url ? (repoRemoteProblem(url) ?? null) : null;
  return (
    <>
      <h2 className="text-[16px] font-[650]">First project</h2>
      <p className="text-tx2">A project holds the tasks, the runs and the repositories they work on.</p>
      <fieldset className="flex flex-wrap gap-2" aria-label="Project source">
        {(
          [
            ['new', 'New project', 'Repositories are created for it.'],
            ['existing', 'Existing repository', 'Agents work on a repository you already have.'],
          ] as const
        ).map(([key, label, hint]) => (
          <label
            key={key}
            className={`flex min-w-[220px] flex-1 cursor-pointer items-start gap-3 rounded-md border px-4 py-3 ${
              form.source === key
                ? 'border-2 border-[var(--ac)] bg-[color-mix(in_srgb,var(--ac)_6%,transparent)]'
                : 'border-bd'
            }`}
          >
            <input
              type="radio"
              name="project-source"
              className="mt-1 size-4 shrink-0 accent-[var(--ac)]"
              checked={form.source === key}
              onChange={() => edit({ source: key })}
            />
            <span className="flex flex-col gap-0.5">
              <span className="font-semibold">{label}</span>
              <span className="text-[12px] text-tx2">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="flex flex-col gap-1 text-[12px] text-tx2">
        Name
        <input
          className={field}
          value={form.name}
          maxLength={200}
          placeholder="e.g. Sync Music"
          autoComplete="off"
          onChange={(e) => edit({ name: e.target.value })}
        />
      </label>
      {form.source === 'existing' ? (
        <div className="flex flex-col gap-3 rounded-md border border-bd p-4 max-md:p-3">
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            Repository URL
            <input
              className={`${field} font-mono`}
              value={form.url}
              placeholder="https://git.example.com/me/app.git"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => edit({ url: e.target.value })}
              aria-invalid={urlProblem !== null}
            />
            {urlProblem ? <span className="text-red">{urlProblem}</span> : null}
          </label>
          {ssh ? (
            <p className="text-[12px] text-tx2">
              SSH remotes use the project&apos;s deploy key: add it to the repository from the project&apos;s Settings ›
              Repos after creating it (write access for pushes).
            </p>
          ) : (
            <SecretField
              label="Credential"
              value={form.credential}
              onChange={(credential) => edit({ credential })}
              placeholder="Paste user:password or a token"
              hint="For private http(s) repositories; leave empty for public ones. Only the node uses it."
              pasteOnly
            />
          )}
        </div>
      ) : null}
      <TemplatePicker value={form.template} onChange={(template) => edit({ template })} />
      {sample ? (
        <label className="flex cursor-pointer items-start gap-2.5 text-[13px]">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
            checked={form.sample}
            onChange={(e) => edit({ sample: e.target.checked })}
          />
          <span className="flex flex-col gap-0.5">
            <span>
              Add a sample first task: <b className="font-semibold">{sample.title}</b>
            </span>
            <span className="text-[12px] text-tx3">{sample.description}</span>
          </span>
        </label>
      ) : null}
      {problem && (form.name.trim() || form.url.trim()) ? <p className="text-[12px] text-tx3">{problem}</p> : null}
    </>
  );
}

function GitTestResult({ result, error }: { result: GitProviderInfo | undefined; error: unknown }) {
  if (error) {
    const msg = errorMessage(error);
    return (
      <p role="alert" className="text-[13px] text-red">
        {/setup.code|forbidden/i.test(msg) ? 'Wrong setup code: go back to step 1 and check it.' : msg}
      </p>
    );
  }
  if (!result) return null;
  if (!result.ok) {
    return (
      <p role="alert" className="text-[13px] break-words text-red">
        {`Test failed: ${result.error ?? 'unknown error'}`}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2" role="status">
      <p className="text-[13px] text-green">
        {`Connected${result.version ? ` · Gitea ${result.version}` : ''}${result.owner ? ` · owner ${result.owner}` : ''}`}
      </p>
      <ul className="flex flex-wrap gap-1.5" aria-label="Capabilities">
        {CAPABILITIES.map((c) => {
          const yes = result.capabilities[c.key];
          return (
            <li
              key={c.key}
              title={c.hint}
              className={`rounded-full border px-2 text-[11px] leading-5 ${
                yes
                  ? 'border-[color-mix(in_srgb,var(--green)_40%,transparent)] text-green'
                  : 'border-bd text-tx3 line-through'
              }`}
            >
              {c.label}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Summary({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12px]">
      {items.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-tx3">{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
