/**
 * Packages via Nix in the node data directory (SPEC §17.32, task 297). System-level packages (what one would
 * `apt install`) install without root into a single-user Nix store in `<node-data>/nix`, which every container sees
 * at `/nix`:
 *
 * ```
 * <data>/nix/store/                       the store (official binary cache only, signatures required)
 * <data>/nix/var/nix/profiles/default     Nix itself (bootstrapped from the official release tarball, pinned + sha256)
 * <data>/nix/var/vibem/profiles/<name>    one profile per scope: `shared`, `project-<project id>`
 * <data>/nix/var/nix/gcroots/vibem/<name> GC roots of those profiles
 * <data>/nix/var/vibem/etc/nix.conf       VibeMachine's Nix config; var/vibem/cache = fetcher cache (nixpkgs tarballs)
 * <data>/nix/var/vibem/failures.json      what the last converge of each profile failed to install (VM-1267)
 * ```
 *
 * The node process never runs Nix itself (the in-process node of a master container has none): every write — the
 * bootstrap, profile changes, GC — happens in a throwaway container of the run image with the store mounted
 * read-write at `/nix` as the node's uid, one at a time (single writer, {@link NixManager}). Sessions get `/nix`
 * read-only and their profiles' `bin` on PATH ({@link nixSessionPaths}). The node reads profile manifests straight from
 * the data dir (profile symlinks point at `/nix/...`, mapped back to the data dir).
 */
import { lstat, mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';

/** Pinned Nix release (official tarball from releases.nixos.org, sha256 from its `.sha256`). */
export const NIX_VERSION = '2.31.2';
export const NIX_SHA256: Readonly<Record<string, string>> = {
  aarch64: '64db528412096d718b4bf8f78f85e5ac2b714b774e5005500dee37d23f560456',
  x86_64: 'd1f67c86eed016214864ba08bfb9529c307aea7e8fafb74853f96fcc3bfd8a60',
};
/** Where every container sees the store. */
export const NIX_MOUNT = '/nix';
const PROFILES = '/nix/var/vibem/profiles';
const GCROOTS = '/nix/var/nix/gcroots/vibem';
const CONF_DIR = '/nix/var/vibem/etc';
const NIX_BIN = '/nix/var/nix/profiles/default/bin';

/**
 * Only the official cache, signatures required; no sandbox (unprivileged container), source builds limited. The empty
 * `build-users-group` makes a single-user store also as root: Nix's default for uid 0 is `nixbld`, which the run image
 * does not have (VM-3023).
 */
export const NIX_CONF = `# VibeMachine node Nix config (generated, SPEC §17.32).
experimental-features = nix-command flakes
substituters = https://cache.nixos.org
trusted-public-keys = cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=
require-sigs = true
sandbox = false
build-users-group =
max-jobs = 1
cores = 2
`;

/** `attr` or `attr@<nixpkgs commit>` (a pin: that package from another revision; task 298). */
const ATTR = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}(?:@[0-9a-f]{40})?$/;
const REVISION = /^[0-9a-f]{40}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type NixScope = { scope: 'shared' } | { scope: 'project'; project_id: string };

export interface NixProfileSpec {
  scope: 'shared' | 'project';
  project_id?: string;
  /**
   * nixpkgs attribute paths (`ripgrep`, `python3Packages.requests`), each optionally `@<commit>` to take it from
   * another nixpkgs revision (a pin); the profile is made to hold exactly these.
   */
  attrs: string[];
  /** Commands that must exit 0 once their package is in the profile, by attribute (VM-2844). */
  smoke?: Record<string, string> | undefined;
}

/** A check ({@link NixProfileSpec.smoke}) that failed. */
export interface NixFailedCheck {
  attr: string;
  command: string;
  /** How it ended (`exit 127`) and the last lines of its output. */
  output: string;
  at: string;
}

/** The last result of a check: a passed one runs again only when its command or the installed package changed. */
interface CheckRecord extends NixFailedCheck {
  ok: boolean;
  /** The package it ran against (its store paths). */
  store: string;
}

export interface NixPackage {
  attr: string;
  /** From the store path name (`ripgrep-15.1.0` → `15.1.0`); null when it has none. */
  version: string | null;
  /** nixpkgs revision it was installed from. */
  revision: string | null;
  store_paths: string[];
}

