/**
 * Tool updates on a node (SPEC §17.30, task 211): provider CLIs live in `<data>/tools/<name>/<version>/` (npm prefix
 * layout, `bin/<exe>`) with a `current` symlink. An update looks up the version (the registry's latest unless one is
 * given), installs it into its own directory (in a throwaway container of the run image — the in-process node of a
 * master container has no npm), smoke-tests it (`<exe> --version` must name the version), switches `current`
 * atomically and keeps the previous {@link KEEP_PREVIOUS} versions for rollback. A failed install or smoke test removes
 * the new directory and leaves `current` alone. Sessions run the version they started with: their PATH names the
 * version directory, not `current`, and versions in use are never removed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import type { NodeDataDir, ToolPlatform } from './data-dir.js';
import type { ToolConformance } from './conformance.js';
import { removeTree } from './remove-tree.js';

/** One installable tool: an npm (or PyPI via uv) package with its bin, optionally a post-install step and session env. */
export interface ToolSpec {
  package: string;
  bin: string;
  /**
   * `npm` (default): `npm install -g --prefix <dir>`. `uv` (task 257): `uv tool install` of a PyPI package on a
   * uv-managed Python inside the version dir, installed with the dir mounted at its session path (uv writes absolute
   * paths into scripts).
   */
  kind?: 'npm' | 'uv' | 'binary';
  /** `binary` (task 291): the release asset of this node's architecture, verified before it is installed. */
  binary?: BinaryAsset;
  /** `version` (default): `<bin> --version` must name the version; `exists`: `bin/<bin>` must exist (MCP servers). */
  smoke?: 'version' | 'exists';
  /** One line for catalog views (`vibem tool catalog`, the setup wizard). */
  description: string;
  category: 'provider' | 'browser' | 'mcp';
  /** Pre-selected for the master's preinstall list (`--tools recommended`, decision 45 / task 266). */
  recommended: boolean;
  /**
   * POSIX shell run in the install container right after `npm install` (`$TOOL_DIR` = the version directory). A
   * failure fails the install and removes the directory.
   */
  postInstall?: string;
  /** Session env this tool needs; `{dir}` is the version directory as the session sees it. */
  env?: Readonly<Record<string, string>>;
}

/**
 * Playwright brings its own Chromium (task 288: no browser in any image): `playwright install chromium` downloads the
 * browser revision of this Playwright version into `<version>/browsers` and `bin/chromium` links its executable, so
 * the image's `/usr/local/bin/chromium` wrapper (browser MCPs, scripts) finds it on the session PATH. The run image keeps
 * Chromium's system libraries and fonts.
 */
const PLAYWRIGHT_POST_INSTALL = [
  'set -eu',
  'export PLAYWRIGHT_BROWSERS_PATH="$TOOL_DIR/browsers"',
  '"$TOOL_DIR/bin/playwright" install chromium',
  // Linux: chrome-linux*/chrome; macOS (native darwin installs, VM-2169): the main executable of the app bundle.
  `chrome=$(find "$TOOL_DIR/browsers" \\( -path '*chrome-linux*/chrome' -o -path '*chrome-mac*.app/Contents/MacOS/*' \\) ` +
    `-type f ! -path '*/Frameworks/*' | head -n1)`,
  'test -x "$chrome" || { echo "no chrome executable under $TOOL_DIR/browsers" >&2; exit 1; }',
  'ln -sfn "../${chrome#"$TOOL_DIR"/}" "$TOOL_DIR/bin/chromium"',
  '"$TOOL_DIR/bin/chromium" --version',
].join('\n');

/** Downloads one more Playwright browser into the version dir (its system libraries are in the run image or not). */
function playwrightBrowser(browser: 'firefox' | 'webkit'): string {
  return [
    'set -eu',
    'export PLAYWRIGHT_BROWSERS_PATH="$TOOL_DIR/browsers"',
    `"$TOOL_DIR/bin/playwright" install ${browser}`,
    `ls "$TOOL_DIR/browsers" | grep -q '^${browser}' || { echo "no ${browser} under $TOOL_DIR/browsers" >&2; exit 1; }`,
  ].join('\n');
}

/** Tools the node can install and update (npm packages): provider CLIs and optional tools (decision 45). */
export const TOOL_CATALOG = {
  claude: {
    package: '@anthropic-ai/claude-code',
    bin: 'claude',
    description: 'Claude Code CLI (provider)',
    category: 'provider',
    recommended: true,
  },
  codex: {
    package: '@openai/codex',
    bin: 'codex',
    description: 'Codex CLI (provider)',
    category: 'provider',
    recommended: true,
  },
  playwright: {
    package: 'playwright',
    bin: 'playwright',
    description: 'Playwright with its Chromium (browser tests, browser MCP servers)',
    category: 'browser',
    recommended: true,
    postInstall: PLAYWRIGHT_POST_INSTALL,
    env: { PLAYWRIGHT_BROWSERS_PATH: '{dir}/browsers' },
  },
  // Seed catalog (task 296, docs/TOOLS-CATALOG.md): further browsers and npm CLIs.
  'playwright-firefox': {
    package: 'playwright',
    bin: 'playwright',
    description: 'Playwright with Firefox (cross-browser runs)',
    category: 'browser',
    recommended: false,
    postInstall: playwrightBrowser('firefox'),
    env: { PLAYWRIGHT_BROWSERS_PATH: '{dir}/browsers' },
  },
  'playwright-webkit': {
    package: 'playwright',
    bin: 'playwright',
    description: 'Playwright with WebKit (Safari engine; cross-browser runs)',
    category: 'browser',
    recommended: false,
    postInstall: playwrightBrowser('webkit'),
    env: { PLAYWRIGHT_BROWSERS_PATH: '{dir}/browsers' },
  },
  lighthouse: {
    package: 'lighthouse',
    bin: 'lighthouse',
    description: 'Performance/SEO/accessibility audits of web pages (uses a Playwright Chromium)',
    category: 'browser',
    recommended: false,
  },
  axe: {
    package: '@axe-core/cli',
    bin: 'axe',
    description: 'Accessibility checks (WCAG) of web pages',
    category: 'browser',
    recommended: false,
  },
} as const satisfies Record<string, ToolSpec>;
export type ToolName = keyof typeof TOOL_CATALOG;
export const TOOL_NAMES = Object.keys(TOOL_CATALOG) as ToolName[];
/** The catalog's pre-selected tools (`--tools recommended`). */
export const RECOMMENDED_TOOLS = TOOL_NAMES.filter((n) => (TOOL_CATALOG as Record<string, ToolSpec>)[n]!.recommended);

/** Previous versions kept for rollback besides `current`. */
export const KEEP_PREVIOUS = 2;

