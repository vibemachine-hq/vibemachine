/**
 * Tool updates on a node (SPEC §17.30, task 211): provider CLIs live in `<data>/tools/<name>/<version>/` (npm prefix
 * layout, `bin/<exe>`) with a `current` symlink. An update looks up the version (the registry's latest unless one is
 * given), installs it into its own directory (in a throwaway container of the run image — the in-process node of a
 * master container has no npm), smoke-tests it (`<exe> --version` must name the version), switches `current`
 * atomically and keeps the previous {@link KEEP_PREVIOUS} versions for rollback. A failed install or smoke test removes
 * the new directory and leaves `current` alone. Sessions run the version they started with: their PATH names the
 * version directory, not `current`, and versions in use are never removed.
 */
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';
import type { NodeDataDir } from './data-dir.js';
import type { ToolConformance } from './conformance.js';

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
  `chrome=$(find "$TOOL_DIR/browsers" -path '*chrome-linux*/chrome' -type f | head -n1)`,
  'test -x "$chrome" || { echo "no chrome executable under $TOOL_DIR/browsers" >&2; exit 1; }',
  'ln -sfn "../${chrome#"$TOOL_DIR"/}" "$TOOL_DIR/bin/chromium"',
  '"$TOOL_DIR/bin/chromium" --version',
].join('\n');

/**
 * opencode (task VM-1154, the harness of `gemini`/`openrouter`, VM-823): `@opencode/cli` is a launcher whose own
 * postinstall copies the binary of this machine's platform into its `bin/`. npm still fetches every optional platform
 * package of the node's architecture (glibc/musl, baseline: ~1.1 GB for linux-x64 with 2.4.5; `-g` ignores
 * `--omit=optional`), so they are removed once the launcher works: the version dir keeps ~260 MB.
 */