/** A package the last converge of a profile failed to add or remove (VM-1267: Node › Tools shows it with its log). */
export interface NixFailure {
  attr: string;
  /** Last lines of Nix's output on one line (at most 1000 characters). */
  error: string;
  /** The same lines with their line breaks (at most 4000 characters). */
  log: string;
  /** When the converge ran (ISO). */
  at: string;
}

export interface NixProfileState {
  scope: 'shared' | 'project';
  project_id?: string;
  packages: NixPackage[];
  /** The profile's current generation (`<name>-<n>-link`); null when it has none yet (VM-1267). */
  generation?: number | null;
  /** What the last converge of this profile failed to install or remove (VM-1267; `[]` after a clean one). */
  failed?: NixFailure[];
  /** Checks that failed on what is installed (VM-2844); absent when none did. */
  failed_checks?: NixFailedCheck[];
}

export interface NixConvergeResult {
  revision: string;
  profiles: (Omit<NixProfileState, 'failed'> & {
    installed: string[];
    removed: string[];
    failed: { attr: string; error: string }[];
  })[];
}

export class NixError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'bootstrap_failed' | 'failed',
  ) {
    super(message);
    this.name = 'NixError';
  }
}

/** Runs a POSIX shell script with the store mounted read-write at `/nix` (the node's uid); resolves with its output. */
export interface NixRunner {
  run(script: string, opts?: { memoryMb?: number; timeoutMs?: number; readonlyStore?: boolean }): Promise<string>;
}

/** Profile directory name of a scope. */
export function profileName(s: NixScope): string {
  if (s.scope === 'shared') return 'shared';
  if (!PROJECT_ID.test(s.project_id)) throw new NixError(`invalid project id: ${s.project_id}`, 'invalid');
  return `project-${s.project_id}`;
}

function scopeOf(p: { scope: 'shared' | 'project'; project_id?: string | undefined }): NixScope {
  if (p.scope === 'shared') return { scope: 'shared' };
  if (!p.project_id) throw new NixError('a project profile needs project_id', 'invalid');
  return { scope: 'project', project_id: p.project_id };
}

/** Nix's architecture name of this node. */
export function nixArch(arch: string = process.arch): string {
  if (arch === 'arm64') return 'aarch64';
  if (arch === 'x64') return 'x86_64';
  throw new NixError(`no Nix release for ${arch}`, 'invalid');
}

/** Separates the lines of a failure's output on its one `VIBEM_FAIL` line (ASCII unit separator). */
const LINE_SEP = '\x1f';
/** The last 12 lines of `$out`, joined by {@link LINE_SEP}. */
const FAIL_TAIL = `printf %s "$out" | tail -n 12 | tr '\\n' '\\037'`;

/** Longest a check may take. */
const CHECK_TIMEOUT_S = 60;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Bootstrap (no root, no daemon): download the pinned release tarball, verify its sha256, copy its store paths into
 * `/nix/store`, register them and install Nix into the `default` profile — what the official installer does,
 * without touching anything outside `/nix`.
 */
export function bootstrapScript(arch: string): string {
  const sha = NIX_SHA256[arch];
  if (!sha) throw new NixError(`no pinned Nix checksum for ${arch}`, 'invalid');
  const name = `nix-${NIX_VERSION}-${arch}-linux`;
  return [
    'set -eu',
    'mkdir -p /tmp/home && export HOME=/tmp/home && cd /tmp',
    `export NIX_CONF_DIR=${CONF_DIR}`,
    `curl -fsSL --retry 3 -o nix.tar.xz https://releases.nixos.org/nix/nix-${NIX_VERSION}/${name}.tar.xz`,
    `echo '${sha}  nix.tar.xz' | sha256sum -c -`,
    'tar -xJf nix.tar.xz',
    'mkdir -p /nix/store /nix/var/nix',
    `for p in /tmp/${name}/store/*; do`,
    '  b=$(basename "$p")',
    '  [ -e "/nix/store/$b" ] && continue',
    '  rm -rf "/nix/store/$b.vibem-tmp"',
    '  cp -RP --preserve=timestamps "$p" "/nix/store/$b.vibem-tmp"',
    '  chmod -R a-w "/nix/store/$b.vibem-tmp"',
    '  mv "/nix/store/$b.vibem-tmp" "/nix/store/$b"',
    'done',
    `nix=$(ls -d /nix/store/*-nix-${NIX_VERSION} | head -n1)`,
    `"$nix/bin/nix-store" --load-db < /tmp/${name}/.reginfo`,
    '"$nix/bin/nix-env" -p /nix/var/nix/profiles/default -i "$nix"',
    `${NIX_BIN}/nix --version`,
  ].join('\n');
}

