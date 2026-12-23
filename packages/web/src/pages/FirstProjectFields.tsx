/**
 * Shared project fields for guided setup and the project dialog (VM-1859): new, an existing repository, or (setup
 * only, VM-1750) from a description — a new project whose description the first task plans from.
 */
import { isSshRemoteUrl, repoRemoteProblem, repoSshKeyName, type SecretInput, TEXT_LIMITS } from '@vibem/shared';
import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import { useTemplates, TemplatePicker } from './templates/Templates.js';
import { SecretField } from '../ui/SecretField.js';
import { SshKeyField } from '../ui/SshKeyField.js';

/** A repo name from a remote URL (`https://host/me/app.git` → `app`). */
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
  source: 'description' | 'new' | 'existing';
  name: string;
  /** What the project is for (sent as its description; required for `description`). */
  description: string;
  url: string;
  credential: SecretInput | null;
  template: string;
  sample: boolean;
}

/** The credential a remote is created (and tested, VM-2185) with, from what the form holds. */
function remoteCredential(url: string, c: SecretInput | null): SecretInput | undefined {
  const value = c && typeof c === 'object' && 'value' in c ? c.value.trim() : '';
  // An ssh remote's key may also be a vault secret (picked or generated, VM-2176); an http(s) one is pasted only.
  const named = typeof c === 'string' ? c : c && typeof c === 'object' && 'secret' in c ? c.secret : '';
  const ssh = isSshRemoteUrl(url);
  // A value typed for the other kind of remote (a token, then an ssh URL) is never sent as the wrong credential.
  const fits = value !== '' && /PRIVATE KEY-----/.test(value) === ssh;
  return fits ? { value } : ssh && named ? named : undefined;
}

/**
 * What `POST /git/remote-access` tests before an existing repository becomes a project (VM-2185): its URL with the
 * credential it is created with; null when there is nothing to test (another source, a URL not ready, a provider ref).
 */
export function remoteTestBody(f: FirstProjectForm): { remote: string; credential?: SecretInput } | null {
  if (f.source !== 'existing') return null;
  const url = f.url.trim();
  if (!url || repoRemoteProblem(url)) return null;
  if (!isSshRemoteUrl(url) && !/^https?:\/\//i.test(url)) return null;
  const credential = remoteCredential(url, f.credential);
  return { remote: url, ...(credential ? { credential } : {}) };
}

/** The `POST /projects` body of the first project, or why it cannot be sent yet. */
export function firstProjectBody(f: FirstProjectForm): { body: Record<string, unknown> } | { problem: string } {
  const name = f.name.trim();
  if (!name) return { problem: 'Name the project.' };
  const body: Record<string, unknown> = { name, ...(f.template !== 'generic' ? { template: f.template } : {}) };
  const description = f.description.trim();
  if (f.source === 'description' && !description) return { problem: 'Describe what the project should do.' };
  if (description) body.description = description;
  if (f.sample) body.sample_task = true;
  if (f.source === 'existing') {
    const url = f.url.trim();
    if (!url) return { problem: 'Paste the repository URL.' };
    const problem = repoRemoteProblem(url);
    if (problem) return { problem };
    const credential = remoteCredential(url, f.credential);
    body.repos = [
      {
        name: repoNameFromUrl(url),
        role: 'code',
        remote: url,
        ...(credential ? { credential } : {}),
      },
    ];
  }
  return { body };
}

const field =
  'h-9 w-full rounded-md border border-bd bg-s1 px-3 text-tx placeholder:text-tx3 aria-[invalid=true]:border-red max-md:h-12 max-md:text-[15px]';

export function FirstProjectFields({
  form,
  setForm,
  problem,
  intro = true,
  nameHint,
  showSample = true,
  autoFocusName = false,
  withDescription = false,
  nameErrorId,
  remoteCheck,
}: {
  form: FirstProjectForm;
  setForm: (f: FirstProjectForm) => void;
  problem: string | null;
  intro?: boolean;
  nameHint?: ReactNode;
  showSample?: boolean;
  autoFocusName?: boolean;
  /** Offer "From a description" first (the setup wizard, VM-1750). */
  withDescription?: boolean;
  /** Id of a message about the name (a refused save): the field is marked invalid and described by it. */
  nameErrorId?: string | undefined;
  /** The access test of the repository URL (VM-2185), shown right under it. */
  remoteCheck?: ReactNode;
}) {
  const templates = useTemplates();
  const sample = showSample ? (templates.data?.find((t) => t.name === form.template)?.sample_task ?? null) : null;
  const edit = (patch: Partial<FirstProjectForm>) => setForm({ ...form, ...patch });
  const url = form.url.trim();
  const ssh = url !== '' && isSshRemoteUrl(url);
  const urlProblem = url ? (repoRemoteProblem(url) ?? null) : null;
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocusName) nameInput.current?.focus();
  }, [autoFocusName]);
  return (
    <>
      {intro ? (
        <>
          <h2 className="text-[16px] font-[650]">First project</h2>
          <p className="text-tx2">A project holds the tasks, the runs and the repositories they work on.</p>
        </>
      ) : null}
      <fieldset className="flex flex-wrap gap-2" aria-label="Project source">
        {(
          [
            ...(withDescription
              ? ([
                  ['description', 'From a description', 'Say what it should do; the first run plans and starts it.'],
                ] as const)
              : []),
            ['new', 'Empty repository', 'A new one is created for the project.'],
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
          ref={nameInput}
          className={field}
          value={form.name}
          maxLength={TEXT_LIMITS.name}
          placeholder="e.g. Sync Music"
          autoComplete="off"
          onChange={(e) => edit({ name: e.target.value })}
          aria-invalid={nameErrorId ? true : undefined}
          aria-describedby={nameErrorId}
        />
      </label>
      {nameHint}
      {form.source === 'description' ? (
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          What should it do?
          <textarea
            className={`${field} h-auto min-h-[96px] py-2 max-md:h-auto`}
            value={form.description}
            maxLength={4000}
            placeholder="e.g. A small web app that syncs my playlists between two music services every night."
            onChange={(e) => edit({ description: e.target.value })}
          />
        </label>
      ) : null}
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
              onChange={(e) => {
                const next = e.target.value;
                // From http(s) to ssh or back: the credential of the other kind is dropped (a token is no SSH key).
                const kind = (u: string) => u.trim() !== '' && isSshRemoteUrl(u.trim());
                edit({ url: next, ...(kind(next) !== kind(form.url) ? { credential: null } : {}) });
              }}
              aria-invalid={urlProblem !== null}
            />
            {urlProblem ? <span className="text-red">{urlProblem}</span> : null}
          </label>
          {remoteCheck}
          {ssh ? (
            <SshKeyField
              remote={url}
              keyName={repoSshKeyName(form.name.trim() || 'project', repoNameFromUrl(url))}
              value={form.credential}
              onChange={(credential) => edit({ credential })}
              withoutKey="runs use the project's deploy key (its Settings › Repos & Git shows it after creating the project) and fail to clone until it is added on the remote."
            />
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
      {form.source === 'description' ? null : (
        <TemplatePicker value={form.template} onChange={(template) => edit({ template })} />
      )}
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
      {problem && (form.name.trim() || form.url.trim() || form.description.trim()) ? (
        <p className="text-[12px] text-tx3">{problem}</p>
      ) : null}
    </>
  );
}