/** npm versions we install (`1.2.3`, `0.172.0-alpha.1`); also a valid tool directory name. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;

/** A release binary for one architecture (task 291): resolved URL, integrity and the archive member. */
export interface BinaryAsset {
  url: string;
  /** Expected sha256 (hex), or null when only `checksumsUrl` gives it. */
  sha256: string | null;
  /** A `sha256sum`-format file that lists the asset's file name. */
  checksumsUrl: string | null;
  /** File inside a `.tar.gz`/`.tgz`/`.zip` asset; ignored for a plain binary. */
  member: string;
}

/** The node architecture as release assets name it (`arm64`, `amd64`). */
export function nodeArch(arch: string = process.arch): 'arm64' | 'amd64' {
  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64') return 'amd64';
  throw new ToolError(`binary installs support arm64 and amd64 nodes (this one is ${arch})`, 'unknown_tool');
}

export interface ToolRegistry {
  /** Latest published version of an npm package. */
  latest(pkg: string): Promise<string>;
}

export interface ToolInstallOptions {
  /** Shell run after the package install (`$TOOL_DIR` = the dir as the install container sees it). */
  postInstall?: string;
  /** Package manager (default npm); `binary`: a release download (`binary` describes it). */
  kind?: 'npm' | 'uv' | 'binary';
  binary?: BinaryAsset;
  /** The executable's name in `bin/` (binary installs). */
  bin?: string;
  /** The dir's path inside sessions (`/vibem/tools/<name>/<version>`): uv installs are mounted there. */
  sessionDir?: string;
}

export interface ToolInstaller {
  /**
   * Installs `pkg@version` with its bin into `dir` (empty, created; npm prefix layout, `bin/<exe>`), then runs
   * `postInstall` when given.
   */
  install(pkg: string, version: string, dir: string, opts?: ToolInstallOptions): Promise<void>;
  /** Output of `<dir>/bin/<bin> --version`; rejects when it fails. */
  smoke(dir: string, bin: string): Promise<string>;
}

export interface ToolState {
  name: string;
  package: string | null;
  current: string | null;
  versions: string[];
}

export interface ToolChange {
  name: string;
  previous: string | null;
  current: string | null;
  /** `installed` (new version), `switched` (already installed, made current), `unchanged`. */
  action: 'installed' | 'switched' | 'unchanged';
  smoke: string | null;
  removed: string[];
  /**
   * Format-drift check of the new version (task 217): only when asked for and the tool has one (claude, codex); see
   * conformance.ts.
   */
  conformance?: ToolConformance;
}

export class ToolError extends Error {
  constructor(
    message: string,
    readonly code: 'unknown_tool' | 'bad_version' | 'install_failed' | 'smoke_failed' | 'not_installed' | 'busy',
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolManagerOptions {
  dataDir: Pick<
    NodeDataDir,
    | 'tools'
    | 'currentTool'
    | 'toolVersionDir'
    | 'activateTool'
    | 'toolInstallState'
    | 'beginToolInstall'
    | 'finishToolInstall'
    | 'removeToolVersion'
    | 'unfinishedToolVersions'
  >;
  /**
   * The tool set this manager installs into (task VM-2169; default `linux` = `tools/`): a macOS node's host runs get a
   * second manager with `darwin-<arch>` and a {@link nativeToolInstaller}.
   */
  platform?: ToolPlatform;
  registry: ToolRegistry;
  installer: ToolInstaller;
  /** Versions used by live sessions, per tool (never removed). */
  inUse?: () => Record<string, readonly string[]>;
  keepPrevious?: number;
  log?: (msg: string) => void;
  /**
   * Conformance check of a freshly updated version (task 217, SPEC §17.31): one cheap real call compared with the mock
   * output schema; null for tools without one. Runs after the update when `update(…, { conformance: true })`.
   */
  conformance?: (name: string, version: string) => Promise<ToolConformance | null>;
}

/** Python of uv-installed tools (Debian's 3.11 in the run image is too old for some MCP servers, e.g. mcp-server-fetch). */
const UV_TOOL_PYTHON = '3.12';

/** Where sessions see the node's `tools/` (= `SESSION_PATHS.tools` of data-dir.ts, not imported: import cycle). */
const SESSION_TOOLS = '/vibem/tools';

/** The installable part of an MCP catalog entry (SPEC §13; task 257). */
export interface McpInstallSpec {
  name: string;
  command: string | null;
  install: {
    kind: string;
    package?: string | undefined;
    version?: string | undefined;
    arch?: Readonly<Record<string, string>> | undefined;
    /** `{os}` values per OS (`linux`, `darwin`; default the same name; task VM-2169). */
    os?: Readonly<Record<string, string>> | undefined;
    sha256?: Readonly<Record<string, string>> | undefined;
    checksums?: string | undefined;
    member?: string | undefined;
  } | null;
}

/** Node tool name of an installed MCP server. */
export const mcpToolName = (server: string) => `mcp-${server}`;

/**
 * The tool spec and pinned version of an MCP server with an `npx` (npm), `uvx`/`pip` (uv) or `binary` (release
 * download, task 291) install; null for servers that need no install (`preinstalled`, remote). `docker` installs are
 * not supported (they would need Docker inside runs, task 97).
 */
export function mcpToolSpec(
  server: McpInstallSpec,
  arch?: string,
  platform: ToolPlatform = 'linux',
): { tool: string; version: string; spec: ToolSpec } | null {
  const install = server.install;
  if (!install || install.kind === 'preinstalled') return null;
  if (install.kind !== 'npx' && install.kind !== 'uvx' && install.kind !== 'pip' && install.kind !== 'binary') {
    throw new ToolError(`MCP ${server.name}: ${install.kind} installs are not supported on nodes`, 'unknown_tool');
  }
  if (!install.package || !install.version || !server.command) {
    throw new ToolError(
      `MCP ${server.name}: an install needs a package, a pinned version and a command`,
      'bad_version',
    );
  }
  if (!SEMVER.test(install.version)) {
    throw new ToolError(`MCP ${server.name}: version ${install.version} is not an exact version`, 'bad_version');
  }
  if (server.command.includes('/')) {
    throw new ToolError(
      `MCP ${server.name}: the command of an installed server is a bin name, not a path`,
      'bad_version',
    );
  }
  const binary =
    install.kind === 'binary' ? binaryAsset(server.name, server.command, install, arch, platform) : undefined;
  return {
    tool: mcpToolName(server.name),
    version: install.version,
    spec: {
      package: binary ? binary.url : install.package,
      bin: server.command,
      kind: install.kind === 'npx' ? 'npm' : install.kind === 'binary' ? 'binary' : 'uv',
      ...(binary ? { binary } : {}),
      smoke: 'exists',
      description: `MCP server ${server.name}`,
      category: 'mcp',
      recommended: false,
    },
  };
}

/**
 * The release asset of a `binary` install for this node's architecture (task 291). A darwin tool set (task VM-2169)
 * needs a template with `{os}` (a Linux asset would not run on a Mac) and takes the `darwin-<arch>` keys of `arch` and
 * `sha256`; the plain `<arch>` keys are the Linux asset's.
 */
export function binaryAsset(
  name: string,
  command: string,
  install: NonNullable<McpInstallSpec['install']>,
  archName?: string,
  platform: ToolPlatform = 'linux',
): BinaryAsset {
  const arch = nodeArch(archName);
  const os = platform === 'linux' ? 'linux' : 'darwin';
  const key = os === 'linux' ? arch : `darwin-${arch}`;
  if (os === 'darwin' && !install.package!.includes('{os}')) {
    throw new ToolError(
      `MCP ${name}: no darwin asset (the binary URL has no {os}; it is a Linux build)`,
      'bad_version',
    );
  }
  const archValue = install.arch?.[key] ?? install.arch?.[arch] ?? arch;
  const osValue = install.os?.[os] ?? os;
  const fill = (t: string) =>
    t.replaceAll('{version}', install.version!).replaceAll('{arch}', archValue).replaceAll('{os}', osValue);
  const url = fill(install.package!);
  const checksumsUrl = install.checksums ? fill(install.checksums) : null;
  const sha256 = install.sha256?.[key] ?? null;
  const https = /^https:\/\/[^\s'"`$\\]+$/;
  if (!https.test(url)) throw new ToolError(`MCP ${name}: the binary URL must be https (${url})`, 'bad_version');
  if (checksumsUrl && !https.test(checksumsUrl)) {
    throw new ToolError(`MCP ${name}: the checksums URL must be https (${checksumsUrl})`, 'bad_version');
  }
  if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ToolError(`MCP ${name}: sha256 for ${key} is not a hex digest`, 'bad_version');
  }
  if (!sha256 && !checksumsUrl) {
    throw new ToolError(
      `MCP ${name}: no sha256 for ${key} and no checksums URL — refusing an unverified binary`,
      'bad_version',
    );
  }
  const member = install.member ?? command;
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}$/.test(member) || member.split('/').includes('..')) {
    throw new ToolError(`MCP ${name}: invalid archive member ${member}`, 'bad_version');
  }
  return { url, sha256, checksumsUrl, member };
}

