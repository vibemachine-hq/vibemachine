/**
 * Auth gate (SPEC §12, DESIGN "Login"): asks `/auth/me`; a fresh master shows the first-run setup wizard (setup code
 * from the master log, password, tools, git provider — tasks 239, 379), an unauthenticated browser the login card,
 * everyone else the app. Trusted networks come back authenticated without a password.
 */
import type { AuthMe } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { Logo } from '../shell/Logo.js';
import { useModal } from '../ui/useModal.js';
import { awaitMaster } from './masterReturn.js';
import { ForgotPasswordHelp, UnreachableHelp } from './RepairHelp.js';
import { lazyPage } from '../ui/lazyPage.js';
import { guidedPending } from './guidedSetup.js';

/** First-run setup (task 379): the 4-step wizard. */
const SetupWizard = lazyPage(() => import('./SetupWizard.js').then((m) => m.SetupWizard), { preload: false });

export const ME_KEY = ['auth', 'me'] as const;

export function useMe() {
  return useQuery({ queryKey: ME_KEY, queryFn: () => api.ops.getAuthMe() as Promise<AuthMe>, staleTime: 60_000 });
}

/** Set by Sign out on this device: the plain sign-in card follows, not the "You were signed out" overlay (VM-2089). */
let signingOut = false;
export function noteSignOut(): void {
  signingOut = true;
}

/**
 * What the gate shows for a signed-in or set-up answer (VM-2089): the app; the sign-in card when nobody was signed in
 * here, or Sign out was pressed here; else the open app under the "You were signed out" overlay.
 */
export function gateView(me: Pick<AuthMe, 'authenticated'>, wasIn: boolean, signedOutHere: boolean) {
  if (me.authenticated) return 'app' as const;
  return wasIn && !signedOutHere ? ('overlay' as const) : ('login' as const);
}

/**
 * `signedOut`: the session ended while the app was open (signed out elsewhere, a password change, expired; VM-2089).
 * The app stays mounted under the sign-in overlay, so the page and what was typed survive the new sign-in.
 */
export function AuthGate({ children }: { children: (me: AuthMe, signedOut: boolean) => ReactNode }) {
  const me = useMe();
  const client = useQueryClient();
  const unreachable = !me.data && !me.isPending;
  // The page loads by itself when the master answers again (VM-2681), without "Loading…" flashing on every try.
  useEffect(() => {
    if (!unreachable) return;
    return awaitMaster(
      (signal) => api.ops.getAuthMe({}, { signal }) as Promise<AuthMe>,
      (answer) => client.setQueryData(ME_KEY, answer),
    );
  }, [unreachable, client]);
  const [guided, setGuided] = useState(guidedPending);
  // The last signed-in answer: the app keeps rendering with it while the overlay asks to sign in again.
  const [last, setLast] = useState<AuthMe | null>(null);
  const data = me.data;
  if (data?.authenticated && !data.setup_required && data !== last) setLast(data);
  if (me.isPending)
    return (
      <CenterCard>
        <p className="text-tx3">Loading…</p>
      </CenterCard>
    );
  // A failed refetch (master restarting) keeps the app on the last answer instead of unmounting it.
  if (!data) {
    return <UnreachablePage error={me.error} onRetry={() => void me.refetch()} />;
  }
  if (data.setup_required) return <SetupWizard onGuided={() => setGuided(true)} />;
  if (!data.authenticated) {
    if (gateView(data, last !== null, signingOut) === 'login' || !last) {
      // Signed out here: the app goes (its data with it), the next sign-in starts fresh.
      signingOut = false;
      if (last) setLast(null);
      return <LoginPage />;
    }
    // Same element positions as below: the app is not remounted when the overlay comes and goes.
    return (
      <>
        {children(last, true)}
        <SignedOutOverlay />
      </>
    );
  }
  // The guided first-run steps after setup (VM-1657): an AI account and the first project.
  if (guided) return <SetupWizard resume onDone={() => setGuided(false)} />;
  return (
    <>
      {children(data, false)}
      {null}
    </>
  );
}

/**
 * The session ended while the app was open (VM-2089): sign in again on top of the page; everything else is inert. After
 * the sign-in every query refetches (the ones that failed with 401 meanwhile too) and live events reconnect.
 */
function SignedOutOverlay() {
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref);
  return (
    <div
      ref={ref}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4"
      style={{ background: 'var(--scrim)' }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="signed-out-title"
        tabIndex={-1}
        className="w-full max-w-[380px] rounded-lg border border-bd bg-s1 p-6 shadow-lg max-md:rounded-xl"
      >
        <LoginForm
          titleId="signed-out-title"
          title="You were signed out"
          intro="This session ended (signed out on another device, a password change, or it expired). Sign in again: this page and what you typed stay as they are."
          refetchAll
        />
      </div>
    </div>
  );
}

