/**
 * "Add node" (SPEC §17.36, DESIGN.md `AddNode`, task 422): a dialog over Nodes with two methods.
 * - **Autonomous** (recommended): a one-time bootstrap line to paste on the new machine; the dialog waits for its probe
 *   to connect, shows the machine, and starts provisioning — the plan, approvals, live transcript and result are on
 *   the session page it opens. The owner-only steps the agent cannot do are listed up front.
 * - **Manual**: a single-use join token and the Docker command for a machine the owner sets up (docs/INSTALL-NODE.md).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  nodeInstallCommand,
  type Account,
  type NodeJoinTokenCreated,
  type Probe,
  type ProvisionSession,
  type ProvisionTokenCreated,
} from '@vibem/shared';
import { Check, Copy } from 'lucide-react';
import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../lib/api.js';
import { useCopied } from '../../ui/clipboard.js';
import { forceableOf, StartAnyway } from '../../ui/StartAnyway.js';
import { ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { hardwareLine, PROVISION_KEYS } from './ProvisionPages.js';
import { fullTime, until } from '../../ui/format.js';
import { addNodeLabel } from '../../ui/runRefusal.js';
import { plainTerm, useKitMode, useErrorText } from '../../ui/simple.js';
import { useSimple } from '../../ui/uiMode.js';
import { AddAccountDialog } from '../AccountAdd.js';
import { NotJoinedHints, notJoinedYet, useTokenEnd } from '../JoinTokensCard.js';
import { useNow } from '../../lib/pageClock.js';
import { loginConfirmed } from '../AccountLogins.js';

type Method = 'autonomous' | 'manual';

/** What the owner does by hand: the agent cannot (and must not) do these. */
export const OWNER_STEPS = [
  'Linux with systemd (Debian, Ubuntu, Fedora, Arch, …) on arm64 or amd64, and a root shell (sudo) to paste the line.',
  'Virtualisation (VT-x / AMD-V) switched on in the BIOS/UEFI if runs need KVM.',
  'Secure Boot: GPU drivers may need a key enrolled at the next boot — the agent tells you when.',
  'Network, SSH and disks stay as they are unless you approve a step that changes them.',
] as const;

/** The bootstrap line: the script comes over plain HTTP from the master's address, the rest is pinned to its CA. */
export function bootstrapLine(origin: string, path: string): string {
  return `curl -fsSL ${origin.replace(/^https:/i, 'http:')}${path} | sudo sh`;
}

/** The origin of the bootstrap line: the one the master picked (task VM-201), else the browser's. */
export function lineOrigin(bootstrapUrl: string | undefined, browserOrigin: string): string {
  if (!bootstrapUrl) return browserOrigin;
  try {
    return new URL(bootstrapUrl).origin;
  } catch {
    return browserOrigin;
  }
}

/**
 * Why the bootstrap line will fail at the probe download (task VM-81): the address it uses is not in the master's
 * certificate (`cert_hosts`); null when it is (or the master did not say). `localhost` lines never reach a new machine.
 */
export function certWarning(origin: string, certHosts: readonly string[] | undefined): string | null {
  if (!certHosts || certHosts.length === 0) return null;
  let host: string;
  try {
    host = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return null;
  }
  if (certHosts.some((h) => h.toLowerCase() === host)) return null;
  return (
    `This line uses ${host}, which is not in the master's certificate, so the machine cannot download the probe ` +
    `over https. Add ${host} to VIBEM_PUBLIC_HOSTS (or set VIBEM_RUN_MASTER_URL to an address with it) and restart ` +
    `the master — or open VibeMachine by one of: ${certHosts.join(', ')}.`
  );
}

/** Loopback hosts (`localhost`, `127.x`, `::1`): an address another machine can never use. */
export function isLoopbackOrigin(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  return (
    host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '0.0.0.0'
  );
}

type JoinCreated = Pick<NodeJoinTokenCreated, 'secret' | 'ca_fingerprint' | 'master_url' | 'release_tag'>;

/** The master address of the manual join: the one the master picked (task VM-408, like VM-201), else the browser's. */
export function joinMasterUrl(browserOrigin: string, created: JoinCreated): string {
  if (created.master_url) return created.master_url;
  return created.ca_fingerprint ? browserOrigin.replace(/^http:/i, 'https:') : browserOrigin;
}