/**
 * POSIX shell of a binary install in the run image (curl, sha256sum, tar, unzip): downloads `$ASSET_URL`, checks it
 * against `$ASSET_SHA256` and/or the line for its file name in `$ASSET_SUMS`, extracts `$ASSET_MEMBER` from an archive
 * (or takes the download as the binary) and installs it as `$TOOL_DIR/bin/$TOOL_BIN`. Values come in as env vars, never
 * spliced into the script.
 */
export const BINARY_INSTALL_SCRIPT = [
  'set -eu',
  'work=$(mktemp -d)',
  'file=${ASSET_URL##*/}',
  'file=${file%%[?]*}',
  'curl -fsSL --retry 2 -o "$work/$file" "$ASSET_URL"',
  'actual=$(sha256sum "$work/$file" | cut -d" " -f1)',
  'if [ -n "${ASSET_SHA256:-}" ] && [ "$actual" != "$ASSET_SHA256" ]; then',
  '  echo "checksum mismatch for $file: expected $ASSET_SHA256, got $actual" >&2; exit 1',
  'fi',
  'if [ -n "${ASSET_SUMS:-}" ]; then',
  '  curl -fsSL --retry 2 -o "$work/sums" "$ASSET_SUMS"',
  '  listed=$(awk -v f="$file" \'($2 == f || $2 == "*" f) && !n++ { print $1 }\' "$work/sums")',
  '  [ -n "$listed" ] || { echo "$file is not listed in $ASSET_SUMS" >&2; exit 1; }',
  '  [ "$listed" = "$actual" ] || { echo "checksum mismatch for $file: listed $listed, got $actual" >&2; exit 1; }',
  'fi',
  'mkdir -p "$work/x" "$TOOL_DIR/bin"',
  'case "$file" in',
  '  *.tar.gz|*.tgz) tar -xzf "$work/$file" -C "$work/x" "$ASSET_MEMBER" ;;',
  '  *.zip) unzip -q "$work/$file" "$ASSET_MEMBER" -d "$work/x" ;;',
  '  *) cp "$work/$file" "$work/x/bin.tmp"; ASSET_MEMBER=bin.tmp ;;',
  'esac',
  '[ -f "$work/x/$ASSET_MEMBER" ] || { echo "$ASSET_MEMBER not found in $file" >&2; exit 1; }',
  'install -m 755 "$work/x/$ASSET_MEMBER" "$TOOL_DIR/bin/$TOOL_BIN"',
  'chmod -R a+rX "$TOOL_DIR"',
  'rm -rf "$work"',
].join('\n');

export class ToolManager {
  private readonly busy = new Map<string, Promise<void>>();
  /** Specs of MCP servers installed through {@link ensureMcp} (task 257), by tool name. */
  private readonly dynamic = new Map<string, ToolSpec>();

  constructor(private readonly opts: ToolManagerOptions) {}

  /** The tool set this manager works on (`linux` unless a macOS host one). */
  get platform(): ToolPlatform {
    return this.opts.platform ?? 'linux';
  }

  /** Every catalog tool and every installed tool with its versions (oldest first) and `current`. */
  async list(): Promise<ToolState[]> {
    const installed = new Map((await this.opts.dataDir.tools(this.platform)).map((t) => [t.name, t]));
    const names = [...new Set([...TOOL_NAMES, ...installed.keys()])].sort();
    return Promise.all(
      names.map(async (name) => {
        const t = installed.get(name);
        return {
          name,
          package: name in TOOL_CATALOG ? TOOL_CATALOG[name as ToolName].package : null,
          current: t?.version ?? (await this.opts.dataDir.currentTool(name, this.platform)) ?? null,
          versions: sortVersions(t?.versions ?? []),
        };
      }),
    );
  }

  /**
   * Installs (or re-activates) `version` — default: the registry's latest — and makes it current. `keep` = versions
   * projects pin (task 280): the cleanup leaves them.
   */
  async update(
    name: string,
    version?: string,
    keep: readonly string[] = [],
    opts: { conformance?: boolean } = {},
  ): Promise<ToolChange> {
    const change = await this.change(name, version, keep);
    // After the switch, outside the tool's lock: the new version is current whatever the check finds.
    if (opts.conformance && change.action !== 'unchanged' && change.current && this.opts.conformance) {
      const conformance = await this.opts
        .conformance(name, change.current)
        .catch((err: unknown): ToolConformance => ({ status: 'failed', reason: message(err).slice(0, 500) }));
      if (conformance) return { ...change, conformance };
    }
    return change;
  }

