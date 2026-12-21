/**
 * "Test access" of a repo (VM-2176, owner): `git ls-remote` from the master with what runs use (the repo's SSH key or
 * the project deploy key, the pinned host keys; an http(s) credential). Shows ok or the error in words; an SSH host
 * not trusted yet lists its key fingerprints, each with "Trust" after the owner checked it with the server's owner;
 * a refused key shows its public key to add on the remote. Runs once by itself right after the repo was saved.
 */
import { useMutation } from '@tanstack/react-query';
import type { Project, Repo, RepoAccessResult } from '@vibem/shared';
import { ShieldQuestion } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { fromError, fromRepoAccess } from '../../ui/connectionTest.js';
import { ConnectionResultView, TestConnection, type ConnectionTestState } from '../../ui/TestConnection.js';
import { SshPublicKey } from '../../ui/SshKeyField.js';
import { Button } from '../controls.js';

const mono = 'font-mono text-[12px]';

export function RepoAccess({
  repo,
  project,
  auto = false,
  initial,
}: {
  repo: Repo;
  project: Project;
  auto?: boolean;
  /** A result the caller already has (New project tested the repo after creating it, VM-2186). */
  initial?: RepoAccessResult | undefined;
}) {
  const test = useMutation({
    mutationFn: (accept?: string) =>
      api.ops.testRepoAccess({
        params: { id: project.id, repo: repo.id },
        body: accept ? { accept_host_key: accept } : {},
      }) as Promise<RepoAccessResult>,
  });
  const ran = useRef(false);
  useEffect(() => {
    if (auto && !ran.current) {
      ran.current = true;
      test.mutate(undefined);
    }
  }, [auto, test]);
  const r = test.data ?? initial;
  // An answer for another remote (the repo changed since) is stale.
  const shown = r && r.remote === repo.remote ? r : null;
  // The shared Test connection block (VM-2186); the host key to trust and the key to add render under its result.
  const result = test.error ? fromError(errorMessage(test.error)) : shown ? fromRepoAccess(shown) : null;
  const state: ConnectionTestState = {
    test: () => test.mutate(undefined),
    pending: test.isPending,
    result,
    stale: false,
    failed: result !== null && !result.ok,
    show: () => undefined,
  };
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3 text-[13px]" data-testid="repo-access">
      <span className="font-semibold">Access</span>
      <TestConnection
        state={state}
        label="Test access"
        hint="git ls-remote from the master with the key or credential runs use."
      >
        {shown ? <AccessDetails r={shown} pending={test.isPending} onTrust={(fp) => test.mutate(fp)} /> : null}
      </TestConnection>
    </div>
  );
}

/** A repo access result in the shared result view (the line, then its details). */
export function AccessResult({
  r,
  pending,
  onTrust,
}: {
  r: RepoAccessResult;
  pending: boolean;
  onTrust: (fingerprint: string) => void;
}) {
  return (
    <ConnectionResultView result={fromRepoAccess(r)}>
      <AccessDetails r={r} pending={pending} onTrust={onTrust} />
    </ConnectionResultView>
  );
}

/** What a repo access test adds to its line: the key used, the SSH host key to trust, the public key to add. */
function AccessDetails({
  r,
  pending,
  onTrust,
}: {
  r: RepoAccessResult;
  pending: boolean;
  onTrust: (fingerprint: string) => void;
}) {
  const keyLine = r.key ? (
    <span className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
      {'key: '}
      <span className={mono}>{r.key.secret ?? 'the project deploy key'}</span>
      {r.key.fingerprint ? <span className={mono}>{` · ${r.key.fingerprint}`}</span> : null}
    </span>
  ) : null;
  if (r.ok) return keyLine;
  const host = r.host_key;
  return (
    <>
      {keyLine}
      {host ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-bd bg-s1 px-3 py-2 text-[12px]">
          <span className="flex min-w-0 items-start gap-1.5 text-tx2">
            <ShieldQuestion size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            {host.state === 'unknown'
              ? `${host.host} is not trusted yet. It offers these host keys:`
              : `${host.host} offers a different host key than the pinned one — the server was reinstalled, or someone intercepts the connection:`}
          </span>
          <ul className="flex min-w-0 flex-col gap-1.5">
            {host.fingerprints.map((fp) => (
              <li key={fp} className="flex min-w-0 flex-wrap items-center gap-2">
                <span className={`${mono} min-w-0 flex-1 text-tx [overflow-wrap:anywhere]`}>{fp}</span>
                <Button disabled={pending} onClick={() => onTrust(fp)} label={`Trust ${fp}`}>
                  Trust
                </Button>
              </li>
            ))}
          </ul>
          <span className="text-tx3">
            Check the fingerprint with the server&apos;s owner (e.g. ssh-keygen -lf on the server, or the
            provider&apos;s published fingerprints) before trusting it.
          </span>
        </div>
      ) : null}
      {r.key?.public_key && (r.error?.code === 'auth_failed' || r.error?.code === 'not_found') ? (
        <SshPublicKey value={r.key.public_key} remote={r.remote} intro="The remote must know this public key:" />
      ) : null}
    </>
  );
}