export const buttonPrimary =
  'inline-flex h-8 items-center justify-center rounded-md bg-ac px-4 font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:h-[50px] max-md:w-full max-md:text-[15px]';
const field =
  'h-8 w-full rounded-md border border-bd bg-s1 px-3 text-tx placeholder:text-tx3 max-md:h-12 max-md:text-[15px]';

export function CenterCard({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-full items-center justify-center bg-bg p-4">
      <div className="w-full max-w-[380px] rounded-lg border border-bd bg-s1 p-6 max-md:rounded-xl">{children}</div>
    </main>
  );
}

/** No answer from the master at all: Retry, and the commands that repair it on its machine (VM-2880). */
export function UnreachablePage({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <CenterCard>
      <h1 className="mb-2 text-[22px] font-[650]">Cannot reach the master</h1>
      <p className="mb-4 text-tx2">{errorMessage(error)}</p>
      <button type="button" className={buttonPrimary} onClick={onRetry}>
        Retry
      </button>
      <UnreachableHelp />
    </CenterCard>
  );
}

export function LoginPage() {
  return (
    <CenterCard>
      <LoginForm />
    </CenterCard>
  );
}

function LoginForm({
  title = 'Sign in',
  titleId,
  intro = 'Enter the owner password to continue.',
  refetchAll = false,
}: {
  title?: string;
  titleId?: string;
  intro?: string;
  /** Signing in again over the open app (VM-2089): refetch every query, not only `/auth/me`. */
  refetchAll?: boolean;
}) {
  const client = useQueryClient();
  const ip = client.getQueryData<AuthMe>(ME_KEY)?.client_ip ?? null;
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => api.ops.authLogin({ body: { password } }) as Promise<AuthMe>,
    onSuccess: (me) => {
      client.setQueryData(ME_KEY, me);
      if (refetchAll) void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== ME_KEY[0] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password) login.mutate();
  };
  return (
    <form onSubmit={submit} noValidate>
      <Logo />
      <h1 id={titleId} className="mt-5 mb-1 text-[22px] font-[650]">
        {title}
      </h1>
      <p className="mb-5 text-tx2">{intro}</p>
      <label className="vm-label mb-1.5 block" htmlFor="password">
        Password
      </label>
      <input
        id="password"
        type="password"
        autoComplete="current-password"
        autoFocus
        className={field}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        aria-invalid={login.isError}
        aria-describedby={login.isError ? 'login-error' : undefined}
      />
      {login.isError && (
        <p id="login-error" role="alert" className="mt-2 text-red">
          {loginError(login.error)}
        </p>
      )}
      <p className="mt-3 text-tx3">You stay signed in on this device for 48 h after your last visit.</p>
      <button type="submit" className={`${buttonPrimary} mt-5 w-full`} disabled={login.isPending || !password}>
        {login.isPending ? 'Signing in…' : 'Sign in'}
      </button>
      <ForgotPasswordHelp />
      {/* Artboard Login (task 387): where the master sees this sign-in coming from. */}
      {ip ? (
        <p className="mt-4 border-t border-bd pt-3 text-[12px] text-tx3">
          Signing in from <span className="font-mono">{ip}</span> · 5 wrong passwords lock this address for 15 min
        </p>
      ) : null}
    </form>
  );
}

/** Login failure text: remaining attempts after a wrong password, the wait after a lock-out (task 387). */
export function loginError(err: unknown): string {
  if (err instanceof ApiError) {
    const d = (err.details ?? {}) as { remaining_attempts?: number; retry_after_s?: number };
    if (err.status === 429) {
      const min = d.retry_after_s ? Math.max(1, Math.ceil(d.retry_after_s / 60)) : null;
      return min ? `Too many attempts. Try again in ${min} min.` : 'Too many attempts. Wait a minute and try again.';
    }
    if (err.status === 401) {
      const left = d.remaining_attempts;
      if (left === undefined) return 'Wrong password.';
      if (left === 0) return 'Wrong password. Further attempts from this address are locked for a while.';
      return `Wrong password. ${left} attempt${left === 1 ? '' : 's'} left before a lock-out.`;
    }
  }
  const msg = errorMessage(err);
  if (/rate|429|too many/i.test(msg)) return 'Too many attempts. Wait a minute and try again.';
  if (/unauthori|invalid|wrong|password/i.test(msg)) return 'Wrong password.';
  return msg;
}
