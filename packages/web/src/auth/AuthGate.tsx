/**
 * Auth gate (SPEC §12, DESIGN "Login"): asks `/auth/me`; a fresh master shows the first-run setup wizard (setup code
 * from the master log, password, tools, git provider — tasks 239, 379), an unauthenticated browser the login card,
 * everyone else the app. Trusted networks come back authenticated without a password.
 */
import type { AuthMe } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { Logo } from '../shell/Logo.js';
import { guidedPending, SetupWizard } from './SetupWizard.js';

export const ME_KEY = ['auth', 'me'] as const;

export function useMe() {
  return useQuery({ queryKey: ME_KEY, queryFn: () => api.ops.getAuthMe() as Promise<AuthMe>, staleTime: 60_000 });
}

export function AuthGate({ children }: { children: (me: AuthMe) => ReactNode }) {
  const me = useMe();
  const [guided, setGuided] = useState(guidedPending);
  if (me.isPending)
    return (
      <CenterCard>
        <p className="text-tx3">Loading…</p>
      </CenterCard>
    );
  if (me.isError) {
    return (
      <CenterCard>
        <h1 className="mb-2 text-[22px] font-[650]">Cannot reach the master</h1>
        <p className="mb-4 text-tx2">{errorMessage(me.error)}</p>
        <button type="button" className={buttonPrimary} onClick={() => void me.refetch()}>
          Retry
        </button>
      </CenterCard>
    );
  }
  if (me.data.setup_required) return <SetupPage onGuided={() => setGuided(true)} />;
  if (!me.data.authenticated) return <LoginPage />;
  // The guided first-run steps after setup (VM-1657): an AI account and the first project.
  if (guided) return <SetupWizard resume onDone={() => setGuided(false)} />;
  return <>{children(me.data)}</>;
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

export function LoginPage() {
  const client = useQueryClient();
  const ip = client.getQueryData<AuthMe>(ME_KEY)?.client_ip ?? null;
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => api.ops.authLogin({ body: { password } }) as Promise<AuthMe>,
    onSuccess: (me) => client.setQueryData(ME_KEY, me),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password) login.mutate();
  };
  return (
    <CenterCard>
      <form onSubmit={submit} noValidate>
        <Logo />
        <h1 className="mt-5 mb-1 text-[22px] font-[650]">Sign in</h1>
        <p className="mb-5 text-tx2">Enter the owner password to continue.</p>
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
        {/* Artboard Login (task 387): where the master sees this sign-in coming from. */}
        {ip ? (
          <p className="mt-4 border-t border-bd pt-3 text-[12px] text-tx3">
            Signing in from <span className="font-mono">{ip}</span> · 5 wrong passwords lock this address for 15 min
          </p>
        ) : null}
      </form>
    </CenterCard>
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

/** First-run setup (task 379): the 4-step wizard. */
export const SetupPage = SetupWizard;