  private change(name: string, version: string | undefined, keep: readonly string[]): Promise<ToolChange> {
    return this.exclusive(name, async () => {
      const spec = catalogSpec(name, this.dynamic);
      const target = version ?? (await this.opts.registry.latest(spec.package));
      const previous = (await this.opts.dataDir.currentTool(name, this.platform)) ?? null;
      if (previous === target)
        return { name, previous, current: target, action: 'unchanged', smoke: null, removed: [] };
      const { installed, smoke } = await this.installVersion(name, target, true);
      await this.opts.dataDir.activateTool(name, target, this.platform);
      this.opts.log?.(`tool ${name}: ${previous ?? 'none'} → ${target}`);
      const removed = await this.prune(name, target, [...keep, ...(previous ? [previous] : [])]);
      return { name, previous, current: target, action: installed ? 'installed' : 'switched', smoke, removed };
    });
  }

  /**
   * Makes sure `version` is installed (and smoke-tested) without touching `current` — for a project pin at run start
   * (task 280). Returns whether it had to install.
   */
  ensure(name: string, version: string): Promise<boolean> {
    return this.exclusive(name, async () => (await this.installVersion(name, version, false)).installed, true);
  }

  /**
   * First use of a catalog tool (task 259: no provider CLI in any image): installs the registry's latest version and
   * makes it current when the node has no `current` yet. Returns the version installed, or null when one was there.
   */
  async ensureCurrent(name: string): Promise<string | null> {
    catalog(name);
    if (await this.opts.dataDir.currentTool(name, this.platform)) return null;
    return this.exclusive(
      name,
      async () => {
        if (await this.opts.dataDir.currentTool(name, this.platform)) return null; // installed while we waited
        const spec = catalog(name);
        const target = await this.opts.registry.latest(spec.package).catch((err: unknown) => {
          throw new ToolError(`looking up ${spec.package} failed: ${message(err)}`, 'install_failed');
        });
        await this.installVersion(name, target, false);
        await this.opts.dataDir.activateTool(name, target, this.platform);
        this.opts.log?.(`tool ${name}: first use, installed ${target}`);
        return target;
      },
      true,
    );
  }

  /**
   * Installs an MCP server's pinned version (npx → npm, uvx/pip → uv) into `tools/mcp-<name>/<version>/` unless
   * present and makes it current (task 257). Returns the tool, version and whether it installed now; null for servers
   * without an install.
   */
  async ensureMcp(server: McpInstallSpec): Promise<{ tool: string; version: string; installed: boolean } | null> {
    const found = mcpToolSpec(server, undefined, this.platform);
    if (!found) return null;
    const { tool, version, spec } = found;
    if (tool in TOOL_CATALOG) throw new ToolError(`MCP tool name ${tool} clashes with the catalog`, 'unknown_tool');
    this.dynamic.set(tool, spec);
    return this.exclusive(
      tool,
      async () => {
        const { installed } = await this.installVersion(tool, version, false);
        if ((await this.opts.dataDir.currentTool(tool, this.platform)) !== version)
          await this.opts.dataDir.activateTool(tool, version, this.platform);
        if (installed) {
          this.opts.log?.(`tool ${tool}: installed ${version}`);
          await this.prune(tool, version, []);
        }
        return { tool, version, installed };
      },
      true,
    );
  }

  /**
   * Installs `target` unless present; smoke-tests it when installed now or when `smokeExisting`. An install that a node
   * restart cut off is done again (task VM-2266); a version without an install mark (from before the marks) is checked
   * once and, when it does not work and no live session uses it, installed again.
   */
  private async installVersion(
    name: string,
    target: string,
    smokeExisting: boolean,
  ): Promise<{ installed: boolean; smoke: string | null }> {
    const spec = catalogSpec(name, this.dynamic);
    if (!SEMVER.test(target)) throw new ToolError(`invalid version ${target} for ${name}`, 'bad_version');
    const { dataDir } = this.opts;
    const state = await dataDir.toolInstallState(name, target, this.platform);
    if (state === 'installed' && !smokeExisting) return { installed: false, smoke: null };
    if (state === 'installed' || state === 'unknown') {
      try {
        const smoke = await this.smokeVersion(name, target, spec);
        if (state === 'unknown') await dataDir.finishToolInstall(name, target, this.platform);
        return { installed: false, smoke };
      } catch (err) {
        if (state === 'installed' || this.opts.inUse?.()[name]?.includes(target)) throw err;
        this.opts.log?.(`tool ${name}: ${message(err)}; installing ${target} again`);
      }
    } else if (state === 'installing') {
      this.opts.log?.(`tool ${name}: the install of ${target} was cut off; installing it again`);
    }
    const dir = await dataDir.beginToolInstall(name, target, this.platform);
    try {
      const opts: ToolInstallOptions = {
        ...(spec.postInstall !== undefined ? { postInstall: spec.postInstall } : {}),
        ...(spec.kind === 'uv' ? { kind: 'uv' as const, sessionDir: `${SESSION_TOOLS}/${name}/${target}` } : {}),
        ...(spec.kind === 'binary' && spec.binary
          ? { kind: 'binary' as const, binary: spec.binary, bin: spec.bin }
          : {}),
      };
      await (Object.keys(opts).length
        ? this.opts.installer.install(spec.package, target, dir, opts)
        : this.opts.installer.install(spec.package, target, dir));
    } catch (err) {
      await dataDir.removeToolVersion(name, target, this.platform);
      throw new ToolError(`installing ${spec.package}@${target} failed: ${message(err)}`, 'install_failed');
    }
    try {
      const smoke = await this.smokeVersion(name, target, spec);
      await dataDir.finishToolInstall(name, target, this.platform);
      return { installed: true, smoke };
    } catch (err) {
      await dataDir.removeToolVersion(name, target, this.platform);
      throw err;
    }
  }

  /** The check of an installed version: its version line, or null for tools whose command is only looked up. */
  private async smokeVersion(name: string, target: string, spec: ToolSpec): Promise<string | null> {
    const dir = await this.opts.dataDir.toolVersionDir(name, target, this.platform);
    try {
      if (spec.smoke === 'exists') {
        // uv links point at the session path, so only the link itself is checked here (the MCP check runs it).
        if (!(await lstat(join(dir, 'bin', spec.bin)).catch(() => null))) throw new Error(`no bin/${spec.bin}`);
        return null;
      }
      const output = (await this.opts.installer.smoke(dir, spec.bin)).trim();
      if (!output.includes(target)) throw new Error(`\`${spec.bin} --version\` printed "${output.slice(0, 200)}"`);
      // The version line, not warnings the CLI prints around it (codex: "WARNING: could not create PATH aliases", 275).
      return output
        .split('\n')
        .find((l) => l.includes(target))!
        .trim();
    } catch (err) {
      throw new ToolError(`smoke test of ${name} ${target} failed: ${message(err)}`, 'smoke_failed');
    }
  }

