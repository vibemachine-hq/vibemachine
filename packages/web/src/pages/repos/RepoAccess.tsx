/**
 * "Test access" of a repo (VM-2176, owner): `git ls-remote` from the master with what runs use (the repo's SSH key or
 * the project deploy key, the pinned host keys; an http(s) credential), then push rights and, with a linked git
 * integration, merge_to's branch protection (VM-2184). Shows ok or the error in words; an SSH host
 * not trusted yet lists its key fingerprints, each with "Trust" after the owner checked it with the server's owner;
 * a refused key shows its public key to add on the remote. Runs once by itself right after the repo was saved.
 * Rendered in the shared Test connection block (VM-2186): the line and the read / push / merge checks come from
 * `fromRepoAccess`, the key, host keys and notes render under it.
 */
import { useMutation } from '@tanstack/react-query';
import type { Project, Repo, RepoAccessResult } from '@vibem/shared';
import { ShieldQuestion } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { fromError, fromRepoAccess } from '../../ui/connectionTest.js';
import { SshPublicKey } from '../../ui/SshKeyField.js';
import { ConnectionResultView, TestConnection, type ConnectionTestState } from '../../ui/TestConnection.js';
import { Button } from '../controls.js';
import { capitalFirst } from '../../lib/capitalFirst.js';

const mono = 'font-mono text-[12px]';
/** The master's lower-case message as a sentence. */
const sentence = (s: string) => `${capitalFirst(s)}${/[.!?]$/.test(s) ? '' : '.'}`;

export function RepoAccess({ repo, project, auto = false }: { repo: Repo; project: Project; auto?: boolean }) {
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
  const r = test.data;
  // An answer for another remote (the repo changed since) is stale.
  const shown = r && r.remote === repo.remote ? r : null;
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
        hint="Read and push rights from the master with the key or credential runs use (nothing is pushed)."
      >
        {shown ? <AccessDetails r={shown} pending={test.isPending} onTrust={(fp) => test.mutate(fp)} /> : null}
      </TestConnection>
    </div>
  );
}

/** A repo access result in the shared result view (VM-2186): the line and checks, then its details. */
export function AccessResult({
  r,
  pending,
  onTrust,
  unnamedKey = 'the project deploy key',
}: {
  r: RepoAccessResult;
  pending: boolean;
  onTrust: (fingerprint: string) => void;
  /** What a key without a vault name is (a pasted key before its project exists, VM-2185). */
  unnamedKey?: string;
}) {
  return (
    <ConnectionResultView result={fromRepoAccess(r)}>
      <AccessDetails r={r} pending={pending} onTrust={onTrust} unnamedKey={unnamedKey} />
    </ConnectionResultView>
  );
}

/**
 * What a repo access test adds to its line: the key used; after a read, the push and protection notes the line does
 * not say (VM-2184); after a failure, the SSH host key to trust or the public key to add.
 */
function AccessDetails({
  r,
  pending,
  onTrust,
  unnamedKey = 'the project deploy key',
}: {
  r: RepoAccessResult;
  pending: boolean;
  onTrust: (fingerprint: string) => void;
  unnamedKey?: string;
}) {
  const keyLine = r.key ? (
    <span className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
      {'key: '}
      <span className={mono}>{r.key.secret ?? unnamedKey}</span>
      {r.key.fingerprint ? <span className={mono}>{` · ${r.key.fingerprint}`}</span> : null}
    </span>
  ) : null;
  if (!r.error) {
    const write = r.write;
    const prot = r.protection;
    const refusal =
      write?.state === 'refused' ? write.message : prot?.state === 'blocked' && !r.ok ? prot.message : null;
    const notes = [
      write && write.state !== 'ok' && write.state !== 'refused' ? sentence(write.message) : null,
      prot && prot.message !== refusal ? `Branch protection on ${prot.provider}: ${prot.message}.` : null,
    ].filter((n): n is string => !!n);
    return (
      <>
        {notes.map((n) => (
          <span key={n} className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
            {n}
          </span>
        ))}
        {keyLine}
        {write?.state === 'refused' && r.key?.public_key ? (
          <SshPublicKey
            value={r.key.public_key}
            remote={r.remote}
            intro="The remote must give this key write access:"
          />
        ) : null}
      </>
    );
  }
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
