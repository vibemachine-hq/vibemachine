# VibeMachine — seed tool catalog

> **Implemented (task 296):** `packages/node/src/catalog.ts` (`GET /tools/catalog`, `vibem tool catalog`). Agent CLIs,
> Playwright browsers, lighthouse and axe install from npm into `tools/`; the CLI utilities, media tools and language
> toolchains come from **nixpkgs** (SPEC §17.32: pinned by the cluster revision, official cache with signatures —
> no per-tool installer, checksum list or arch map to maintain); MCP servers via the MCP catalog. Not seeded: the
> Android SDK (licence acceptance, 1–5 GB: per project Dockerfile) and deepwiki (remote, nothing to install). Each nix
> entry's install + smoke test on a node: `VIBEM_IT_NIX=1 pnpm vitest run packages/node/test/catalog.it.test.ts`
> (on arm64, 2026-11-26: all 30 nix entries install and pass, 5.7 GB, 205 s).

Owner request 2026-11-26 (decision 49): ship a curated catalog of useful tools with descriptions, selectable in the
master's preinstall list (`tools.preinstall`, task 266) and installable on demand (task 259). This file is the seed;
the implementation stores entries in the catalog (name, category, description, official source, install method,
pinned version + checksum, approx. size, licence, `recommended`, smoke test). Owners can add custom entries in the UI.

Rules for entries: official sources only (vendor installer, GitHub releases of the upstream project, npm/PyPI of the
upstream package); no root/apt at install time (static binaries or user-space installs into `tools/`); free to use
without accounts or keys (tools that need a login are marked); permissive or OSI licence noted. `★` = in the
`recommended` preset. Sizes are rough (arm64).

## Agents
| Tool | ★ | What it is / why agents need it | Source | Size |
|---|---|---|---|---|
| claude | ★ | Claude Code CLI — the Claude agent runtime | Anthropic official installer / npm `@anthropic-ai/claude-code` | ~370 MB |
| codex | ★ | OpenAI Codex CLI — the Codex agent runtime | npm `@openai/codex` / GitHub releases | ~430 MB |
| opencode |  | opencode CLI — the harness of the `gemini` and `openrouter` providers (VM-1154); installed on first use of such a run | npm `@opencode/cli` (the other platform packages of the arch pruned after install) | ~260 MB |

## Browser and UI testing
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| playwright + chromium | ★ | Real-browser checks, screenshots, e2e; also the Workbench browser | npm `playwright` + `playwright install chromium` (PLAYWRIGHT_BROWSERS_PATH in tools/) | ~730 MB |
| playwright-firefox / webkit | | Cross-browser runs when a project needs them | `playwright install firefox|webkit` | ~250 MB each |
| lighthouse | | Performance/SEO/a11y audits of web pages | npm `lighthouse` | ~60 MB |
| axe-core CLI | | Accessibility checks (WCAG) in tests | npm `@axe-core/cli` | ~20 MB |

## Code search and editing
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| ripgrep (`rg`) | ★ | Very fast code search — used by agents and by context providers (repo map, code search) | GitHub releases BurntSushi/ripgrep | ~6 MB |
| fd | ★ | Fast file finder, saner than `find` | GitHub releases sharkdp/fd | ~4 MB |
| ast-grep (`sg`) | ★ | Structural (AST) search and rewrite — safe large refactors with few tokens | GitHub releases ast-grep/ast-grep | ~30 MB |
| difftastic | | Syntax-aware diffs, easier review of agent changes | GitHub releases Wilfred/difftastic | ~30 MB |
| scc | | Code statistics (lines, languages, complexity) for planning | GitHub releases boyter/scc | ~6 MB |

