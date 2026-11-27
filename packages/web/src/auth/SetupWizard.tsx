/**
 * First-run setup wizard (task 379, artboards SetupWizard / SetupPhone): setup code → owner password → tools every
 * node preinstalls → git provider, then one `POST /auth/setup {password, setup_code, tools}`. The catalog, the default
 * list and the deploy-time git provider come from the public `GET /auth/setup` (only before setup). A wrong code sends
 * the owner back to step 1. Desktop: a step row; phone: "1 / 4" with progress dashes and a pinned Continue.
 */
import type { AuthMe, AuthSetupInfo } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Logo } from '../shell/Logo.js';

type Tool = AuthSetupInfo['tools'][number];
export type Preset = 'recommended' | 'minimal' | 'none' | 'custom';

export const SETUP_INFO_KEY = ['auth', 'setup'] as const;
const ME_KEY = ['auth', 'me'] as const;
const STEPS = ['Setup code', 'Owner password', 'Tools to preinstall', 'Git provider'] as const;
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
};

const field =
  'h-9 w-full rounded-md border border-bd bg-s1 px-3 text-tx placeholder:text-tx3 max-md:h-12 max-md:text-[15px]';
const primary =
  'inline-flex h-9 items-center justify-center rounded-md bg-ac px-4 font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:h-[50px] max-md:w-full max-md:text-[15px]';
const secondary =
  'inline-flex h-9 items-center justify-center rounded-md border border-bd bg-s2 px-4 text-tx hover:bg-s3 disabled:opacity-60 max-md:h-[50px]';

export function SetupWizard() {
  const client = useQueryClient();
  const info = useQuery({
    queryKey: SETUP_INFO_KEY,
    queryFn: () => api.ops.getAuthSetup() as Promise<AuthSetupInfo>,
    staleTime: Infinity,
    retry: 1,
  });
  const [step, setStep] = useState(0);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [selected, setSelected] = useState<string[] | null>(null);
  const tools = info.data?.tools ?? [];
  const chosen = selected ?? info.data?.default_tools ?? [];
  const setup = useMutation({
    mutationFn: () =>
      api.ops.authSetup({
        body: { password, setup_code: code, ...(info.data ? { tools: chosen } : {}) },
      }) as Promise<AuthMe>,
    onSuccess: (me) => client.setQueryData(ME_KEY, me),
    onError: (err) => {
      if (isCodeError(err)) setStep(0);
    },
  });
  const short = password !== '' && password.length < PASSWORD_MIN;
  const mismatch = repeat !== '' && repeat !== password;
  const canContinue = [
    code.replace(/[\s-]/g, '').length > 0,
    password.length >= PASSWORD_MIN && repeat === password,
    true,
    !setup.isPending,
  ][step]!;
  const next = (e: FormEvent) => {
    e.preventDefault();
    if (!canContinue) return;
    if (step < STEPS.length - 1) {
      setup.reset();
      setStep(step + 1);
    } else setup.mutate();
  };
  const continueLabel =
    step === STEPS.length - 1
      ? setup.isPending
        ? 'Setting up…'
        : 'Finish setup and sign in'
      : `Continue — ${STEPS[step + 1]!.toLowerCase()}`;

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
          <Stepper step={step} />
        </header>
        <section aria-label={STEPS[step]} className="flex flex-1 flex-col gap-3 px-6 py-5 max-md:px-4">
          {step === 0 ? (
            <CodeStep code={code} setCode={setCode} error={setup.isError && isCodeError(setup.error)} />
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
          ) : (
            <GitStep provider={info.data?.git.provider ?? 'builtin'} tools={chosen.length} />
          )}
          {setup.isError && !isCodeError(setup.error) ? (
            <p role="alert" className="text-red">
              {setupError(setup.error)}
            </p>
          ) : null}
        </section>
        <footer className="sticky bottom-0 flex items-center gap-3 border-t border-bd bg-s1 px-6 py-3 max-md:flex-col-reverse max-md:items-stretch max-md:px-4 max-md:pb-[max(12px,env(safe-area-inset-bottom))]">
          {step > 0 ? (
            <button type="button" className={secondary} onClick={() => setStep(step - 1)} disabled={setup.isPending}>
              Back
            </button>
          ) : null}
          <p className="flex-1 text-[12px] text-tx3 max-md:hidden">{FOOTNOTES[step]}</p>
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

function Stepper({ step }: { step: number }) {
  return (
    <>
      <ol className="flex flex-wrap items-center gap-x-5 gap-y-2 max-md:hidden" aria-label="Setup steps">
        {STEPS.map((s, i) => (
          // The code is only checked by the server at Finish, so step 1 gets no ✓ before that (task 398).
          <li
            key={s}
            title={i === 0 && i < step ? 'The code is checked when you finish' : undefined}
            aria-current={i === step ? 'step' : undefined}
            className={`flex items-center gap-2 text-[13px] ${i === step ? 'font-semibold text-tx' : i < step ? 'text-tx2' : 'text-tx3'}`}
          >
            <span
              className={`inline-flex size-6 items-center justify-center rounded-full font-mono text-[12px] ${
                i === 0 && i < step
                  ? 'border border-bd text-tx2'
                  : i < step
                    ? 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-green'
                    : i === step
                      ? 'bg-ac text-ac-tx'
                      : 'border border-bd'
              }`}
              aria-hidden="true"
            >
              {i > 0 && i < step ? <Check size={13} /> : i + 1}
            </span>
            {s}
            {i < step ? <span className="sr-only">{i === 0 ? '(entered)' : '(done)'}</span> : null}
          </li>
        ))}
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

function CodeStep({ code, setCode, error }: { code: string; setCode: (v: string) => void; error: boolean }) {
  return (
    <>
      <h2 className="text-[16px] font-[650]">Enter the setup code</h2>
      <p className="text-tx2">It proves you are the one who installed this master. Find it in the master log:</p>
      <pre className="rounded-md break-all whitespace-pre-wrap bg-[#14171C] px-3 py-2.5 font-mono text-[12px] leading-5 text-[#E7E9EC]">
        <span className="text-[#8B94A1]">$ </span>
        {'docker compose logs master | grep "setup code"'}
      </pre>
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

function GitStep({ provider, tools }: { provider: string; tools: number }) {
  return (
    <>
      <h2 className="text-[16px] font-[650]">Git provider</h2>
      <p className="text-tx2">Projects keep their repositories here. It was chosen when this master was deployed.</p>
      <div className="flex items-center gap-3 rounded-md border-2 border-[var(--ac)] bg-[color-mix(in_srgb,var(--ac)_6%,transparent)] px-4 py-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-semibold">{GIT_LABELS[provider] ?? provider}</span>
          <span className="font-mono text-[12px] text-tx3">{`VIBEM_GIT_PROVIDER=${provider}`}</span>
        </span>
        <span className="rounded-full bg-[color-mix(in_srgb,var(--green)_15%,transparent)] px-2 text-[11px] leading-5 font-semibold text-green">
          active
        </span>
      </div>
      <p className="text-[12px] text-tx3">
        Settings › Git shows its capabilities and tests remotes. Adding more providers and choosing one per project
        comes with a later release.
      </p>
      <Summary items={[['Tools to preinstall', tools ? `${tools} per node` : 'none (first use installs)']]} />
    </>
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