const SCRIPT_ENV = [
  'set -u',
  'mkdir -p /tmp/home && export HOME=/tmp/home',
  `export NIX_CONF_DIR=${CONF_DIR} XDG_CACHE_HOME=/nix/var/vibem/cache`,
  `mkdir -p ${PROFILES} ${GCROOTS}`,
];

/** Paths a session adds for its profiles (project first, then shared). */
export async function nixSessionPaths(
  storeDir: string,
  projectId?: string,
): Promise<{ bootstrapped: boolean; bins: string[]; man: string[] }> {
  const bootstrapped = await exists(join(storeDir, 'var', 'nix', 'profiles', 'default'));
  // Both profiles are listed even before they exist: a package installed during the session (an approved agent
  // request, task 298) shows up at once — the store is a live bind mount and a missing PATH entry costs nothing.
  const names = [
    ...(projectId && PROJECT_ID.test(projectId) ? [profileName({ scope: 'project', project_id: projectId })] : []),
    'shared',
  ];
  return {
    bootstrapped,
    bins: names.map((n) => `${PROFILES}/${n}/bin`),
    man: names.map((n) => `${PROFILES}/${n}/share/man`),
  };
}

async function exists(p: string): Promise<boolean> {
  return (await lstat(p).catch(() => null)) !== null;
}

interface ManifestElement {
  attrPath?: string;
  originalUrl?: string;
  url?: string;
  storePaths?: string[];
}

export interface NixManagerOptions {
  /** `<node-data>/nix` on this host. */
  storeDir: string;
  runner: NixRunner;
  /** Nix architecture (default: this process's). */
  arch?: string;
  log?: (msg: string) => void;
  /** Clock of the failure records (tests). */
  now?: () => Date;
}

