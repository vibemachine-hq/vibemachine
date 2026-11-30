/**
 * Seed tool catalog (decision 49, task 296; docs/TOOLS-CATALOG.md): every tool an owner can pick for the master's
 * preinstall list (`tools.preinstall`) or install on demand, with a description, category, source, rough size,
 * licence and a smoke test. Three sources:
 *
 * - `tool`: a node tool installed by the ToolManager into `tools/<name>/<version>/` from its official npm package
 *   ({@link TOOL_CATALOG}: agent CLIs, Playwright and its browsers, npm CLIs) — updated autonomously (§17.30);
 * - `nix`: a nixpkgs attribute installed into the nodes' shared Nix profile (SPEC §17.32) — pinned by the cluster's
 *   nixpkgs revision, binaries from the official cache with signatures checked, no per-tool installer code;
 * - `mcp`: a server of the MCP catalog, installed on the node like a run would on first use;
 * - `image`: already in the run image (pnpm/yarn via corepack, task VM-90) — listed so owners see them, never installed.
 *
 * Package managers name their caches (`caches`, task VM-90): managers of the VM-89 table ({@link PACKAGE_CACHES}), so
 * whatever a tool downloads lands in the project's `/vibem/cache/<dir>` without per-project setup.
 *
 * Owners add custom `nix` entries in config (`tools.custom`).
 */
import { PACKAGE_CACHES } from './package-caches.js';
import { TOOL_CATALOG } from './tools.js';

export const CATALOG_CATEGORIES = [
  'agent',
  'browser',
  'search',
  'data',
  'quality',
  'performance',
  'git',
  'media',
  'toolchain',
  'mcp',
] as const;
export type CatalogCategory = (typeof CATALOG_CATEGORIES)[number];

export interface CatalogEntry {
  name: string;
  category: CatalogCategory;
  description: string;
  source: 'tool' | 'nix' | 'mcp' | 'image';
  /** `nix`: the nixpkgs attribute. */
  attr?: string;
  /** `tool`: the npm package (from TOOL_CATALOG); `mcp`: the MCP catalog name. */
  package?: string;
  /** Rough size on arm64, MB. */
  size_mb: number;
  licence: string;
  recommended: boolean;
  /** Shell command that must exit 0 in a session with the tool installed. */
  smoke?: string;
  /** Needs an account/login to be useful. */
  login?: boolean;
  /** Architectures without a build (marked per arch; the preinstall skips them there). */
  unavailable?: readonly ('aarch64' | 'x86_64')[];
  custom?: boolean;
  /** Package managers (VM-89 cache table) whose cache env the tool uses: its downloads persist per project. */
  caches?: readonly string[];
}

/** The cache env vars of an entry, from the VM-89 table (unknown managers throw: the table is the single source). */
export function cacheEnvOf(entry: Pick<CatalogEntry, 'name' | 'caches'>): string[] {
  return (entry.caches ?? []).flatMap((manager) => {
    const cache = PACKAGE_CACHES.find((c) => c.manager === manager);
    if (!cache) throw new Error(`catalog entry ${entry.name}: no package cache for ${manager} (package-caches.ts)`);
    return Object.keys(cache.env);
  });
}

/** An entry that is part of the run image (task VM-90). */
const image = (
  name: string,
  description: string,
  licence: string,
  smoke: string,
  caches: readonly string[],
): CatalogEntry => ({
  name,
  category: 'toolchain',
  description,
  source: 'image',
  size_mb: 0,
  licence,
  recommended: false,
  smoke,
  caches,
});

const nix = (
  name: string,
  attr: string,
  category: CatalogCategory,
  description: string,
  size_mb: number,
  licence: string,
  smoke: string,
  extra: Partial<CatalogEntry> = {},
): CatalogEntry => ({
  name,
  attr,
  category,
  description,
  source: 'nix',
  size_mb,
  licence,
  recommended: false,
  smoke,
  ...extra,
});

const tool = (
  name: keyof typeof TOOL_CATALOG,
  category: CatalogCategory,
  size_mb: number,
  licence: string,
  smoke: string,
  extra: Partial<CatalogEntry> = {},
): CatalogEntry => ({
  name,
  category,
  description: TOOL_CATALOG[name].description,
  source: 'tool',
  package: TOOL_CATALOG[name].package,
  size_mb,
  licence,
  recommended: TOOL_CATALOG[name].recommended,
  smoke,
  ...extra,
});

const mcp = (name: string, description: string, recommended: boolean): CatalogEntry => ({
  name: `mcp-${name}`,
  category: 'mcp',
  description,
  source: 'mcp',
  package: name,
  size_mb: 0,
  licence: 'see the MCP catalog entry',
  recommended,
});