const OPENCODE_POST_INSTALL = [
  'set -eu',
  '"$TOOL_DIR/bin/opencode" --version >/dev/null',
  'rm -rf "$TOOL_DIR/lib/node_modules/@opencode/cli/node_modules/@opencode"',
  '"$TOOL_DIR/bin/opencode" --version',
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
  opencode: {
    package: '@opencode/cli',
    bin: 'opencode',
    description: 'opencode CLI (harness of the gemini and openrouter providers)',
    category: 'provider',
    recommended: false,
    postInstall: OPENCODE_POST_INSTALL,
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
  dataDir: Pick<NodeDataDir, 'tools' | 'currentTool' | 'toolVersionDir' | 'activateTool' | 'path'>;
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
  const binary = install.kind === 'binary' ? binaryAsset(server.name, server.command, install, arch) : undefined;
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

/** The release asset of a `binary` install for this node's architecture (task 291). */
export function binaryAsset(
  name: string,
  command: string,
  install: NonNullable<McpInstallSpec['install']>,
  archName?: string,
): BinaryAsset {
  const arch = nodeArch(archName);
  const archValue = install.arch?.[arch] ?? arch;
  const fill = (t: string) => t.replaceAll('{version}', install.version!).replaceAll('{arch}', archValue);
  const url = fill(install.package!);
  const checksumsUrl = install.checksums ? fill(install.checksums) : null;
  const sha256 = install.sha256?.[arch] ?? null;
  const https = /^https:\/\/[^\s'"`$\\]+$/;
  if (!https.test(url)) throw new ToolError(`MCP ${name}: the binary URL must be https (${url})`, 'bad_version');
  if (checksumsUrl && !https.test(checksumsUrl)) {
    throw new ToolError(`MCP ${name}: the checksums URL must be https (${checksumsUrl})`, 'bad_version');
  }
  if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ToolError(`MCP ${name}: sha256 for ${arch} is not a hex digest`, 'bad_version');
  }
  if (!sha256 && !checksumsUrl) {
    throw new ToolError(
      `MCP ${name}: no sha256 for ${arch} and no checksums URL — refusing an unverified binary`,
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

  /** Every catalog tool and every installed tool with its versions (oldest first) and `current`. */
  async list(): Promise<ToolState[]> {
    const installed = new Map((await this.opts.dataDir.tools()).map((t) => [t.name, t]));
    const names = [...new Set([...TOOL_NAMES, ...installed.keys()])].sort();
    return Promise.all(
      names.map(async (name) => {
        const t = installed.get(name);
        return {
          name,
          package: name in TOOL_CATALOG ? TOOL_CATALOG[name as ToolName].package : null,
          current: t?.version ?? (await this.opts.dataDir.currentTool(name)) ?? null,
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
      const previous = (await this.opts.dataDir.currentTool(name)) ?? null;
      if (previous === target)
        return { name, previous, current: target, action: 'unchanged', smoke: null, removed: [] };
      const { installed, smoke } = await this.installVersion(name, target, true);
      await this.opts.dataDir.activateTool(name, target);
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
    if (await this.opts.dataDir.currentTool(name)) return null;
    return this.exclusive(
      name,
      async () => {
        if (await this.opts.dataDir.currentTool(name)) return null; // installed while we waited
        const spec = catalog(name);
        const target = await this.opts.registry.latest(spec.package).catch((err: unknown) => {
          throw new ToolError(`looking up ${spec.package} failed: ${message(err)}`, 'install_failed');
        });
        await this.installVersion(name, target, false);
        await this.opts.dataDir.activateTool(name, target);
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
    const found = mcpToolSpec(server);
    if (!found) return null;
    const { tool, version, spec } = found;
    if (tool in TOOL_CATALOG) throw new ToolError(`MCP tool name ${tool} clashes with the catalog`, 'unknown_tool');
    this.dynamic.set(tool, spec);
    return this.exclusive(
      tool,
      async () => {
        const { installed } = await this.installVersion(tool, version, false);
        if ((await this.opts.dataDir.currentTool(tool)) !== version)
          await this.opts.dataDir.activateTool(tool, version);
        if (installed) {
          this.opts.log?.(`tool ${tool}: installed ${version}`);
          await this.prune(tool, version, []);
        }
        return { tool, version, installed };
      },
      true,
    );
  }

  /** Installs `target` unless present; smoke-tests it when installed now or when `smokeExisting`. */
  private async installVersion(
    name: string,
    target: string,
    smokeExisting: boolean,
  ): Promise<{ installed: boolean; smoke: string | null }> {
    const spec = catalogSpec(name, this.dynamic);
    if (!SEMVER.test(target)) throw new ToolError(`invalid version ${target} for ${name}`, 'bad_version');
    const present = (await this.versions(name)).includes(target);
    if (present && !smokeExisting) return { installed: false, smoke: null };
    const dir = await this.opts.dataDir.toolVersionDir(name, target);
    if (!present) {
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
        await rm(dir, { recursive: true, force: true });
        throw new ToolError(`installing ${spec.package}@${target} failed: ${message(err)}`, 'install_failed');
      }
    }
    try {
      if (spec.smoke === 'exists') {
        // uv links point at the session path, so only the link itself is checked here (the MCP check runs it).
        if (!(await lstat(join(dir, 'bin', spec.bin)).catch(() => null))) throw new Error(`no bin/${spec.bin}`);
        return { installed: !present, smoke: null };
      }
      const output = (await this.opts.installer.smoke(dir, spec.bin)).trim();
      if (!output.includes(target)) throw new Error(`\`${spec.bin} --version\` printed "${output.slice(0, 200)}"`);
      // The version line, not warnings the CLI prints around it (codex: "WARNING: could not create PATH aliases", 275).
      const smoke = output
        .split('\n')
        .find((l) => l.includes(target))!
        .trim();
      return { installed: !present, smoke };
    } catch (err) {
      if (!present) await rm(dir, { recursive: true, force: true });
      throw new ToolError(`smoke test of ${name} ${target} failed: ${message(err)}`, 'smoke_failed');
    }
  }

  /** Makes `version` (default: the newest installed version older than `current`) current again. */
  rollback(name: string, version?: string): Promise<ToolChange> {
    return this.exclusive(name, async () => {
      const previous = (await this.opts.dataDir.currentTool(name)) ?? null;
      const versions = await this.versions(name);
      const target =
        version ?? [...versions].reverse().find((v) => previous !== null && compareVersions(v, previous) < 0);
      if (!target || !versions.includes(target)) {
        throw new ToolError(
          version ? `${name} ${version} is not installed` : `${name} has no older version to roll back to`,
          'not_installed',
        );
      }
      if (target !== previous) await this.opts.dataDir.activateTool(name, target);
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
   * current before this change — the rollback target).
   */
  private async prune(name: string, current: string, keepVersions: readonly string[]): Promise<string[]> {
    const keep = this.opts.keepPrevious ?? KEEP_PREVIOUS;
    const inUse = new Set([...(this.opts.inUse?.()[name] ?? []), ...keepVersions]);
    const older = (await this.versions(name)).filter(
      (v) => v !== current && SEMVER.test(v) && SEMVER.test(current) && compareVersions(v, current) < 0,
    );
    const kept = new Set(keep > 0 ? older.slice(-keep) : []);
    const removed: string[] = [];
    for (const v of older) {
      if (kept.has(v) || inUse.has(v)) continue;
      await rm(join(this.opts.dataDir.path('tools'), name, v), { recursive: true, force: true });
      removed.push(v);
    }
    return removed;
  }

  private async versions(name: string): Promise<string[]> {
    return sortVersions((await this.opts.dataDir.tools()).find((t) => t.name === name)?.versions ?? []);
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
