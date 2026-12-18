/**
 * Built-in MCP catalog (SPEC §13, task 40): servers that need no keys. Since task 257 they are installed per node into
 * `tools/mcp-<name>/<version>/` (pinned npx/uvx packages; gitea-mcp as a checksummed release binary, task 291) instead
 * of the run image. Seeded on
 * master start when missing; an owner's edits of a seeded entry are kept. Env values reference run env vars
 * (`${VAR}`), never secrets: the gitea server gets the run's repo-scoped, read-only git token (`VIBEM_GIT_TOKEN`, task 238) and the git
 * provider URL (`VIBEM_GITEA_URL`, in the session env with a gitea provider, task 292) — a run without them skips the server; the dispatcher already leaves it out of such runs (Gitea regular mode, VM-238).
 */
import type { McpServerInput } from '../db/repositories/schedules.js';
import { configModeOf, type Config, type McpServer, type RunMode } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

/** Catalog name of the built-in vibem-mcp server (task 350). */
export const VIBEM_MCP = 'vibem';

/** The run image's wrapper: execs the Chromium of the session's `playwright` node tool (task 288). */
const CHROMIUM = '/usr/local/bin/chromium';
/** gitea-mcp's release asset per OS and arch (`Linux`/`Darwin`, `arm64`/`x86_64`). */
const GITEA_MCP_URL = 'https://gitea.com/gitea/gitea-mcp/releases/download/v{version}/gitea-mcp_{os}_{arch}.tar.gz';

export const BUILTIN_MCP: readonly McpServerInput[] = [
  {
    name: 'playwright',
    transport: 'stdio',
    command: 'playwright-mcp',
    install: { kind: 'npx', package: '@playwright/mcp', version: '0.0.86' },
    // Run containers have no user namespaces for Chromium's sandbox ("No usable sandbox", task VM-92); the container is
    // the sandbox.
    args: ['--headless', '--isolated', '--no-sandbox', '--executable-path', CHROMIUM],
    default_modes: ['test'],
    description: 'Browser automation with Playwright (Chromium, headless): UI checks, screenshots',
  },
  {
    name: 'chrome-devtools',
    transport: 'stdio',
    command: 'chrome-devtools-mcp',
    install: { kind: 'npx', package: 'chrome-devtools-mcp', version: '1.14.0' },
    args: ['--headless', '--isolated', '--chromeArg=--no-sandbox', '--executablePath', CHROMIUM],
    default_modes: [],
    description: 'Chrome DevTools: console, network, performance traces of a page',
  },
  {
    name: 'context7',
    transport: 'stdio',
    command: 'context7-mcp',
    install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' },
    args: [],
    default_modes: ['dev'],
    description: 'Up-to-date library documentation and code examples',
  },
  {
    name: 'deepwiki',
    transport: 'http',
    url: 'https://mcp.deepwiki.com/mcp',
    default_modes: [],
    description: 'Questions about public GitHub repositories (remote, no install)',
  },
  {
    name: 'fetch',
    transport: 'stdio',
    command: 'mcp-server-fetch',
    install: { kind: 'uvx', package: 'mcp-server-fetch', version: '2026.11.18' },
    args: [],
    default_modes: [],
    providers: ['codex'],
    description: 'Fetch a URL as markdown (Codex only; Claude Code has WebFetch)',
  },
  {
    name: 'gitea',
    transport: 'stdio',
    command: 'gitea-mcp',
    // A release binary installed on nodes (task 291), checked against the pinned release checksums; the darwin asset
    // for macOS host runs (VM-2172; gitea-mcp_1.13.0_checksums.txt of the release).
    install: {
      kind: 'binary',
      package: GITEA_MCP_URL,
      version: '1.13.0',
      os: { linux: 'Linux', darwin: 'Darwin' },
      arch: { arm64: 'arm64', amd64: 'x86_64' },
      sha256: {
        arm64: 'b12335dbf1590e3f306a376789de192d37e9ae7729c28272081764d0dca87b07',
        amd64: '23383ad6adbb7a8a6a848ac736c07de19417d26311c3581160b356db01b3366d',
        'darwin-arm64': 'fda31129ccae6c057ea29ffb14c51fe7d76ac965b25296949d02a74b08b8eaec',
        'darwin-amd64': '501d4ca9719a089487a5dedffe3321522019b49397e3bdf46fc9b74b35fb7b0f',
      },
      member: 'gitea-mcp',
    },
    args: ['-t', 'stdio'],
    env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
    default_modes: ['dev', 'test'],
    description: "Issues, pull requests and repos of the project's Gitea (repo-scoped token of the run)",
  },
  {
    // VibeMachine's own server (SPEC §13.1, tasks 144, 350): the stdio bin of the session CLI bundle, calling the API
    // with the session's token. Enabled per mode by `mcp.<mode>` (default controller + chat); the dispatcher sets
    // VIBEM_MCP_TOOLS from `vibem_mcp.tools.<mode>`.
    name: VIBEM_MCP,
    transport: 'stdio',
    command: 'vibem-mcp',
    install: { kind: 'preinstalled' },
    args: [],
    env: { VIBEM_API: '${VIBEM_API}', VIBEM_TOKEN: '${VIBEM_TOKEN}', VIBEM_MCP_TOOLS: '' },
    default_modes: [],
    description:
      'VibeMachine itself: projects, tasks, inbox, memory, runs… with the session token (controllers, chats)',
  },
].map((e) => ({ ...e, builtin: true }) as McpServerInput);