export const CATALOG_SEED: readonly CatalogEntry[] = [
  // Agents
  tool('claude', 'agent', 370, 'proprietary (Anthropic terms)', 'claude --version', { login: true }),
  tool('codex', 'agent', 430, 'Apache-2.0', 'codex --version', { login: true }),
  // Browser and UI testing
  tool('playwright', 'browser', 730, 'Apache-2.0', 'playwright --version'),
  tool('playwright-firefox', 'browser', 250, 'Apache-2.0 (Firefox: MPL-2.0)', 'playwright --version'),
  tool('playwright-webkit', 'browser', 250, 'Apache-2.0 (WebKit: LGPL/BSD)', 'playwright --version'),
  tool('lighthouse', 'browser', 60, 'Apache-2.0', 'lighthouse --version'),
  tool('axe', 'browser', 20, 'MPL-2.0', 'axe --version'),
  // Code search and editing
  nix(
    'ripgrep',
    'ripgrep',
    'search',
    'Very fast code search (rg); used by agents and context providers',
    6,
    'MIT/Unlicense',
    'rg --version',
    { recommended: true },
  ),
  nix('fd', 'fd', 'search', 'Fast file finder, saner than find', 4, 'MIT/Apache-2.0', 'fd --version', {
    recommended: true,
  }),
  nix(
    'ast-grep',
    'ast-grep',
    'search',
    'Structural (AST) search and rewrite (sg): safe large refactors with few tokens',
    30,
    'MIT',
    'ast-grep --version',
    { recommended: true },
  ),
  nix(
    'difftastic',
    'difftastic',
    'search',
    'Syntax-aware diffs, easier review of agent changes',
    30,
    'MIT',
    'difft --version',
  ),
  nix(
    'scc',
    'scc',
    'search',
    'Code statistics (lines, languages, complexity) for planning',
    6,
    'MIT/Unlicense',
    'scc --version',
  ),
  // Data and text
  nix('jq', 'jq', 'data', 'JSON processing in shell: API responses, configs, vibem --json', 2, 'MIT', 'jq --version', {
    recommended: true,
  }),
  nix('yq', 'yq-go', 'data', 'YAML/TOML/XML processing (compose files, CI configs)', 10, 'MIT', 'yq --version', {
    recommended: true,
  }),
  nix(
    'sqlite3',
    'sqlite',
    'data',
    "Inspect SQLite databases (incl. VibeMachine's own in dev)",
    3,
    'blessing (public domain)',
    'sqlite3 --version',
    { recommended: true },
  ),
  nix(
    'pandoc',
    'pandoc',
    'data',
    'Convert documents (Markdown, HTML, PDF, DOCX)',
    150,
    'GPL-2.0-or-later',
    'pandoc --version',
  ),
  nix(
    'mermaid-cli',
    'mermaid-cli',
    'data',
    'Render Mermaid diagrams to SVG/PNG for docs (mmdc)',
    40,
    'MIT',
    'mmdc --version',
  ),
  nix('graphviz', 'graphviz', 'data', 'Render dot graphs (dependency graphs, architecture)', 20, 'EPL-1.0', 'dot -V'),
  // Quality and security
  nix('gitleaks', 'gitleaks', 'quality', 'Scan commits for leaked secrets before push', 20, 'MIT', 'gitleaks version', {
    recommended: true,
  }),
  nix('shellcheck', 'shellcheck', 'quality', 'Lint shell scripts agents write', 10, 'GPL-3.0', 'shellcheck --version', {
    recommended: true,
  }),
  nix('hadolint', 'hadolint', 'quality', 'Lint Dockerfiles (project run images)', 10, 'GPL-3.0', 'hadolint --version'),
  nix(
    'semgrep',
    'semgrep',
    'quality',
    'Static analysis rules for many languages (OSS)',
    150,
    'LGPL-2.1',
    'semgrep --version',
  ),
  nix(
    'trivy',
    'trivy',
    'quality',
    'Vulnerability scan of images, lockfiles, IaC',
    100,
    'Apache-2.0',
    'trivy --version',
  ),
  nix(
    'pre-commit',
    'pre-commit',
    'quality',
    "Run a project's pre-commit hooks the same way as humans",
    20,
    'MIT',
    'pre-commit --version',
  ),
  // Performance and load
  nix(
    'hyperfine',
    'hyperfine',
    'performance',
    'Command benchmarks (perf budgets, CLI startup)',
    3,
    'MIT/Apache-2.0',
    'hyperfine --version',
  ),
  nix(
    'k6',
    'k6',
    'performance',
    'HTTP load tests for services (memory-capped, careful on the Pi)',
    60,
    'AGPL-3.0 (tool only)',
    'k6 version',
  ),
  // Git, CI and Docker
  nix('git-lfs', 'git-lfs', 'git', 'Repositories with large files', 12, 'MIT', 'git-lfs --version'),
  nix('tea', 'tea', 'git', 'Gitea CLI (issues, PRs) when the MCP server is not enough', 25, 'MIT', 'tea --version'),
  nix('gh', 'gh', 'git', 'GitHub CLI; only for projects that publish to GitHub (gated)', 40, 'MIT', 'gh --version', {
    login: true,
  }),
  nix('act', 'act', 'git', 'Run GitHub/Gitea Actions workflows locally', 25, 'MIT', 'act --version'),
  // Media
  nix(
    'ffmpeg',
    'ffmpeg',
    'media',
    'Audio/video processing and test fixtures',
    80,
    'LGPL-2.1/GPL',
    'ffmpeg -hide_banner -version',
  ),
  nix(
    'imagemagick',
    'imagemagick',
    'media',
    'Image conversion/compare (screenshot diffs, icons)',
    40,
    'ImageMagick',
    'magick -version',
  ),
  // Language toolchains (on demand, large)
  nix('go', 'go', 'toolchain', 'Go toolchain', 250, 'BSD-3-Clause', 'go version', { caches: ['go'] }),
  nix(
    'rustup',
    'rustup',
    'toolchain',
    'Rust toolchain installer (toolchains into the project cache)',
    600,
    'MIT/Apache-2.0',
    'rustup --version',
    { caches: ['cargo'] },
  ),
  nix(
    'java',
    'temurin-bin',
    'toolchain',
    'Eclipse Temurin JDK (JVM projects, Android builds)',
    200,
    'GPL-2.0 with Classpath exception',
    'java -version',
  ),
  nix(
    'bun',
    'bun',
    'toolchain',
    'Alternative JS runtime/bundler for projects that use it',
    90,
    'MIT',
    'bun --version',
    {
      caches: ['bun'],
    },
  ),
  nix('deno', 'deno', 'toolchain', 'Deno projects', 100, 'MIT', 'deno --version', { caches: ['deno'] }),
  // Package managers and toolchains (task VM-90): each names its cache from the VM-89 table.
  nix('poetry', 'poetry', 'toolchain', 'Python dependency management and packaging', 60, 'MIT', 'poetry --version', {
    caches: ['poetry', 'pip'],
  }),
  nix(
    'pipx',
    'pipx',
    'toolchain',
    'Install and run Python CLI apps in isolated environments',
    20,
    'MIT',
    'pipx --version',
    {
      caches: ['pip'],
    },
  ),
  nix(
    'gradle',
    'gradle',
    'toolchain',
    'Gradle build tool (JVM, Android; needs java)',
    150,
    'Apache-2.0',
    'gradle --version',
    {
      caches: ['gradle'],
    },
  ),
  nix('maven', 'maven', 'toolchain', 'Apache Maven build tool (JVM; needs java)', 15, 'Apache-2.0', 'mvn --version', {
    caches: ['maven'],
  }),
  nix(
    'ruby',
    'ruby',
    'toolchain',
    'Ruby with gem and bundler',
    60,
    'Ruby/BSD-2-Clause',
    'ruby --version && gem --version && bundle --version',
    { caches: ['gem', 'bundler'] },
  ),
  nix('php', 'php', 'toolchain', 'PHP interpreter (CLI)', 80, 'PHP-3.01', 'php --version'),
  nix(
    'composer',
    'phpPackages.composer',
    'toolchain',
    'Composer, the PHP dependency manager (brings php)',
    90,
    'MIT',
    'composer --version',
    { caches: ['composer'] },
  ),
  nix('dotnet', 'dotnet-sdk', 'toolchain', '.NET SDK (C#, F#; dotnet CLI and NuGet)', 700, 'MIT', 'dotnet --version', {
    caches: ['nuget'],
  }),
  nix(
    'dart',
    'dart',
    'toolchain',
    'Dart SDK with pub (Flutter is too large for the shared profile: give the project its own run image)',
    500,
    'BSD-3-Clause',
    'dart --version',
    { caches: ['pub'] },
  ),
  nix(
    'elixir',
    'elixir',
    'toolchain',
    'Elixir with Erlang/OTP, mix and hex',
    150,
    'Apache-2.0',
    'elixir --version && mix --version',
    { caches: ['hex', 'mix'] },
  ),
  // In the run image (task VM-89): listed so owners see them; nothing to install.
  image('pnpm', 'pnpm via corepack — in the run image', 'MIT', 'pnpm --version', ['pnpm', 'corepack']),
  image('yarn', 'Yarn via corepack — in the run image', 'BSD-2-Clause', 'yarn --version', ['yarn', 'corepack']),
  // MCP servers (no keys needed); installed per node like a run's first use
  mcp('playwright', 'Browser control for agents (Playwright MCP)', true),
  mcp('chrome-devtools', 'Console, network, performance traces (chrome-devtools MCP)', false),
  mcp('context7', 'Up-to-date library documentation (Context7)', true),
  mcp('fetch', 'Fetch web pages (Codex; Claude has it built in)', false),
  mcp('gitea', "Issues/PRs/CI in the project's Gitea (token auto-provisioned)", true),
];

/**
 * Not seeded: the Android SDK command-line tools (1–5 GB, licence acceptance needed) are installed per project from
 * developer.android.com in its `.vibemachine/Dockerfile`; deepwiki is a remote MCP server (nothing to install).
 */
export const CATALOG_NOT_SEEDED = ['android-sdk', 'mcp-deepwiki'] as const;

/** `recommended` preset (docs/TOOLS-CATALOG.md). */
export const RECOMMENDED_CATALOG = CATALOG_SEED.filter((e) => e.recommended).map((e) => e.name);
