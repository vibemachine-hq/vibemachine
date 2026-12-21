/**
 * "Test access" of a repo (VM-2176, owner): `git ls-remote` from the master with what runs use (the repo's SSH key or
 * the project deploy key, the pinned host keys; an http(s) credential), then push rights and, with a linked git
 * integration, merge_to's branch protection (VM-2184). Shows ok or the error in words; an SSH host
 * not trusted yet lists its key fingerprints, each with "Trust" after the owner checked it with the server's owner;
 * a refused key shows its public key to add on the remote. Runs once by itself right after the repo was saved.
 */
import { useMutation } from '@tanstack/react-query';
import type { Project, Repo, RepoAccessResult } from '@vibem/shared';
import { CircleCheck, CircleX, ShieldQuestion } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { ErrorLine } from '../../ui/kit.js';
import { SshPublicKey } from '../../ui/SshKeyField.js';
import { Button } from '../controls.js';

const mono = 'font-mono text-[12px]';
/** The master's lower-case message as a sentence. */
const sentence = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;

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
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-bd px-4 py-3 text-[13px]" data-testid="repo-access">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-semibold">Access</span>
        <span className="min-w-0 flex-1 text-[12px] text-tx3">
          Read and push rights from the master with the key or credential runs use (nothing is pushed).
        </span>
        <Button disabled={test.isPending} onClick={() => test.mutate(undefined)}>
          {test.isPending ? 'Testing…' : 'Test access'}
        </Button>
      </div>
      {test.error ? <ErrorLine className="text-[12px]">{errorMessage(test.error)}</ErrorLine> : null}
      {shown ? <AccessResult r={shown} pending={test.isPending} onTrust={(fp) => test.mutate(fp)} /> : null}
    </div>
  );
}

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
  const keyLine = r.key ? (
    <span className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
      {'key: '}
      <span className={mono}>{r.key.secret ?? unnamedKey}</span>
      {r.key.fingerprint ? <span className={mono}>{` · ${r.key.fingerprint}`}</span> : null}
    </span>
  ) : null;
  if (!r.error) {
    // The read worked (VM-2184): push rights and merge_to protection next to it.
    const write = r.write;
    const prot = r.protection;
    const branches = `the remote lists ${r.heads} branch${r.heads === 1 ? '' : 'es'}`;
    const refusal =
      write?.state === 'refused' ? write.message : prot?.state === 'blocked' && !r.ok ? prot.message : null;
    const notes = [
      write && write.state !== 'ok' && write.state !== 'refused' ? sentence(write.message) : null,
      prot && prot.message !== refusal ? `Branch protection on ${prot.provider}: ${prot.message}.` : null,
    ].filter((n): n is string => !!n);
    return (
      <div className="flex min-w-0 flex-col gap-0.5" role="status">
        {refusal ? (
          <span className="flex min-w-0 items-start gap-1.5 text-red" data-testid="repo-access-refused">
            <CircleX size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{sentence(`Read ok · ${refusal}`)}</span>
          </span>
        ) : (
          <span className="flex min-w-0 items-start gap-1.5 text-green">
            <CircleCheck size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {write?.state === 'ok' ? `Access ok: read and push · ${branches}.` : sentence(`Access ok: ${branches}`)}
            </span>
          </span>
        )}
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
      </div>
    );
  }
  const host = r.host_key;
  return (
    <div className="flex min-w-0 flex-col gap-2" role="status">
      <span className="flex min-w-0 items-start gap-1.5 text-red">
        {host ? (
          <ShieldQuestion size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        ) : (
          <CircleX size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 [overflow-wrap:anywhere]">{sentence(r.error?.message ?? 'access failed')}</span>
      </span>
      {keyLine}
      {host ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-bd bg-s1 px-3 py-2 text-[12px]">
          <span className="text-tx2">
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
    </div>
  );
}