## Data and text
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| jq | ★ | JSON processing in shell — API responses, configs, `vibem --json` | GitHub releases jqlang/jq | ~2 MB |
| yq | ★ | YAML/TOML/XML processing (compose files, CI configs) | GitHub releases mikefarah/yq | ~10 MB |
| sqlite3 CLI | ★ | Inspect SQLite databases (incl. VibeMachine's own in dev) | sqlite.org precompiled / build in user space | ~3 MB |
| pandoc | | Convert docs (Markdown ⇄ HTML/PDF/DOCX) | GitHub releases jgm/pandoc | ~150 MB |
| mermaid-cli | | Render Mermaid diagrams to SVG/PNG for docs | npm `@mermaid-js/mermaid-cli` (uses the installed Chromium) | ~40 MB |
| graphviz | | Render `dot` graphs (dependency graphs, architecture) | upstream static build / conda-forge style user install | ~20 MB |

## Quality and security
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| gitleaks | ★ | Scan commits for leaked secrets before push — matches CLAUDE.md "no secrets in git" | GitHub releases gitleaks/gitleaks | ~20 MB |
| shellcheck | ★ | Lint shell scripts agents write | GitHub releases koalaman/shellcheck | ~10 MB |
| hadolint | | Lint Dockerfiles (project run images) | GitHub releases hadolint/hadolint | ~10 MB |
| semgrep (OSS) | | Static analysis rules for many languages | PyPI `semgrep` (uv tool install) | ~150 MB |
| trivy | | Vulnerability scan of images, lockfiles, IaC | GitHub releases aquasecurity/trivy | ~100 MB |
| pre-commit | | Run a project's pre-commit hooks the same way as humans | PyPI `pre-commit` | ~20 MB |

## Performance and load
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| hyperfine | | Command benchmarks (perf budgets, CLI startup) | GitHub releases sharkdp/hyperfine | ~3 MB |
| k6 | | HTTP load tests for services (memory-capped, careful on the Pi) | GitHub releases grafana/k6 | ~60 MB |

## Git, CI and Docker
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| git-lfs | | Repos with large files | GitHub releases git-lfs/git-lfs | ~12 MB |
| tea | | Gitea CLI (issues, PRs) when the MCP is not enough | Gitea releases (gitea.com/gitea/tea) | ~25 MB |
| gh | | GitHub CLI — **needs a login**; only for projects that publish to GitHub (gated) | GitHub releases cli/cli | ~40 MB |
| act | | Run GitHub/Gitea Actions workflows locally (uses docker-in-run) | GitHub releases nektos/act | ~25 MB |

## Media
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| ffmpeg | | Audio/video processing and test fixtures (e.g. SyncMusic transcoding) | static builds (johnvansickle / BtbN, official links from ffmpeg.org) | ~80 MB |
| imagemagick | | Image conversion/compare (screenshot diffs, icons) | official AppImage/static build | ~40 MB |

## Language toolchains (on demand, large)
| Tool | ★ | What it is / why | Source | Size |
|---|---|---|---|---|
| go | | Go toolchain | go.dev official tarballs | ~250 MB |
| rust (rustup) | | Rust toolchain via rustup into tools/ | rustup.rs official installer | ~600 MB |
| java (Temurin JDK) | | JVM projects, Android builds | Adoptium official tarballs | ~200 MB |
| android sdk cmdline-tools | | Android builds/emulator (x86 nodes with KVM for the emulator) | developer.android.com official zips | 1–5 GB |
| bun | | Alternative JS runtime/bundler for projects that use it | GitHub releases oven-sh/bun | ~90 MB |
| deno | | Deno projects | GitHub releases denoland/deno | ~100 MB |

## Package managers and toolchains (on demand; task VM-90)
Each names the package caches it uses from the VM-89 table (`packages/node/src/package-caches.ts`): their env vars
point into the project's `/vibem/cache`, so downloads persist per project with no setup. Settings › Tools shows the
env vars per entry. Sizes are estimates until the arm64 catalog run (`VIBEM_IT_NIX=1 … catalog.it.test.ts`) measures them.

| Tool | What it is / why | nixpkgs | Cache env | Licence | Size |
|---|---|---|---|---|---|
| poetry | Python dependency management and packaging | `poetry` | `POETRY_CACHE_DIR`, `PIP_CACHE_DIR` | MIT | ~60 MB |
| pipx | Python CLI apps in isolated environments | `pipx` | `PIP_CACHE_DIR` | MIT | ~20 MB |
| gradle | Gradle build tool (JVM, Android; with java) | `gradle` | `GRADLE_USER_HOME` | Apache-2.0 | ~150 MB |
| maven | Apache Maven (JVM; with java) | `maven` | `MAVEN_OPTS` (`-Dmaven.repo.local`) | Apache-2.0 | ~15 MB |
| ruby | Ruby with gem and bundler | `ruby` | `GEM_SPEC_CACHE`, `BUNDLE_USER_CACHE` | Ruby/BSD-2-Clause | ~60 MB |
| php | PHP interpreter (CLI) | `php` | — | PHP-3.01 | ~80 MB |
| composer | PHP dependency manager (brings php) | `phpPackages.composer` | `COMPOSER_CACHE_DIR` | MIT | ~90 MB |
| dotnet | .NET SDK (C#, F#; NuGet) | `dotnet-sdk` | `NUGET_PACKAGES` | MIT | ~700 MB |
| dart | Dart SDK with pub | `dart` | `PUB_CACHE` | BSD-3-Clause | ~500 MB |
| elixir | Elixir with Erlang/OTP, mix and hex | `elixir` | `HEX_HOME`, `MIX_HOME` | Apache-2.0 | ~150 MB |

Flutter is not in the catalog: it is too large for the shared profile — use a per-project Dockerfile.

**In the run image** (nothing to install; listed as source `image`): **pnpm** and **yarn** via corepack (task VM-89),
caches `npm_config_store_dir` / `YARN_CACHE_FOLDER` and `COREPACK_HOME`. npm, node, python3, pip and uv are in the
image too.

## MCP servers (no keys needed)
| Server | ★ | What it is / why | Source |
|---|---|---|---|
| playwright MCP | ★ | Browser control for agents (attaches to the Workbench browser) | npm `@playwright/mcp` |
| chrome-devtools MCP | | Console, network, performance traces | npm `chrome-devtools-mcp` |
| context7 | ★ | Up-to-date library documentation | npm `@upstash/context7-mcp` |
| deepwiki | | Questions about public GitHub repos (remote) | remote HTTP endpoint |
| fetch | | Fetch web pages (Codex; Claude has it built in) | PyPI `mcp-server-fetch` |
| gitea MCP | ★ | Issues/PRs/CI in the project's Gitea (token auto-provisioned) | Gitea official `gitea-mcp` releases |

`recommended` preset = claude, codex, playwright + chromium, ripgrep, fd, ast-grep, jq, yq, sqlite3, gitleaks,
shellcheck, playwright MCP, context7, gitea MCP (≈ 1.3 GB per node, dominated by the agent CLIs and Chromium).
