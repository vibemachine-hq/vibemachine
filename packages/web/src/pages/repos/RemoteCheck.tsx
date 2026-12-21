/**
 * Access test of an existing repository before it becomes a project (VM-2185): New project and the setup wizard's
 * first-project step run `git ls-remote` from the master (`POST /git/remote-access`) with the URL and the credential
 * or key the form holds when the owner presses Create. Ok: the project is created. Not found, authentication
 * required, an untrusted SSH host, unreachable, a push the remote refuses (VM-2184): the answer and its fix are shown under the URL and the button becomes
 * "Create anyway" until the URL or the credential changes. An ssh remote without a key gets only its host key
 * checked (runs use the project deploy key, which exists only after creating; the key field says so).
 */
import { useMutation } from '@tanstack/react-query';
import type { RepoAccessResult, SecretInput } from '@vibem/shared';
import { CircleCheck } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { ErrorLine } from '../../ui/kit.js';
import { AccessResult } from './RepoAccess.js';

type Target = { remote: string; credential?: SecretInput };
type Checked = { key: string; result?: RepoAccessResult; error?: unknown };

/** Good enough to create without asking: access ok, or an ssh remote without a key whose host is trusted. */
export const accessPasses = (r: RepoAccessResult) => r.ok || r.error?.code === 'no_key';

/** The fix for a failed test, in the owner's terms. */
export function accessFix(r: RepoAccessResult): string | null {
  const ssh = r.transport === 'ssh';
  // The remote reads but refuses to take pushes (VM-2184): runs would clone, work and fail at the push.
  if (!r.error && r.write?.state === 'refused') {
    return ssh
      ? 'Give this key write access on the remote (a deploy key with write access), or give another key.'
      : 'Paste a credential that can push to this repository (a token with write access, e.g. Gitea write:repository or GitHub Contents: write).';
  }
  switch (r.error?.code) {
    case 'auth_failed':
      return ssh
        ? 'Add the public key below on the remote as a deploy key with write access, or give another key.'
        : 'Paste a credential that can read and push this repository (user:password or an access token), or check the one given; also check the owner and name in the URL (some hosts refuse unknown repositories this way).';
    case 'not_found':
      return ssh
        ? 'Check the owner and name in the URL. A private repository also answers this when the remote does not know the key.'
        : 'Check the owner and name in the URL. A private repository also answers this when the credential is missing or cannot see it.';
    case 'host_key_unknown':
    case 'host_key_changed':
      return 'Check a fingerprint with the server’s owner, then Trust it.';
    case 'unreachable':
      return 'Check the host name and port: the master must reach the host (DNS, firewall, VPN).';
    case 'failed':
      return 'Check the URL.';
    default:
      return null;
  }
}

export interface RemoteCheck {
  /** Runs the test when this URL and credential have none yet; true = go on and create. */
  gate(): Promise<boolean>;
  pending: boolean;
  /** The last test of this URL and credential failed: the button reads "Create anyway". */
  blocked: boolean;
  view: ReactNode;
}

/** `target` = what to test (null: nothing, e.g. a new repository); `gitProvider` = the provider the project goes to. */
export function useRemoteCheck(target: Target | null, gitProvider?: string): RemoteCheck {
  const key = target ? JSON.stringify([target.remote, target.credential ?? null, gitProvider ?? null]) : null;
  const [checked, setChecked] = useState<Checked | null>(null);
  const test = useMutation({
    mutationFn: ({ t, accept }: { t: Target; accept?: string }) =>
      api.ops.testRemoteAccess({
        body: {
          remote: t.remote,
          ...(t.credential ? { credential: t.credential } : {}),
          ...(gitProvider ? { git_provider: gitProvider } : {}),
          ...(accept ? { accept_host_key: accept } : {}),
        },
      }) as Promise<RepoAccessResult>,
  });
  const run = async (t: Target, k: string, accept?: string): Promise<boolean> => {
    try {
      const result = await test.mutateAsync({ t, ...(accept ? { accept } : {}) });
      setChecked({ key: k, result });
      return accessPasses(result);
    } catch (error) {
      setChecked({ key: k, error });
      return false;
    }
  };
  // An answer for another URL or credential is stale: it is neither shown nor counted.
  const fresh = checked && checked.key === key ? checked : null;
  const blocked = Boolean(fresh && (fresh.error || (fresh.result && !accessPasses(fresh.result))));
  const gate = async () => {
    if (!target || !key) return true;
    // Tested already: ok creates, a failure shown means the owner pressed "Create anyway".
    if (fresh) return true;
    return run(target, key);
  };
  const view =
    fresh && target && key ? (
      <RemoteCheckView
        {...(fresh.result ? { result: fresh.result } : {})}
        error={fresh.error}
        blocked={blocked}
        pending={test.isPending}
        onTrust={(fp) => void run(target, key, fp)}
      />
    ) : null;
  return { gate, pending: test.isPending, blocked, view };
}

/** The answer of a test under the URL: ok, or what failed with its fix and what "Create anyway" means. */
export function RemoteCheckView({
  result: r,
  error,
  blocked,
  pending,
  onTrust,
}: {
  result?: RepoAccessResult;
  error?: unknown;
  blocked: boolean;
  pending: boolean;
  onTrust: (fingerprint: string) => void;
}) {
  const fix = r ? accessFix(r) : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-[13px]" data-testid="remote-check" aria-live="polite">
      {error ? (
        <ErrorLine className="text-[12px]">{`Access test failed: ${errorMessage(error)}`}</ErrorLine>
      ) : r && r.error?.code === 'no_key' ? (
        <span className="flex items-center gap-1.5 text-[12px] text-tx2" role="status">
          <CircleCheck size={14} className="text-green" aria-hidden="true" />
          The SSH host is trusted. Access is tested once the remote knows a key.
        </span>
      ) : r ? (
        <>
          <AccessResult r={r} pending={pending} onTrust={onTrust} unnamedKey="the pasted key" />
          {fix ? <span className="text-[12px] text-tx2">{`Fix: ${fix}`}</span> : null}
        </>
      ) : null}
      {blocked ? (
        <span className="text-[12px] text-tx3">
          {`Create anyway saves the project as it is: its runs fail to ${
            r && !r.error && r.write?.state === 'refused' ? 'push' : 'clone'
          } until this is fixed (Settings › Repos & Git › Test access).`}
        </span>
      ) : null}
    </div>
  );
}