  /** Makes `version` (default: the newest installed version older than `current`) current again. */
  rollback(name: string, version?: string): Promise<ToolChange> {
    return this.exclusive(name, async () => {
      const previous = (await this.opts.dataDir.currentTool(name, this.platform)) ?? null;
      const versions = await this.versions(name);
      const target =
        version ?? [...versions].reverse().find((v) => previous !== null && compareVersions(v, previous) < 0);
      if (!target || !versions.includes(target)) {
        throw new ToolError(
          version ? `${name} ${version} is not installed` : `${name} has no older version to roll back to`,
          'not_installed',
        );
      }
      if (target !== previous) await this.opts.dataDir.activateTool(name, target, this.platform);
      this.opts.log?.(`tool ${name}: rolled back ${previous ?? 'none'} → ${target}`);
      return {
        name,
        previous,
        current: target,
        action: target === previous ? 'unchanged' : 'switched',
        smoke: null,
        removed: [],
      };
    });
  }

  /**
   * Removes older semver versions beyond `current` + the newest {@link KEEP_PREVIOUS} older ones. Never removed
   * (task 284): versions newer than `current` (a deliberate downgrade keeps the way back), non-semver directories
   * (the test kit's `mock`, SPEC §17.31), versions in use by live sessions and `keep` (pins, the version that was
   * current before this change — the rollback target). What a cut-off install left goes too (task VM-2266; the caller
   * holds the tool's lock, so no install of it is running).
   */
  private async prune(name: string, current: string, keepVersions: readonly string[]): Promise<string[]> {
    const keep = this.opts.keepPrevious ?? KEEP_PREVIOUS;
    const inUse = new Set([...(this.opts.inUse?.()[name] ?? []), ...keepVersions]);
    const older = (await this.versions(name)).filter(
      (v) => v !== current && SEMVER.test(v) && SEMVER.test(current) && compareVersions(v, current) < 0,
    );
    const kept = new Set(keep > 0 ? older.slice(-keep) : []);
    for (const v of await this.opts.dataDir.unfinishedToolVersions(name, this.platform))
      await this.opts.dataDir.removeToolVersion(name, v, this.platform);
    const removed: string[] = [];
    for (const v of older) {
      if (kept.has(v) || inUse.has(v)) continue;
      await this.opts.dataDir.removeToolVersion(name, v, this.platform);
      removed.push(v);
    }
    return removed;
  }

  private async versions(name: string): Promise<string[]> {
    return sortVersions((await this.opts.dataDir.tools(this.platform)).find((t) => t.name === name)?.versions ?? []);
  }

  /** One change per tool at a time; `wait` queues behind a running one (run starts) instead of failing `busy`. */
  private async exclusive<T>(name: string, fn: () => Promise<T>, wait = false): Promise<T> {
    catalogSpec(name, this.dynamic);
    while (this.busy.has(name)) {
      if (!wait) throw new ToolError(`an update of ${name} is already running`, 'busy');
      await this.busy.get(name);
    }
    const p = fn();
    const settled = p.then(
      () => undefined,
      () => undefined,
    );
    this.busy.set(name, settled);
    try {
      return await p;
    } finally {
      this.busy.delete(name);
    }
  }
}

/** One tool set's part of a listing over several sets (VM-2172). */
export interface ToolSetState {
  platform: ToolPlatform;
  current: string | null;
  versions: string[];
}

/** One tool set's outcome of a change over several sets: its change or why it failed. */
export interface ToolSetOutcome {
  platform: ToolPlatform;
  change?: ToolChange;
  error?: string;
}

/**
 * The tool sets of a node as one (VM-2172): a macOS node with the host runtime has the Linux `tools/` (container runs)
 * and its darwin set (host runs); `tools.list|update|rollback` and `mcp.install` over the node channel work on both.
 * - **list**: one entry per tool; `current` is the oldest current of the sets that have the tool (an update is due
 *   while one set lags behind: the master compares it with the latest), `versions` all of them, `sets` per set.
 * - **update**: every set that has the tool, or every set when none has it yet (a Mac without Docker installs where it
 *   can). A set that held the tool and failed fails the call (the others keep their result); a fresh install that
 *   failed in one set while another succeeded is only reported in `sets`.
 * - **rollback**: the sets that have the tool; a set without the version is skipped when another one switched.
 * - **ensureMcp**: every set; one success is enough (a darwin set refuses Linux-only binaries).
 */
export class ToolSets {
  constructor(
    readonly managers: readonly ToolManager[],
    private readonly log?: (msg: string) => void,
  ) {
    if (!managers.length) throw new Error('ToolSets needs a tool manager');
  }

  async list(): Promise<(ToolState & { sets: ToolSetState[] })[]> {
    const lists = await Promise.all(this.managers.map(async (m) => ({ platform: m.platform, tools: await m.list() })));
    const names = [...new Set(lists.flatMap((l) => l.tools.map((t) => t.name)))].sort();
    return names.map((name) => {
      const parts = lists.flatMap((l) => {
        const t = l.tools.find((x) => x.name === name);
        return t ? [{ platform: l.platform, tool: t }] : [];
      });
      const held = parts.filter((p) => p.tool.current !== null || p.tool.versions.length > 0);
      const currents = sortVersions(held.flatMap((p) => (p.tool.current ? [p.tool.current] : [])));
      return {
        name,
        package: parts.find((p) => p.tool.package !== null)?.tool.package ?? null,
        current: currents[0] ?? null,
        versions: sortVersions([...new Set(held.flatMap((p) => p.tool.versions))]),
        sets: held.map((p) => ({ platform: p.platform, current: p.tool.current, versions: p.tool.versions })),
      };
    });
  }

  async update(
    name: string,
    version?: string,
    keep: readonly string[] = [],
    opts: { conformance?: boolean } = {},
  ): Promise<ToolChange & { sets: ToolSetOutcome[] }> {
    const held = await this.holding(name);
    const targets = held.length ? held : [...this.managers];
    const outcomes = await this.each(targets, (m) => m.update(name, version, keep, opts));
    return this.combine(name, 'update', outcomes, (o) => held.some((m) => m.platform === o.platform));
  }

  async rollback(name: string, version?: string): Promise<ToolChange & { sets: ToolSetOutcome[] }> {
    const held = await this.holding(name);
    if (!held.length) return { ...(await this.managers[0]!.rollback(name, version)), sets: [] }; // its error
    const outcomes = await this.each(held, (m) => m.rollback(name, version));
    return this.combine(name, 'rollback', outcomes, (o) => o.code !== 'not_installed');
  }

