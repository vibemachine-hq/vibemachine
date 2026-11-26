/**
 * Auth gate (SPEC §12, DESIGN "Login"): asks `/auth/me`; a fresh master shows first-run setup (password + the setup
 * code from the master log, task 239), an unauthenticated browser the login card, everyone else the app. Trusted
 * networks come back authenticated without a password.
 */
import type { AuthMe } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Logo } from '../shell/Logo.js';

export const ME_KEY = ['auth', 'me'] as const;

export function useMe() {
  return useQuery({ queryKey: ME_KEY, queryFn: () => api.ops.getAuthMe() as Promise<AuthMe>, staleTime: 60_000 });
}

export function AuthGate({ children }: { children: (me: AuthMe) => ReactNode }) {
  const me = useMe();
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
  if (me.data.setup_required) return <SetupPage />;
  if (!me.data.authenticated) return <LoginPage />;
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
        <p className="mb-5 text-tx2">You are outside a trusted network: enter the owner password.</p>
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
      </form>
    </CenterCard>
  );
}

function loginError(err: unknown): string {
  const msg = errorMessage(err);
  if (/rate|429|too many/i.test(msg)) return 'Too many attempts. Wait a minute and try again.';
  if (/unauthori|invalid|wrong|password/i.test(msg)) return 'Wrong password.';
  return msg;
}

export function SetupPage() {
  const client = useQueryClient();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [code, setCode] = useState('');
  const mismatch = repeat !== '' && repeat !== password;
  // PASSWORD_MIN_LENGTH of the shared auth schema (kept out of the bundle: it lives beside zod).
  const short = password !== '' && password.length < 8;
  const setup = useMutation({
    mutationFn: () => api.ops.authSetup({ body: { password, setup_code: code } }) as Promise<AuthMe>,
    onSuccess: (me) => client.setQueryData(ME_KEY, me),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!mismatch && !short && password && code) setup.mutate();
  };
  return (
    <CenterCard>
      <form onSubmit={submit} noValidate>
        <Logo />
        <h1 className="mt-5 mb-1 text-[22px] font-[650]">Set up VibeMachine</h1>
        <p className="mb-5 text-tx2">
          Choose the owner password. The setup code is printed in the master log (
          <span className="font-mono text-[12px] whitespace-nowrap">docker compose logs master</span>).
        </p>
        <label className="vm-label mb-1.5 block" htmlFor="setup-code">
          Setup code
        </label>
        <input
          id="setup-code"
          className={`${field} font-mono`}
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <label className="vm-label mt-4 mb-1.5 block" htmlFor="new-password">
          Password
        </label>
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          className={field}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {short && <p className="mt-1.5 text-yellow">At least 8 characters.</p>}
        <label className="vm-label mt-4 mb-1.5 block" htmlFor="repeat-password">
          Repeat password
        </label>
        <input
          id="repeat-password"
          type="password"
          autoComplete="new-password"
          className={field}
          value={repeat}
          onChange={(e) => setRepeat(e.target.value)}
        />
        {mismatch && <p className="mt-1.5 text-red">The passwords differ.</p>}
        {setup.isError && (
          <p role="alert" className="mt-3 text-red">
            {/setup.code|forbidden/i.test(errorMessage(setup.error))
              ? 'Wrong setup code: copy it from the master log.'
              : errorMessage(setup.error)}
          </p>
        )}
        <button
          type="submit"
          className={`${buttonPrimary} mt-5 w-full`}
          disabled={setup.isPending || !password || !code || mismatch || short}
        >
          {setup.isPending ? 'Setting up…' : 'Set password and sign in'}
        </button>
      </form>
    </CenterCard>
  );
}