/**
 * Inserts the built-in entries that are missing; returns their names. A built-in entry seeded before task 257 (no
 * install or `preinstalled`) gets the built-in node install — the servers left the run image; one still on the args
 * seeded before task VM-92 gets the current ones (`--no-sandbox`); other owner edits stay.
 */
/** Built-in args seeded before task VM-92 (no `--no-sandbox`): an entry still on them gets the current ones. */
const PREVIOUS_ARGS: Record<string, readonly string[]> = {
  playwright: ['--headless', '--isolated', '--executable-path', CHROMIUM],
  'chrome-devtools': ['--headless', '--isolated', '--executablePath', CHROMIUM],
};

/**
 * Built-in installs seeded before VM-2172 (Linux-only binary URLs): an entry still on one gets the current install
 * (same version, plus the darwin asset).
 */
const PREVIOUS_PACKAGES: Record<string, string> = {
  gitea: 'https://gitea.com/gitea/gitea-mcp/releases/download/v{version}/gitea-mcp_Linux_{arch}.tar.gz',
};

export function seedMcpCatalog(repos: Pick<Repositories, 'mcpCatalog'>): string[] {
  const added: string[] = [];
  for (const entry of BUILTIN_MCP) {
    const existing = repos.mcpCatalog.get(entry.name);
    if (!existing) {
      repos.mcpCatalog.upsert(entry);
      added.push(entry.name);
      continue;
    }
    const legacy = !existing.install || existing.install.kind === 'preinstalled';
    if (existing.builtin && legacy && entry.install && entry.install.kind !== 'preinstalled') {
      repos.mcpCatalog.update(entry.name, { install: entry.install });
    }
    const oldPackage = PREVIOUS_PACKAGES[entry.name];
    if (
      existing.builtin &&
      oldPackage &&
      entry.install &&
      existing.install?.package === oldPackage &&
      existing.install.version === entry.install.version
    ) {
      repos.mcpCatalog.update(entry.name, { install: entry.install });
    }
    const previous = PREVIOUS_ARGS[entry.name];
    if (existing.builtin && previous && entry.args && sameArgs(existing.args, previous)) {
      repos.mcpCatalog.update(entry.name, { args: entry.args });
    }
  }
  return added;
}

function sameArgs(a: readonly string[] | null | undefined, b: readonly string[]): boolean {
  return !!a && a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Env of a catalog entry for a session of `mode` (task 350): the built-in `vibem` server gets the mode's tool
 * allowlist (`vibem_mcp.tools.<mode>`) as VIBEM_MCP_TOOLS; other entries keep their env.
 */
export function sessionMcpEnv(
  entry: Pick<McpServer, 'name' | 'builtin' | 'env'>,
  config: Pick<Config, 'vibem_mcp'>,
  mode: RunMode,
  /** A global controller session gets `vibem_mcp.tools.global_controller` instead (decision 61, task 77). */
  opts: { global?: boolean } = {},
): Record<string, string> {
  if (entry.name !== VIBEM_MCP || !entry.builtin) return { ...entry.env };
  const tools =
    opts.global && mode === 'controller'
      ? config.vibem_mcp.tools.global_controller
      : config.vibem_mcp.tools[configModeOf(mode)];
  return { ...entry.env, VIBEM_MCP_TOOLS: tools.join(',') };
}