  async ensureMcp(server: McpInstallSpec): Promise<{ tool: string; version: string; installed: boolean } | null> {
    const results = await this.each([...this.managers], (m) => m.ensureMcp(server));
    const ok = results.filter((r) => r.value !== undefined);
    if (!ok.length) throw results[0]!.err;
    for (const r of results) {
      if (r.err) this.log?.(`MCP ${server.name}: the ${r.platform} install failed: ${r.error}`);
    }
    const found = ok.map((r) => r.value).find((v) => v !== null);
    if (!found) return null;
    return { ...found, installed: ok.some((r) => r.value?.installed === true) };
  }

  /** Managers whose set has the tool (a `current`). */
  private async holding(name: string): Promise<ToolManager[]> {
    const lists = await Promise.all(this.managers.map((m) => m.list()));
    return this.managers.filter((_, i) => lists[i]!.some((t) => t.name === name && t.current !== null));
  }

  private each<T>(
    managers: readonly ToolManager[],
    fn: (m: ToolManager) => Promise<T>,
  ): Promise<{ platform: ToolPlatform; value?: T; err?: unknown; error?: string; code?: string }[]> {
    return Promise.all(
      managers.map((m) =>
        fn(m).then(
          (value) => ({ platform: m.platform, value }),
          (err: unknown) => ({
            platform: m.platform,
            err,
            error: message(err),
            ...(err instanceof ToolError ? { code: err.code } : {}),
          }),
        ),
      ),
    );
  }

  /** One change from the sets' outcomes; a failure `fatal` names throws even when another set succeeded. */
  private combine(
    name: string,
    what: string,
    outcomes: { platform: ToolPlatform; value?: ToolChange; err?: unknown; error?: string; code?: string }[],
    fatal: (o: { platform: ToolPlatform; code?: string }) => boolean,
  ): ToolChange & { sets: ToolSetOutcome[] } {
    const ok = outcomes.flatMap((o) => (o.value ? [o.value] : []));
    const failed = outcomes.filter((o) => o.err !== undefined);
    if (!ok.length) throw failed[0]!.err;
    const sets = outcomes.map((o) => ({
      platform: o.platform,
      ...(o.value ? { change: o.value } : { error: o.error ?? 'failed' }),
    }));
    const hard = failed.filter(fatal);
    if (hard.length) {
      const done = outcomes.filter((o) => o.value).map((o) => `${o.platform}: ${o.value!.current ?? 'none'}`);
      const first = hard[0]!.err;
      throw new ToolError(
        `${what} of ${name} failed on ${hard.map((o) => `${o.platform}: ${o.error}`).join('; ')} (${done.join(', ')})`,
        first instanceof ToolError ? first.code : 'install_failed',
      );
    }
    for (const o of failed) this.log?.(`tool ${name}: ${what} on ${o.platform} failed: ${o.error}`);
    const previous = sortVersions(ok.flatMap((c) => (c.previous ? [c.previous] : [])))[0] ?? null;
    const action = ok.some((c) => c.action === 'installed')
      ? 'installed'
      : ok.some((c) => c.action === 'switched')
        ? 'switched'
        : 'unchanged';
    const conformance = ok.find((c) => c.conformance)?.conformance;
    return {
      name,
      previous,
      current: ok[0]!.current,
      action,
      smoke: ok.find((c) => c.smoke !== null)?.smoke ?? null,
      removed: [...new Set(ok.flatMap((c) => c.removed))],
      ...(conformance ? { conformance } : {}),
      sets,
    };
  }
}

/** Session env of a tool version (`{dir}` → `sessionDir`), e.g. Playwright's browser path. */
export function toolSessionEnv(name: string, sessionDir: string): Record<string, string> {
  const spec = (TOOL_CATALOG as Record<string, ToolSpec>)[name];
  return Object.fromEntries(Object.entries(spec?.env ?? {}).map(([k, v]) => [k, v.replaceAll('{dir}', sessionDir)]));
}

function catalogSpec(name: string, dynamic?: ReadonlyMap<string, ToolSpec>): ToolSpec {
  const spec = dynamic?.get(name);
  if (spec) return spec;
  return catalog(name);
}

function catalog(name: string): ToolSpec {
  if (!(name in TOOL_CATALOG)) {
    throw new ToolError(`unknown tool ${name} (known: ${TOOL_NAMES.join(', ')})`, 'unknown_tool');
  }
  return TOOL_CATALOG[name as ToolName];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Semver-ish order: numeric parts first, a pre-release before its release; other names sort last by name. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v);
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return pa ? -1 : pb ? 1 : a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  if (pa[4] === pb[4]) return 0;
  if (pa[4] === undefined) return 1;
  if (pb[4] === undefined) return -1;
  return pa[4].localeCompare(pb[4], 'en', { numeric: true });
}

export const sortVersions = (versions: readonly string[]) => [...versions].sort(compareVersions);

