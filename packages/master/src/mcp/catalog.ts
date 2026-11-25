/**
 * Built-in MCP catalog (SPEC §13, task 40): the servers preinstalled in `vibemachine-run` (no keys needed). Seeded on
 * master start when missing; an owner's edits of a seeded entry are kept. Env values reference run env vars
 * (`${VAR}`), never secrets: the gitea server gets the run's repo-scoped, read-only git token (`VIBEM_GIT_TOKEN`, task 238) and the git
 * provider URL (`VIBEM_GITEA_URL`) the node passes to the run (task 42) — a run without them skips the server.
 */
import type { McpServerInput } from '../db/repositories/schedules.js';
import type { Repositories } from '../db/index.js';

/** The run image's wrapper: execs the Chromium of the session's `playwright` node tool (task 288). */
const CHROMIUM = '/usr/local/bin/chromium';

export const BUILTIN_MCP: readonly McpServerInput[] = [
  {
    name: 'playwright',
    transport: 'stdio',
    command: 'playwright-mcp',
    args: ['--headless', '--isolated', '--executable-path', CHROMIUM],
    default_modes: ['test'],
    description: 'Browser automation with Playwright (Chromium, headless): UI checks, screenshots',
  },
  {
    name: 'chrome-devtools',
    transport: 'stdio',
    command: 'chrome-devtools-mcp',
    args: ['--headless', '--isolated', '--executablePath', CHROMIUM],
    default_modes: [],
    description: 'Chrome DevTools: console, network, performance traces of a page',
  },
  {
    name: 'context7',
    transport: 'stdio',
    command: 'context7-mcp',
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
    args: [],
    default_modes: [],
    providers: ['codex'],
    description: 'Fetch a URL as markdown (Codex only; Claude Code has WebFetch)',
  },
  {
    name: 'gitea',
    transport: 'stdio',
    command: 'gitea-mcp',
    args: ['-t', 'stdio'],
    env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
    default_modes: ['dev', 'test'],
    description: "Issues, pull requests and repos of the project's Gitea (repo-scoped token of the run)",
  },
].map((e) => ({ ...e, builtin: true }) as McpServerInput);

/** Inserts the built-in entries that are missing; returns their names. */
export function seedMcpCatalog(repos: Pick<Repositories, 'mcpCatalog'>): string[] {
  const added: string[] = [];
  for (const entry of BUILTIN_MCP) {
    if (repos.mcpCatalog.get(entry.name)) continue;
    repos.mcpCatalog.upsert(entry);
    added.push(entry.name);
  }
  return added;
}