/** The node's Nix store: bootstrap, converge profiles to package lists, list, GC — one writer at a time. */
export class NixManager {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: NixManagerOptions) {}

  /** Whether Nix is installed in the store. */
  bootstrapped(): Promise<boolean> {
    return exists(join(this.opts.storeDir, 'var', 'nix', 'profiles', 'default'));
  }

  /** Installs Nix into the store when it has none (idempotent); writes the Nix config every time. */
  ensureBootstrapped(): Promise<void> {
    return this.exclusive(() => this.bootstrapUnlocked());
  }

  /** Installed packages per profile (from the manifests; no container). Without `scopes`: every profile. */
  async list(scopes?: readonly NixScope[]): Promise<NixProfileState[]> {
    const dir = join(this.opts.storeDir, 'var', 'vibem', 'profiles');
    const names = scopes
      ? scopes.map(profileName)
      : (await readdir(dir).catch(() => [] as string[]))
          .filter((n) => n === 'shared' || (n.startsWith('project-') && !/-\d+-link$/.test(n)))
          .sort();
    const failures = await this.failures();
    const checks = await this.checks();
    const out: NixProfileState[] = [];
    for (const name of names) {
      const scope: NixScope =
        name === 'shared' ? { scope: 'shared' } : { scope: 'project', project_id: name.slice('project-'.length) };
      out.push({
        ...scope,
        packages: packagesOf(await this.manifest(name)),
        generation: await this.generation(name),
        failed: failures[name] ?? [],
        ...failedChecks(checks[name]),
      });
    }
    return out;
  }

  /**
   * Makes each given profile hold exactly its `attrs` from nixpkgs `revision`: missing ones are added, extra ones
   * removed, ones from another revision re-installed. A package that fails is reported and the rest continue.
   * Profiles not named are left alone.
   */
  async converge(input: { revision: string; profiles: readonly NixProfileSpec[] }): Promise<NixConvergeResult> {
    if (!REVISION.test(input.revision)) throw new NixError(`invalid nixpkgs revision: ${input.revision}`, 'invalid');
    for (const p of input.profiles) {
      profileName(scopeOf(p));
      for (const a of p.attrs) if (!ATTR.test(a)) throw new NixError(`invalid package attribute: ${a}`, 'invalid');
    }
    return this.exclusive(async () => {
      await this.bootstrapUnlocked();
      const ref = (rev: string) => `github:NixOS/nixpkgs/${rev}`;
      const plans: {
        spec: NixProfileSpec;
        name: string;
        add: { attr: string; revision: string }[];
        remove: { attr: string; name: string }[];
      }[] = [];
      for (const spec of input.profiles) {
        const name = profileName(scopeOf(spec));
        const elements = await this.manifest(name);
        // attr → the revision it must come from (its pin, else the input's).
        const want = new Map(
          spec.attrs.map((a) => {
            const [attr, pin] = a.split('@') as [string, string | undefined];
            return [attr, pin ?? input.revision] as const;
          }),
        );
        const have = new Map<string, { name: string; revision: string | null }>();
        for (const [el, e] of Object.entries(elements)) {
          const attr = attrOf(e);
          if (attr) have.set(attr, { name: el, revision: revisionOf(e) });
        }
        const remove = [...have]
          .filter(([attr, h]) => h.revision !== want.get(attr))
          .map(([attr, h]) => ({ attr, name: h.name }));
        const add = [...want]
          .filter(([attr, rev]) => have.get(attr)?.revision !== rev)
          .map(([attr, revision]) => ({ attr, revision }));
        plans.push({ spec, name, add, remove });
      }
      const lines = [...SCRIPT_ENV];
      for (const p of plans) {
        const prof = `${PROFILES}/${p.name}`;
        lines.push(`ln -sfn ${shq(prof)} ${shq(`${GCROOTS}/${p.name}`)}`);
        if (!p.add.length && !p.remove.length) continue;
        for (const r of p.remove) {
          lines.push(
            `if out=$(${NIX_BIN}/nix profile remove --profile ${shq(prof)} ${shq(r.name)} 2>&1); then echo ${shq(`VIBEM_RM ${p.name} ${r.attr}`)}; ` +
              `else echo ${shq(`VIBEM_FAIL ${p.name} ${r.attr}`)} "$(${FAIL_TAIL})"; fi`,
          );
        }
        for (const { attr: a, revision } of p.add) {
          lines.push(
            `if out=$(${NIX_BIN}/nix profile add --profile ${shq(prof)} ${shq(`${ref(revision)}#${a}`)} 2>&1); then echo ${shq(`VIBEM_ADD ${p.name} ${a}`)}; ` +
              `else echo ${shq(`VIBEM_FAIL ${p.name} ${a}`)} "$(${FAIL_TAIL})"; fi`,
          );
        }
      }
      const output = plans.some((p) => p.add.length || p.remove.length)
        ? await this.opts.runner.run(lines.join('\n'), { memoryMb: 2048, timeoutMs: 60 * 60_000 })
        : '';
      const result: NixConvergeResult = { revision: input.revision, profiles: [] };
      const failures = await this.failures();
      for (const p of plans) {
        const mine = (tag: string) =>
          output
            .split('\n')
            .filter((l) => l.startsWith(`${tag} ${p.name} `))
            .map((l) => l.slice(tag.length + p.name.length + 2));
        const at = (this.opts.now?.() ?? new Date()).toISOString();
        const records = mine('VIBEM_FAIL').map((l): NixFailure => {
          const [attr = '', ...rest] = l.split(' ');
          const lines = rest
            .join(' ')
            .split(LINE_SEP)
            .map((x) => x.trimEnd())
            .filter((x) => x.trim());
          const error = lines.map((x) => x.trim()).join(' ');
          return {
            attr,
            error: error.slice(-1000) || 'failed',
            log: lines.join('\n').slice(-4000) || 'failed',
            at,
          };
        });
        failures[p.name] = records;
        const failed = records.map((f) => ({ attr: f.attr, error: f.error }));
        const scope = scopeOf(p.spec);
        result.profiles.push({
          ...scope,
          packages: packagesOf(await this.manifest(p.name)),
          installed: mine('VIBEM_ADD'),
          removed: mine('VIBEM_RM'),
          failed,
        });
        for (const f of failed) this.opts.log?.(`nix: ${p.name} ${f.attr} failed: ${f.error}`);
      }
      await this.writeFailures(failures);
      const checks = await this.runChecks(plans.map((p, i) => ({ ...p, packages: result.profiles[i]!.packages })));
      plans.forEach((p, i) => Object.assign(result.profiles[i]!, failedChecks(checks[p.name])));
      return result;
    });
  }

  /**
   * Runs the checks of the given profiles (VM-2844) that have no passed result for this command and package yet, in one
   * throwaway container with the store read-only: a check cannot change what is installed. A failed check leaves the
   * package installed; it runs again at the next converge.
   */
  private async runChecks(
    profiles: readonly { name: string; spec: NixProfileSpec; packages: readonly NixPackage[] }[],
  ): Promise<Record<string, CheckRecord[]>> {
    const records = await this.checks();
    const due: { profile: string; attr: string; command: string; store: string }[] = [];
    let changed = false;
    for (const p of profiles) {
      const before = records[p.name] ?? [];
      const kept: CheckRecord[] = [];
      for (const [attr, command] of Object.entries(p.spec.smoke ?? {})) {
        const store = p.packages.find((x) => x.attr === attr)?.store_paths.join(' ');
        if (store === undefined) continue; // not installed: its install failure says why
        const passed = before.find((r) => r.ok && r.attr === attr && r.command === command && r.store === store);
        if (passed) kept.push(passed);
        else due.push({ profile: p.name, attr, command, store });
      }
      if (before.length || kept.length) changed = true;
      records[p.name] = kept;
    }
    if (due.length) {
      const script = [
        'mkdir -p /tmp/home && export HOME=/tmp/home',
        ...due.map(
          (d, i) =>
            `out=$(PATH=${shq(`${PROFILES}/${d.profile}/bin`)}:"$PATH" timeout -k 5 ${CHECK_TIMEOUT_S} sh -c ${shq(d.command)} </dev/null 2>&1); ` +
            `echo "VIBEM_CHECK ${i} $? $(${FAIL_TAIL})"`,
        ),
      ].join('\n');
      let output = '';
      let broken: string | null = null;
      try {
        output = await this.opts.runner.run(script, {
          memoryMb: 1024,
          timeoutMs: (due.length * (CHECK_TIMEOUT_S + 5) + 60) * 1000,
          readonlyStore: true,
        });
      } catch (err) {
        broken = err instanceof Error ? err.message : String(err);
      }
      const at = (this.opts.now?.() ?? new Date()).toISOString();
      const lines = output.split('\n');
      due.forEach((d, i) => {
        const line = lines.find((l) => l.startsWith(`VIBEM_CHECK ${i} `))?.slice(`VIBEM_CHECK ${i} `.length);
        const code = line === undefined ? null : Number(line.split(' ', 1)[0]);
        const said =
          line
            ?.replace(/^\d+ ?/, '')
            .split(LINE_SEP)
            .join('\n')
            .trimEnd() ?? '';
        const how =
          code === null
            ? `The check did not run: ${broken ?? 'no result'}`
            : code === 124
              ? `stopped after ${CHECK_TIMEOUT_S} s`
              : `exit ${code}`;
        const ok = code === 0;
        if (!ok) this.opts.log?.(`nix: check of ${d.profile} ${d.attr} failed: ${how}`);
        records[d.profile]!.push({
          attr: d.attr,
          command: d.command,
          store: d.store,
          ok,
          output: ok ? '' : [how, said.slice(-4000)].filter(Boolean).join('\n'),
          at,
        });
      });
    }
    if (due.length || changed) await this.writeChecks(records);
    return records;
  }

  /** Drops old profile generations and collects unreferenced store paths; resolves with the freed MiB. */
  gc(): Promise<{ freed_mb: number; deleted_paths: number }> {
    return this.exclusive(async () => {
      if (!(await this.bootstrapped())) return { freed_mb: 0, deleted_paths: 0 };
      const script = [
        ...SCRIPT_ENV,
        `for p in ${PROFILES}/*; do`,
        '  case "$p" in *-link) continue ;; esac',
        '  [ -L "$p" ] || continue',
        `  ${NIX_BIN}/nix-env -p "$p" --delete-generations old >/dev/null`,
        'done',
        `${NIX_BIN}/nix-store --gc 2>&1 | tail -n 1`,
      ].join('\n');
      const out = await this.opts.runner.run(script, { memoryMb: 1024, timeoutMs: 30 * 60_000 });
      const m = /(\d+) store paths deleted, ([\d.]+) (KiB|MiB|GiB) freed/.exec(out);
      if (!m) return { freed_mb: 0, deleted_paths: 0 };
      const n = Number(m[2]);
      const mb = m[3] === 'GiB' ? n * 1024 : m[3] === 'KiB' ? n / 1024 : n;
      return { freed_mb: Math.round(mb * 10) / 10, deleted_paths: Number(m[1]) };
    });
  }

  private async bootstrapUnlocked(): Promise<void> {
    const etc = join(this.opts.storeDir, 'var', 'vibem', 'etc');
    await mkdir(etc, { recursive: true });
    await writeFile(join(etc, 'nix.conf'), NIX_CONF);
    if (await this.bootstrapped()) return;
    this.opts.log?.(`nix: bootstrapping Nix ${NIX_VERSION}`);
    try {
      await this.opts.runner.run(bootstrapScript(this.opts.arch ?? nixArch()), {
        memoryMb: 1024,
        timeoutMs: 15 * 60_000,
      });
    } catch (err) {
      throw new NixError(
        `Nix bootstrap failed: ${err instanceof Error ? err.message : String(err)}`,
        'bootstrap_failed',
      );
    }
    if (!(await this.bootstrapped())) throw new NixError('Nix bootstrap left no default profile', 'bootstrap_failed');
  }

  /** The current generation number of a profile (`<name>-<n>-link`), null when it has none. */
  private async generation(name: string): Promise<number | null> {
    const target = await readlink(join(this.opts.storeDir, 'var', 'vibem', 'profiles', name)).catch(() => null);
    const m = target ? /-(\d+)-link$/.exec(target) : null;
    return m ? Number(m[1]) : null;
  }

  private get failuresFile(): string {
    return join(this.opts.storeDir, 'var', 'vibem', 'failures.json');
  }

  /** The last converge's failures per profile name (`{}` when none were recorded or the file is unreadable). */
  private async failures(): Promise<Record<string, NixFailure[]>> {
    try {
      const parsed = JSON.parse(await readFile(this.failuresFile, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, NixFailure[]> = {};
      for (const [name, list] of Object.entries(parsed as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        out[name] = list
          .filter(
            (f): f is NixFailure =>
              !!f &&
              typeof f === 'object' &&
              typeof (f as NixFailure).attr === 'string' &&
              typeof (f as NixFailure).error === 'string',
          )
          .map((f) => ({
            attr: f.attr,
            error: f.error,
            log: typeof f.log === 'string' ? f.log : f.error,
            at: String(f.at ?? ''),
          }));
      }
      return out;
    } catch {
      return {};
    }
  }

  private get checksFile(): string {
    return join(this.opts.storeDir, 'var', 'vibem', 'checks.json');
  }

  /** The last check results per profile name (`{}` when none were recorded or the file is unreadable). */
  private async checks(): Promise<Record<string, CheckRecord[]>> {
    try {
      const parsed = JSON.parse(await readFile(this.checksFile, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).map(([name, list]) => [
          name,
          (Array.isArray(list) ? (list as Partial<CheckRecord>[]) : []).filter(
            (r): r is CheckRecord =>
              !!r &&
              [r.attr, r.command, r.output, r.store, r.at].every((x) => typeof x === 'string') &&
              typeof r.ok === 'boolean',
          ),
        ]),
      );
    } catch {
      return {};
    }
  }

  private async writeChecks(checks: Record<string, CheckRecord[]>): Promise<void> {
    const kept = Object.fromEntries(Object.entries(checks).filter(([, l]) => l.length));
    try {
      await writeFile(this.checksFile, `${JSON.stringify(kept)}\n`);
    } catch (err) {
      this.opts.log?.(`nix: could not record checks: ${(err as Error).message}`);
    }
  }

  private async writeFailures(failures: Record<string, NixFailure[]>): Promise<void> {
    const kept = Object.fromEntries(Object.entries(failures).filter(([, l]) => l.length));
    try {
      await mkdir(join(this.opts.storeDir, 'var', 'vibem'), { recursive: true });
      await writeFile(this.failuresFile, `${JSON.stringify(kept)}\n`);
    } catch (err) {
      this.opts.log?.(`nix: could not record failures: ${(err as Error).message}`);
    }
  }

  /** Elements of a profile's current generation (`{}` when it has none), read from the data dir. */
  private async manifest(name: string): Promise<Record<string, ManifestElement>> {
    const profiles = join(this.opts.storeDir, 'var', 'vibem', 'profiles');
    let target = await readlink(join(profiles, name)).catch(() => null);
    // profile → <name>-<n>-link (relative) → /nix/store/<hash>-profile (absolute, inside the store).
    for (let i = 0; target && !target.startsWith(`${NIX_MOUNT}/store/`) && i < 4; i++) {
      target = await readlink(join(profiles, target)).catch(() => null);
    }
    if (!target?.startsWith(`${NIX_MOUNT}/store/`)) return {};
    const file = join(this.opts.storeDir, target.slice(NIX_MOUNT.length + 1), 'manifest.json');
    const body = await readFile(file, 'utf8').catch(() => null);
    if (!body) return {};
    try {
      const parsed = JSON.parse(body) as { elements?: unknown };
      const els = parsed.elements;
      if (els && typeof els === 'object' && !Array.isArray(els)) return els as Record<string, ManifestElement>;
    } catch {
      /* unreadable manifest: treated as empty */
    }
    return {};
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** The failed ones of a profile's checks as a field of its state. */
function failedChecks(records: readonly CheckRecord[] | undefined): Pick<NixProfileState, 'failed_checks'> {
  const failed = (records ?? []).filter((r) => !r.ok);
  return failed.length
    ? { failed_checks: failed.map(({ attr, command, output, at }) => ({ attr, command, output, at })) }
    : {};
}

/** `legacyPackages.<system>.<attr>` → `<attr>`. */
function attrOf(e: ManifestElement): string | null {
  const m = /^legacyPackages\.[^.]+\.(.+)$/.exec(e.attrPath ?? '');
  return m?.[1] ?? null;
}

function revisionOf(e: ManifestElement): string | null {
  const m = /nixpkgs\/([0-9a-f]{40})/.exec(e.originalUrl ?? e.url ?? '');
  return m?.[1] ?? null;
}

function packagesOf(elements: Record<string, ManifestElement>): NixPackage[] {
  return Object.values(elements)
    .map((e) => {
      const attr = attrOf(e);
      if (!attr) return null;
      const paths = e.storePaths ?? [];
      // Multi-output packages list e.g. `jq-1.8.2-man` or `sqlite-3.53.3-bin`: the version is without the output name.
      const v =
        /^\/nix\/store\/[a-z0-9]{32}-.+?-(\d[^/]*?)(?:-(?:bin|man|doc|dev|lib|out|info|devdoc|debug|data))?$/.exec(
          paths[0] ?? '',
        );
      return { attr, version: v?.[1] ?? null, revision: revisionOf(e), store_paths: paths };
    })
    .filter((p): p is NixPackage => p !== null)
    .sort((a, b) => a.attr.localeCompare(b.attr));
}

/**
 * The real runner: a throwaway container of the run image with `<data>/nix` at `/nix` (read-write), the node's uid,
 * memory-capped, labelled as a node job so a restarted node reaps it.
 */
export function containerNixRunner(opts: {
  runtime: Runtime;
  image: string;
  storeDir: string;
  user?: string;
  nodeId?: string;
}): NixRunner {
  return {
    async run(script, o = {}) {
      const handle = await opts.runtime.start({
        runId: `nix-${Date.now().toString(36)}`,
        image: opts.image,
        argv: ['sh', '-c', script],
        env: { NIX_SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt', HOME: '/tmp' },
        cwd: '/tmp',
        mounts: [{ source: opts.storeDir, target: NIX_MOUNT, readonly: o.readonlyStore === true }],
        limits: { memoryMb: o.memoryMb ?? 1024, cpus: 2, pids: 1024 },
        labels: {
          ...managedLabels({ kind: 'job', createdBy: 'system' }),
          ...(opts.nodeId ? { [VIBEM_LABELS.node]: opts.nodeId } : {}),
        },
        ...(opts.user ? { user: opts.user } : {}),
      });
      const timer = setTimeout(() => void handle.stop(2000), o.timeoutMs ?? 30 * 60_000);
      const lines: string[] = [];
      try {
        for await (const line of handle.output()) lines.push(line);
        const exit = await handle.wait();
        if (exit.exitCode !== 0) {
          throw new NixError(
            `exit ${exit.exitCode ?? exit.signal ?? '?'}: ${lines.slice(-5).join(' | ').slice(0, 800)}`,
            'failed',
          );
        }
        return lines.join('\n');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