/** The public npm registry (or a mirror): `GET <base>/<pkg>/latest`. */
export function npmRegistry(base = 'https://registry.npmjs.org', f: typeof fetch = fetch): ToolRegistry {
  return {
    async latest(pkg) {
      const res = await f(`${base.replace(/\/$/, '')}/${pkg.replace('/', '%2f')}/latest`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new ToolError(`registry: HTTP ${res.status} for ${pkg}`, 'install_failed');
      const body = (await res.json()) as { version?: unknown };
      if (typeof body.version !== 'string') throw new ToolError(`registry: no version for ${pkg}`, 'install_failed');
      return body.version;
    },
  };
}

/**
 * Installs with npm in a throwaway container of the run image (memory-capped, the node's uid), the version directory
 * bind-mounted at the identical path so the npm prefix matches where sessions see it relative to `tools/`.
 */
export function containerToolInstaller(opts: {
  runtime: Runtime;
  image: string;
  user?: string;
  /** This node's ULID: install containers carry `vibem.node` so a restarted node reaps them (task 285). */
  nodeId?: string;
  timeoutMs?: number;
}): ToolInstaller {
  const run = async (
    name: string,
    argv: string[],
    dir: string,
    readonly: boolean,
    extraEnv: Record<string, string> = {},
    target = dir,
  ): Promise<string> => {
    const handle = await opts.runtime.start({
      runId: `tool-${name}-${Date.now().toString(36)}`,
      image: opts.image,
      argv,
      env: {
        npm_config_update_notifier: 'false',
        npm_config_fund: 'false',
        npm_config_audit: 'false',
        HOME: '/tmp',
        ...extraEnv,
      },
      cwd: '/tmp',
      mounts: [{ source: dir, target, readonly }],
      limits: { memoryMb: 1024, cpus: 1, pids: 512 },
      labels: {
        ...managedLabels({ kind: 'job', createdBy: 'system' }),
        ...(opts.nodeId ? { [VIBEM_LABELS.node]: opts.nodeId } : {}),
      },
      ...(opts.user ? { user: opts.user } : {}),
    });
    const timer = setTimeout(() => void handle.stop(2000), opts.timeoutMs ?? 10 * 60_000);
    const lines: string[] = [];
    try {
      for await (const line of handle.output()) lines.push(line);
      const exit = await handle.wait();
      if (exit.exitCode !== 0) {
        throw new Error(`exit ${exit.exitCode ?? exit.signal ?? '?'}: ${lines.slice(-5).join(' | ').slice(0, 500)}`);
      }
      return lines.join('\n');
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async install(pkg, version, dir, o = {}) {
      if (o.kind === 'binary') {
        if (!o.binary || !o.bin) throw new Error('binary install without an asset');
        await run('install', ['sh', '-euc', BINARY_INSTALL_SCRIPT], dir, false, {
          TOOL_DIR: dir,
          TOOL_BIN: o.bin,
          ASSET_URL: o.binary.url,
          ASSET_SHA256: o.binary.sha256 ?? '',
          ASSET_SUMS: o.binary.checksumsUrl ?? '',
          ASSET_MEMBER: o.binary.member,
        });
        return;
      }
      if (o.kind === 'uv') {
        // A PyPI package as a uv tool on a uv-managed Python, all inside the version dir, mounted where sessions see
        // it: uv writes absolute paths (venv scripts, bin links), so they must be the session's.
        const target = o.sessionDir ?? dir;
        const script =
          'export UV_TOOL_DIR="$TOOL_DIR/uv" UV_TOOL_BIN_DIR="$TOOL_DIR/bin" UV_PYTHON_INSTALL_DIR="$TOOL_DIR/python" ' +
          'UV_CACHE_DIR=/tmp/uv-cache UV_LINK_MODE=copy UV_PYTHON_PREFERENCE=only-managed\n' +
          `uv tool install --python ${UV_TOOL_PYTHON} "$TOOL_PKG"\n` +
          'chmod -R a+rX "$TOOL_DIR"' +
          (o.postInstall ? `\n${o.postInstall}` : '');
        await run(
          'install',
          ['sh', '-euc', script],
          dir,
          false,
          { TOOL_DIR: target, TOOL_PKG: `${pkg}==${version}` },
          target,
        );
        return;
      }
      const npm = ['npm', 'install', '-g', '--prefix', dir, '--no-audit', '--no-fund', `${pkg}@${version}`];
      if (o.postInstall === undefined) {
        await run('install', npm, dir, false);
        return;
      }
      // npm, then the post-install step in the same container (e.g. Playwright's browser download).
      const script = `npm install -g --prefix "$TOOL_DIR" --no-audit --no-fund "$TOOL_PKG"\n${o.postInstall}`;
      await run('install', ['sh', '-euc', script], dir, false, { TOOL_DIR: dir, TOOL_PKG: `${pkg}@${version}` });
    },
    smoke(dir, bin) {
      return run('smoke', [join(dir, 'bin', bin), '--version'], dir, true);
    },
  };
}

/** One command of a {@link nativeToolInstaller}: exit code and the combined output. */
export type NativeExec = (
  argv: readonly string[],
  opts: { env: Record<string, string>; cwd: string; timeoutMs: number },
) => Promise<{ code: number | null; output: string }>;

/** Runs a command as a child process of the node (its own process group, killed as a whole on the timeout). */
export const nativeExec: NativeExec = (argv, opts) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const keep = (b: Buffer) => {
      chunks.push(b);
      size += b.length;
      while (size > 256 * 1024 && chunks.length > 1) size -= chunks.shift()!.length;
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, opts.timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8');
      resolvePromise({ code: code ?? (signal ? null : 0), output });
    });
  });

/** Errors of a call to a Docker daemon that is not there (no socket, nothing listens, not ours); a slow one is not. */
const DOCKER_ABSENT = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTFOUND']);

/** Whether `probe` (any call to the Docker daemon) fails because this machine has no reachable Docker (VM-2711). */
export async function dockerAbsent(probe: () => Promise<unknown>): Promise<boolean> {
  try {
    await probe();
    return false;
  } catch (err) {
    return DOCKER_ABSENT.has(String((err as NodeJS.ErrnoException | null)?.code));
  }
}

/**
 * The installer of a Linux node with the host runtime (task VM-2711): `container` where Docker is there, `native` on a
 * machine without it. Asked on every install, so Docker that comes or goes later is seen; both fill the same `tools/`
 * with Linux builds at the same session paths.
 */
export function dockerOrNativeInstaller(opts: {
  absent: () => Promise<boolean>;
  container: ToolInstaller;
  native: ToolInstaller;
}): ToolInstaller {
  const pick = async () => ((await opts.absent()) ? opts.native : opts.container);
  return {
    install: async (...args) => (await pick()).install(...args),
    smoke: async (...args) => (await pick()).smoke(...args),
  };
}

/** System paths of a native install's commands (Homebrew's for `uv` on macOS). */
const NATIVE_SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

/**
 * Installs tools natively on the node's own OS (task VM-2169: darwin builds for macOS host runs, where a Mac may have
 * no Docker and the run image's Linux builds would not run; task VM-2711: Linux machines without Docker): npm of the
 * node's Node.js (the native bundles carry it next to `node/bin/node`, as the official Node.js archives do), `uv` from the node's PATH for PyPI tools,
 * and release binaries downloaded and verified in-process. Post-install steps (Playwright's browser download) run in
 * `sh` with `$TOOL_DIR` = the version dir. The version dir is the real path sessions see: the macOS host runtime maps
 * `/vibem/tools` to it, so absolute paths uv writes stay valid. A Linux host run sees the dir only at its session path
 * (a bind mount; the data dir itself is closed to the run user): `sessionPaths` rewrites them.
 */