/**
 * Why the owner should check the join command's address: the master's own note (it picked another address than the
 * browser's), else — on a master that did not pick one — a loopback browser origin. Null when nothing to say.
 */
export function joinWarning(
  browserOrigin: string,
  created: Pick<NodeJoinTokenCreated, 'secret' | 'master_url' | 'master_url_warning'>,
): string | null {
  if (created.master_url) return created.master_url_warning ?? null;
  return isLoopbackOrigin(browserOrigin)
    ? 'You reached the master over loopback (e.g. an SSH tunnel): another machine cannot use this address — replace ' +
        'it by the master’s LAN address, or set VIBEM_PUBLIC_HOSTS / VIBEM_RUN_MASTER_URL'
    : null;
}

/**
 * The Docker command of a manual node (docs/INSTALL-NODE.md), with the internal TLS when the master has it. A master
 * on a published release (VM-1333) gives the one-line install.sh of that release; a local build the compose command
 * from a checkout, one variable per line (VM-703): the block wraps at spaces and never splits a variable name.
 */
export function manualCommand(browserOrigin: string, created: JoinCreated) {
  const master = joinMasterUrl(browserOrigin, created);
  if (created.release_tag) {
    return nodeInstallCommand({
      release_tag: created.release_tag,
      master,
      token: created.secret,
      ca_fingerprint: created.ca_fingerprint,
    });
  }
  return [
    'sudo install -d -o 1000 -g 1000 /var/lib/vibemachine/node',
    'export VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)',
    [
      `VIBEM_MASTER_URL=${master}`,
      `  VIBEM_JOIN_TOKEN=${created.secret}`,
      ...(created.ca_fingerprint ? [`  VIBEM_JOIN_CA_SHA256=${created.ca_fingerprint}`] : []),
      '  docker compose -p vibem-node --profile node up -d --build',
    ].join(' \\\n'),
  ].join('\n');
}

/**
 * A command in a code block with a Copy button (also the inbox's owner-only values, task VM-437). `wrap="words"` breaks
 * lines at spaces only (a shell command a person reads, VM-622); the default breaks anywhere (long URLs and tokens).
 */