export function nativeToolInstaller(
  opts: {
    /** The node's Node.js (default `process.execPath`). */
    node?: string;
    /** npm's CLI script (default `<node dir>/../lib/node_modules/npm/bin/npm-cli.js`). */
    npmCli?: string;
    /** `uv` (default: found on the system PATH). */
    uv?: string;
    /** A per-install temporary HOME is made under it (default the OS temp dir). */
    tmpDir?: string;
    exec?: NativeExec;
    fetch?: typeof fetch;
    timeoutMs?: number;
    /** Make uv installs work at their session path instead of the real one (Linux, VM-2711). */
    sessionPaths?: boolean;
    /** The OS whose advice errors give (default this one). */
    platform?: NodeJS.Platform;
  } = {},
): ToolInstaller {
  const node = opts.node ?? process.execPath;
  const nodeBin = dirname(node);
  const npmCli = opts.npmCli ?? join(nodeBin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const exec = opts.exec ?? nativeExec;
  const f = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const uvAdvice =
    (opts.platform ?? process.platform) === 'darwin' ? 'brew install uv' : 'put the uv binary into /usr/local/bin';
  const baseEnv = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${nodeBin}:${NATIVE_SYSTEM_PATH}`,
    HOME: home,
    TMPDIR: home,
    LANG: 'C.UTF-8',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    npm_config_cache: join(home, '.npm'),
    ...extra,
  });
  const run = async (argv: readonly string[], env: Record<string, string>, cwd: string, ms = timeoutMs) => {
    const { code, output } = await exec(argv, { env, cwd, timeoutMs: ms });
    if (code !== 0) {
      // The end: the reason comes after the progress bars of a download, which can be longer than all of it.
      const tail = output.trim().split('\n').slice(-5).join(' | ').slice(-500);
      throw new Error(`exit ${code ?? 'killed'}: ${tail}`);
    }
    return output;
  };
  const withHome = async <T>(fn: (home: string) => Promise<T>): Promise<T> => {
    const home = await mkdtemp(join(opts.tmpDir ?? tmpdir(), 'vibem-tool-'));
    try {
      return await fn(home);
    } finally {
      await removeTree(home);
    }
  };
  const download = async (url: string, to: string) => {
    const res = await f(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const body = Buffer.from(await res.arrayBuffer());
    await writeFile(to, body);
    return createHash('sha256').update(body).digest('hex');
  };
  return {
    async install(pkg, version, dir, o = {}) {
      await withHome(async (home) => {
        if (o.kind === 'binary') {
          if (!o.binary || !o.bin) throw new Error('binary install without an asset');
          await installBinary(o.binary, o.bin, dir, home, download, (argv) => run(argv, baseEnv(home), home));
          return;
        }
        if (o.kind === 'uv') {
          const uv = opts.uv ?? 'uv';
          const script =
            'export UV_TOOL_DIR="$TOOL_DIR/uv" UV_TOOL_BIN_DIR="$TOOL_DIR/bin" UV_PYTHON_INSTALL_DIR="$TOOL_DIR/python" ' +
            'UV_CACHE_DIR="$HOME/uv-cache" UV_LINK_MODE=copy UV_PYTHON_PREFERENCE=only-managed\n' +
            `command -v "$UV" >/dev/null || { echo "uv is not installed on this node (${uvAdvice})" >&2; exit 127; }\n` +
            `"$UV" tool install --python ${UV_TOOL_PYTHON} "$TOOL_PKG"\n` +
            'chmod -R a+rX "$TOOL_DIR"' +
            (o.postInstall ? `\n${o.postInstall}` : '');
          await run(
            ['/bin/sh', '-euc', script],
            baseEnv(home, { TOOL_DIR: dir, TOOL_PKG: `${pkg}==${version}`, UV: uv }),
            home,
          );
          if (opts.sessionPaths && o.sessionDir) await relocate(dir, o.sessionDir);
          return;
        }
        if (!existsSync(npmCli)) {
          throw new Error(`no npm next to this node's Node.js (${npmCli}); a native bundle carries it`);
        }
        const script =
          '"$NODE" "$NPM_CLI" install -g --prefix "$TOOL_DIR" --no-audit --no-fund "$TOOL_PKG"\n' +
          'chmod -R a+rX "$TOOL_DIR"' +
          (o.postInstall ? `\n${o.postInstall}` : '');
        await run(
          ['/bin/sh', '-euc', script],
          baseEnv(home, { TOOL_DIR: dir, TOOL_PKG: `${pkg}@${version}`, NODE: node, NPM_CLI: npmCli }),
          home,
        ).catch((err: unknown) => {
          // A Playwright browser on a machine without its system libraries (the run image has them, a server does not).
          const lib = /error while loading shared libraries: ([^\s:]+)/.exec(message(err))?.[1];
          if (!lib || pkg !== 'playwright') throw err;
          throw new Error(
            `the browser needs system libraries this machine does not have (${lib}); install them as root with: ` +
              `env PATH="${nodeBin}:$PATH" npm exec --yes -- playwright@${version} install-deps`,
          );
        });
      });
    },
    smoke(dir, bin) {
      return withHome((home) => run([join(dir, 'bin', bin), '--version'], baseEnv(home), home, 60_000));
    },
  };
}

/**
 * Rewrites the absolute paths under `from` that an install wrote into its own files (script interpreters, pyvenv.cfg,
 * links) to `to`, where sessions see the directory (VM-2711). Binary files are left alone.
 */
export async function relocate(from: string, to: string): Promise<void> {
  const inside = (p: string) => p === from || p.startsWith(`${from}/`);
  for (const e of await readdir(from, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    if (e.isSymbolicLink()) {
      const target = await readlink(path);
      if (!inside(target)) continue;
      await rm(path);
      await symlink(to + target.slice(from.length), path);
    } else if (e.isFile()) {
      const body = await readFile(path);
      if (!body.includes(from) || body.includes(0)) continue;
      await writeFile(
        path,
        body.toString('latin1').replaceAll(Buffer.from(from).toString('latin1'), () => to),
        'latin1',
      );
    }
  }
}

/** A release binary on the node itself: download, sha256 (pinned and/or the checksums file), extract, `bin/<bin>`. */
async function installBinary(
  asset: BinaryAsset,
  bin: string,
  dir: string,
  work: string,
  download: (url: string, to: string) => Promise<string>,
  run: (argv: readonly string[]) => Promise<string>,
): Promise<void> {
  const file = basename(asset.url.split('?')[0]!);
  const path = join(work, file);
  const actual = await download(asset.url, path);
  if (asset.sha256 && actual !== asset.sha256) {
    throw new Error(`checksum mismatch for ${file}: expected ${asset.sha256}, got ${actual}`);
  }
  if (asset.checksumsUrl) {
    const sums = join(work, 'sums');
    await download(asset.checksumsUrl, sums);
    const listed = (await readFile(sums, 'utf8'))
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .find(([, name]) => name === file || name === `*${file}`)?.[0];
    if (!listed) throw new Error(`${file} is not listed in ${asset.checksumsUrl}`);
    if (listed !== actual) throw new Error(`checksum mismatch for ${file}: listed ${listed}, got ${actual}`);
  }
  const x = join(work, 'x');
  await mkdir(x, { recursive: true });
  let member = asset.member;
  if (/\.(tar\.gz|tgz)$/.test(file)) await run(['tar', '-xzf', path, '-C', x, member]);
  else if (file.endsWith('.zip')) await run(['unzip', '-q', path, member, '-d', x]);
  else {
    await copyFile(path, join(x, 'bin.tmp'));
    member = 'bin.tmp';
  }
  const from = join(x, member);
  if (!(await stat(from).catch(() => null))?.isFile()) throw new Error(`${asset.member} not found in ${file}`);
  await mkdir(join(dir, 'bin'), { recursive: true });
  await copyFile(from, join(dir, 'bin', bin));
  await chmod(join(dir, 'bin', bin), 0o755);
}