export function CommandBlock({
  text,
  label,
  wrap = 'anywhere',
}: {
  text: string;
  label: string;
  /** `whole`: no break inside a word, not at its hyphens either (`--no-deps`), for commands that are typed off the screen. */
  wrap?: 'anywhere' | 'words' | 'whole';
}) {
  const [copied, copy] = useCopied();
  const id = useId();
  return (
    <div className="relative">
      <pre
        id={id}
        aria-label={label}
        className={`overflow-x-auto whitespace-pre-wrap ${wrap === 'anywhere' ? 'break-all' : 'break-words'} rounded-md border border-[#2A303A] bg-[#0B0D10] px-3 py-2.5 pr-12 font-mono text-[12px] leading-relaxed text-[#D7DBE0]`}
      >
        {wrap === 'whole'
          ? text.split(/(\s+)/).map((word, i) => (
              <span key={i} className={i % 2 ? undefined : 'whitespace-nowrap'}>
                {word}
              </span>
            ))
          : text}
      </pre>
      <button
        type="button"
        onClick={() => copy(text)}
        aria-label={copied ? 'Copied' : `Copy ${label}`}
        className="absolute right-1.5 top-1.5 inline-flex h-8 w-8 items-center justify-center rounded text-[#A9B1BD] hover:bg-[#1A1E24] hover:text-white max-md:h-11 max-md:w-11"
      >
        {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </button>
    </div>
  );
}

function Section({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-[11px] font-[600] uppercase tracking-[.06em] text-tx3">{`${n} · ${title}`}</h3>
      {children}
    </section>
  );
}

/** How long a line can be valid (VM-2830), in seconds; the first is the default. */
export const VALID_FOR = { '1 hour': 3600, '1 day': 24 * 3600, '7 days': 7 * 24 * 3600 } as const;
export type ValidFor = keyof typeof VALID_FOR;
const VALID_OPTIONS = Object.keys(VALID_FOR) as ValidFor[];

/** The master gives a bootstrap line one hour at most (SPEC §17.36): it is fetched over plain HTTP and runs as root. */
const BOOTSTRAP_LIMIT = 'A bootstrap line is valid for 1 hour at most, because it gives root on the machine.';

function ValidForField({
  value,
  onChange,
  limit,
}: {
  value: ValidFor;
  onChange: (v: ValidFor) => void;
  /** Why only one hour can be chosen. */
  limit?: string;
}) {
  return (
    <div className="flex w-full flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[12px] text-tx2">Valid for</span>
        <Segmented
          label="Valid for"
          value={value}
          options={VALID_OPTIONS}
          onChange={onChange}
          {...(limit ? { unavailable: { '1 day': limit, '7 days': limit } } : {})}
        />
      </div>
      {limit ? <p className="text-[12px] text-tx3">{limit}</p> : null}
    </div>
  );
}

/** Whether a line with this expiry can no longer be used. */
export const lineExpired = (expiresAt: string | null, now: number) =>
  expiresAt !== null && Date.parse(expiresAt) <= now;

/** "Valid until 24 Dec 2026, 14:05 (in 60 min)". */
export function validUntil(expiresAt: string | null, now: number): string {
  return expiresAt === null
    ? 'Valid until it is used'
    : `Valid until ${fullTime(expiresAt)} (${until(expiresAt, now)})`;
}

/** In place of a line that ran out or was revoked: which of the two, and a new one with the same name and validity. */
export function ExpiredLine({
  what,
  expiresAt,
  pending,
  onRenew,
}: {
  what: 'bootstrap line' | 'join command';
  /** When it ran out; null = its token was revoked (VM-2569). */
  expiresAt: string | null;
  pending: boolean;
  onRenew: () => void;
}) {
  return (
    <div role="status" data-testid="line-expired" className="flex flex-wrap items-center gap-2 text-[13px]">
      <p className="min-w-0 flex-1 basis-48 text-yellow">
        {expiresAt === null
          ? `The token of this ${what} was revoked.`
          : `This ${what} expired on ${fullTime(expiresAt)}.`}{' '}
        It no longer works.
      </p>
      <Button kind="primary" disabled={pending} onClick={onRenew}>
        Create a new one
      </Button>
    </div>
  );
}

const nameInput =
  'h-8 min-w-[min(100%,12rem)] flex-1 rounded-md border border-bd bg-s1 px-2 text-[13px] placeholder:text-tx3 hover:border-tx3 max-md:h-11 max-md:text-[16px]';

function Autonomous({ onClose }: { onClose: () => void }) {
  const errorText = useErrorText();
  const mode = useKitMode();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const simple = useSimple();
  const now = useNow();
  const [name, setName] = useState('');
  const [valid, setValid] = useState<ValidFor>('1 hour');
  // Probes that existed before the line was made: the new machine is the probe that is not among them.
  const [known, setKnown] = useState<Set<string> | null>(null);
  const create = useMutation({
    mutationFn: async () => {
      const before = await api.ops.listProbes({ query: { limit: 100 } });
      setKnown(new Set((before.items as Probe[]).map((p) => p.id)));
      return api.ops.createProvisionToken({
        body: { ...(name.trim() ? { name: name.trim() } : {}), expires_in_s: VALID_FOR[valid] },
      }) as Promise<ProvisionTokenCreated>;
    },
  });
  const created = create.data;
  const probes = useQuery({
    queryKey: [...PROVISION_KEYS.probes, 'add-node'],
    queryFn: async () => (await api.ops.listProbes({ query: { limit: 100 } })).items as Probe[],
    enabled: !!created,
    refetchInterval: 3000,
  });
  const arrived = created
    ? (probes.data ?? [])
        .filter((p) => !known?.has(p.id))
        .sort((a, b) => Number(b.name === created.name) - Number(a.name === created.name))[0]
    : undefined;
  const expired = !!created && !arrived && lineExpired(created.expires_at, now);
  const open = (s: ProvisionSession) => {
    onClose();
    void navigate(`/nodes/provisions/${s.id}`);
  };
  // A session whose agent could not start stays here with the reason and a retry (task VM-179).
  const [stuck, setStuck] = useState<ProvisionSession | null>(null);
  const start = useMutation({
    mutationFn: (probeId: string) =>
      api.ops.createProvision({ body: { probe_id: probeId } }) as Promise<ProvisionSession>,
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ['provisions'] });
      if (s.error) setStuck(s);
      else open(s);
    },
  });
  const retry = useMutation({
    mutationFn: ({ id, force }: { id: string; force: boolean }) =>
      api.ops.startProvisionAgent({ params: { id }, body: force ? { force: true } : {} }) as Promise<ProvisionSession>,
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ['provisions'] });
      if (s.error) setStuck(s);
      else open(s);
    },
  });
  const forceable = stuck ? (forceableOf(retry.error) ?? forceableOf(stuck.error ?? '')) : null;
  const browserOrigin = typeof window === 'undefined' ? 'http://master:3100' : window.location.origin;
  // The master picks the address (task VM-201): the browser's own unless that is loopback (e.g. an SSH tunnel).
  const origin = lineOrigin(created?.bootstrap_url, browserOrigin);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-tx2">
        Paste one line on the new machine: an agent inspects it, proposes a plan for your approval, sets it up and joins
        it {mode === 'simple' ? 'to VibeMachine' : 'as a node'}.
      </p>
      <Section n={1} title="Before you start">
        {/* Plain bullets: "☐" glyphs looked like checkboxes that cannot be ticked (VM-703). */}
        <ul
          className="flex list-disc flex-col gap-1 pl-5 text-[12px] text-tx2 marker:text-tx3"
          aria-label="Owner steps"
        >
          {OWNER_STEPS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </Section>
      <Section n={2} title="Bootstrap line">
        {!created ? (
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name (optional)"
              data-discard-ok
              aria-label="Machine name"
              maxLength={100}
              className={nameInput}
            />
            <Button kind="primary" type="submit" disabled={create.isPending}>
              Create bootstrap line
            </Button>
            {simple ? null : <ValidForField value={valid} onChange={setValid} limit={BOOTSTRAP_LIMIT} />}
          </form>
        ) : expired ? (
          <ExpiredLine
            what="bootstrap line"
            expiresAt={created.expires_at}
            pending={create.isPending}
            onRenew={() => create.mutate()}
          />
        ) : (
          <>
            <CommandBlock text={bootstrapLine(origin, created.bootstrap_path)} label="bootstrap line" />
            {created.bootstrap_warning ? <Note tone="yellow">{created.bootstrap_warning}</Note> : null}
            {certWarning(origin, created.cert_hosts) ? (
              <Note tone="red">{certWarning(origin, created.cert_hosts)}</Note>
            ) : null}
            <p className="text-[12px] text-tx3">
              {validUntil(created.expires_at, now)} · one-time · for “{created.name}” · checks the master CA{' '}
              <span className="break-all font-mono">{created.ca_fingerprint}</span>
            </p>
          </>
        )}
        {create.error ? <Note tone="red">{errorText(create.error)}</Note> : null}
      </Section>
      {created && !expired ? (
        <Section n={3} title="The machine">
          {!arrived ? (
            <p className="flex items-center gap-2 text-[13px] text-tx2" role="status">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-blue" aria-hidden />
              Waiting for the machine to run the line…
            </p>
          ) : (
            <div className="flex flex-col gap-2" role="status">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">
                <span className="min-w-0 break-words font-[600]">{arrived.name}</span>
                <Pill tone={arrived.status === 'connected' ? 'green' : 'red'}>
                  {arrived.status === 'connected' ? 'connected' : 'offline'}
                </Pill>
              </div>
              <p className="break-words text-[12px] text-tx2">
                {arrived.inventory ? hardwareLine(arrived.inventory) : `${arrived.os} · ${arrived.arch}`} ·{' '}
                {arrived.hostname}
              </p>
              <div>
                <Button
                  kind="primary"
                  disabled={start.isPending || Boolean(stuck) || arrived.status !== 'connected'}
                  onClick={() => start.mutate(arrived.id)}
                >
                  Start provisioning
                </Button>
              </div>
              {arrived.status !== 'connected' ? (
                <p className="text-[12px] text-tx3">
                  Registered — waiting for its probe to connect (it retries; check the line&apos;s output on the
                  machine).
                </p>
              ) : null}
              {start.error ? <Note tone="red">{errorText(start.error)}</Note> : null}
              {stuck ? (
                // Not an alert itself: the ErrorLine inside announces the reason; nested alerts speak twice (VM-2114).
                <div
                  className="flex flex-col gap-2 rounded-md border border-red px-3 py-2.5"
                  data-testid="agent-refused"
                >
                  <ErrorLine className="break-words text-[13px]">{stuck.error}</ErrorLine>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button disabled={retry.isPending} onClick={() => retry.mutate({ id: stuck.id, force: false })}>
                      Start the agent
                    </Button>
                    <Button onClick={() => open(stuck)}>Open the session</Button>
                  </div>
                  {forceable ? (
                    <StartAnyway
                      forceable={forceable}
                      pending={retry.isPending}
                      onForce={() => retry.mutate({ id: stuck.id, force: true })}
                    />
                  ) : null}
                  {retry.error && !forceableOf(retry.error) ? (
                    <ErrorLine className="break-words text-[13px]">{errorText(retry.error)}</ErrorLine>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </Section>
      ) : null}
    </div>
  );
}

/** The optional QEMU binfmt step of a manual node (task VM-509, docs/INSTALL-NODE.md). */
export const QEMU_INSTALL = 'sudo apt-get install -y qemu-user-binfmt   # older Debian/Ubuntu: qemu-user-static';
export const QEMU_CHECK = [
  "grep -H '^flags' /proc/sys/fs/binfmt_misc/qemu-*",
  'docker run --rm --platform linux/amd64 alpine uname -m   # on arm64; on amd64: linux/arm64',
  'docker pull -q alpine   # restores the native alpine tag',
].join('\n');

/**
 * Whether the node of the created token joined (task VM-2196). After a few minutes without it, "not joined yet" with
 * what to check on the machine.
 */
export function JoinProgress({
  created,
  joined,
  masterUrl,
}: {
  created: Pick<NodeJoinTokenCreated, 'token'>;
  joined: boolean;
  masterUrl: string;
}) {
  const node = plainTerm('node', useKitMode());
  const now = useNow(15_000);
  if (joined) {
    return (
      <p role="status" className="text-[12px]" style={{ color: 'var(--green)' }}>
        <Check size={12} className="mr-1 inline" aria-hidden />
        Joined: the token is used up and the {node} is in the list.
      </p>
    );
  }
  if (notJoinedYet(created.token, now)) {
    return (
      <NotJoinedHints
        boxed
        masterUrl={masterUrl}
        lead="The token is still unused: the machine has not reached the master yet."
      />
    );
  }
  return (
    <p className="text-[12px] text-tx3">
      The {node} shows up in the list within seconds of its first start; the token is used up then.
    </p>
  );
}

function Manual() {
  const errorText = useErrorText();
  const node = plainTerm('node', useKitMode());
  const qc = useQueryClient();
  const simple = useSimple();
  const now = useNow();
  const [name, setName] = useState('');
  const [valid, setValid] = useState<ValidFor>('1 hour');
  const create = useMutation({
    mutationFn: () =>
      api.ops.createNodeJoinToken({
        body: { ...(name.trim() ? { name: name.trim() } : {}), expires_in_s: VALID_FOR[valid] },
      }) as Promise<NodeJoinTokenCreated>,
    // The Nodes page lists unused join tokens (task VM-186).
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tokens'] }),
  });
  const created = create.data;
  const end = useTokenEnd(created?.token);
  const joined = end === 'joined';
  const revoked = end === 'revoked';
  const over = !!created && !joined && (revoked || lineExpired(created.token.expires_at, now));
  const origin = typeof window === 'undefined' ? 'http://master:3100' : window.location.origin;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-tx2">
        For a machine you set up yourself with Docker: one line installs the master&apos;s release from GHCR (a master
        built from source: a checkout of the repository, the image builds for the machine&apos;s architecture). Details:{' '}
        <span className="font-mono text-[12px]">docs/INSTALL-NODE.md</span>.
      </p>
      <Section n={1} title="Join token">
        {!created ? (
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Token name (optional)"
              data-discard-ok
              aria-label="Token name"
              maxLength={100}
              className={nameInput}
            />
            <Button kind="primary" type="submit" disabled={create.isPending}>
              Create join token
            </Button>
            {simple ? null : <ValidForField value={valid} onChange={setValid} />}
          </form>
        ) : over ? (
          <ExpiredLine
            what="join command"
            expiresAt={revoked ? null : created.token.expires_at}
            pending={create.isPending}
            onRenew={() => create.mutate()}
          />
        ) : (
          <p className="text-[12px] text-tx3">
            {joined ? 'Used' : `${validUntil(created.token.expires_at, now)} · one-time`}
            {created.ca_fingerprint ? (
              <>
                {' '}
                · pins the master CA <span className="break-all font-mono">{created.ca_fingerprint}</span>
              </>
            ) : (
              ` · no internal TLS: the ${node} joins over plain HTTP`
            )}
          </p>
        )}
        {create.error ? <Note tone="red">{errorText(create.error)}</Note> : null}
      </Section>
      {created && !over ? (
        <Section n={2} title="Run on the new machine">
          <CommandBlock text={manualCommand(origin, created)} label="join command" wrap="words" />
          {joinWarning(origin, created) ? <Note tone="yellow">{joinWarning(origin, created)}</Note> : null}
          <JoinProgress created={created} joined={joined} masterUrl={joinMasterUrl(origin, created)} />
        </Section>
      ) : null}
      {created && !over ? (
        <Section n={3} title="Optional: foreign-architecture test containers">
          <p className="text-[13px] text-tx2">
            Recommended: QEMU emulation lets runs test linux/amd64 containers on an arm64 machine (and the other way
            round). Test containers only — images stay native. Debian/Ubuntu (other distributions:{' '}
            <span className="font-mono text-[12px]">docs/INSTALL-NODE.md</span>):
          </p>
          <CommandBlock text={QEMU_INSTALL} label="QEMU install command" />
          <p className="text-[12px] text-tx3">
            Check: the foreign entry&apos;s flags include F; the {node} page then lists the platform as QEMU.
          </p>
          <CommandBlock text={QEMU_CHECK} label="QEMU check command" />
        </Section>
      ) : null}
    </div>
  );
}

/**
 * The method the dialog opens on (VM-1863): Autonomous runs an agent session, so without an account that has a
 * confirmed login it cannot finish — then Manual. `usable` null = the accounts are still loading (Autonomous).
 */
export function defaultMethod(usable: boolean | null): Method {
  return usable === false ? 'manual' : 'autonomous';
}

export function AddNodeDialog({ onClose }: { onClose: () => void }) {
  const mode = useKitMode();
  const [picked, setPicked] = useState<Method | null>(null);
  const [adding, setAdding] = useState(false);
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const usable = accounts.data ? accounts.data.some((a) => a.enabled !== false && loginConfirmed(a)) : null;
  // Chosen once, when the accounts are known: a later change of them does not take the method away (VM-2569).
  const [opened, setOpened] = useState<Method | null>(usable === null ? null : defaultMethod(usable));
  if (opened === null && usable !== null) setOpened(defaultMethod(usable));
  const method = picked ?? opened ?? defaultMethod(usable);
  // A method once shown stays mounted: its one-time line is not shown again by the master.
  const [seen, setSeen] = useState<readonly Method[]>([method]);
  if (!seen.includes(method)) setSeen([...seen, method]);
  return (
    <Dialog
      title={addNodeLabel(mode)}
      onClose={onClose}
      size="wide"
      anchor="top"
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <div className="flex flex-col gap-4">
        <Segmented
          label="Method"
          value={method}
          options={['autonomous', 'manual'] as const}
          labels={{ autonomous: usable === false ? 'Autonomous' : 'Autonomous (recommended)', manual: 'Manual' }}
          onChange={setPicked}
        />
        {usable === false ? (
          <div data-testid="autonomous-unavailable" className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 text-[13px] text-yellow">
              Autonomous needs a signed-in AI account: an agent sets the machine up. Use Manual, or add an account
              first.
            </p>
            <Button onClick={() => setAdding(true)}>Add account</Button>
          </div>
        ) : null}
        {seen.includes('autonomous') ? (
          <div hidden={method !== 'autonomous'}>
            <Autonomous onClose={onClose} />
          </div>
        ) : null}
        {seen.includes('manual') ? (
          <div hidden={method !== 'manual'}>
            <Manual />
          </div>
        ) : null}
      </div>
      {adding ? <AddAccountDialog onClose={() => setAdding(false)} /> : null}
    </Dialog>
  );
}
