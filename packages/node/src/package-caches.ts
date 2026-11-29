/**
 * Package caches of a session (task VM-89, SPEC §6.1 step 4): one table, package manager → env var → directory under
 * the project's cache mount (`/vibem/cache`, persistent per project, never shared across projects). Every session
 * container with a project (run, controller, chat, workspace terminal) gets these env vars, and the node creates the
 * directories in `cache/<project id>/` before mounting it, so a second run installs from the cache instead of the
 * network. Only cache locations are set here, never credentials. Adding a manager is one line.
 *
 * Concurrency: runs of one project may share the cache at the same time. npm's cacache, the pnpm store, uv, pip,
 * cargo's registry, Go's module/build caches, Gradle and Yarn's caches are safe for concurrent use; Maven's local
 * repository and Bundler's cache can race on the same artifact (a failed download is retried by the next install).
 */

/** Where the project's cache is mounted in a session. */
export const CACHE_MOUNT = '/vibem/cache';

export interface PackageCache {
  /** Package manager (documentation and tests). */
  manager: string;
  /** Env var → directory under {@link CACHE_MOUNT}, or `{ dir, value }` when the variable is not the bare path. */
  env: Record<string, string | { dir: string; value: (path: string) => string }>;
}

export const PACKAGE_CACHES: readonly PackageCache[] = [
  // JavaScript
  { manager: 'npm', env: { npm_config_cache: 'npm' } },
  { manager: 'pnpm', env: { npm_config_store_dir: 'pnpm-store' } },
  { manager: 'yarn', env: { YARN_CACHE_FOLDER: 'yarn', YARN_GLOBAL_FOLDER: 'yarn-berry' } },
  { manager: 'bun', env: { BUN_INSTALL_CACHE_DIR: 'bun' } },
  { manager: 'deno', env: { DENO_DIR: 'deno' } },
  { manager: 'corepack', env: { COREPACK_HOME: 'corepack' } },
  // Python
  { manager: 'pip', env: { PIP_CACHE_DIR: 'pip' } },
  { manager: 'uv', env: { UV_CACHE_DIR: 'uv' } },
  { manager: 'poetry', env: { POETRY_CACHE_DIR: 'poetry' } },
  // Rust: registry, git checkouts and `cargo install` binaries; rustup's toolchains stay in RUSTUP_HOME.
  { manager: 'cargo', env: { CARGO_HOME: 'cargo' } },
  // Go
  { manager: 'go', env: { GOMODCACHE: 'go/mod', GOCACHE: 'go/build' } },
  // JVM
  { manager: 'gradle', env: { GRADLE_USER_HOME: 'gradle' } },
  { manager: 'maven', env: { MAVEN_OPTS: { dir: 'maven', value: (p) => `-Dmaven.repo.local=${p}` } } },
  // Ruby
  { manager: 'bundler', env: { BUNDLE_USER_CACHE: 'bundler' } },
  { manager: 'gem', env: { GEM_SPEC_CACHE: 'gem/specs' } },
  // PHP, Dart/Flutter, .NET, Elixir
  { manager: 'composer', env: { COMPOSER_CACHE_DIR: 'composer' } },
  { manager: 'pub', env: { PUB_CACHE: 'pub' } },
  { manager: 'nuget', env: { NUGET_PACKAGES: 'nuget' } },
  { manager: 'hex', env: { HEX_HOME: 'hex' } },
  { manager: 'mix', env: { MIX_HOME: 'mix' } },
  // Everything else that follows the XDG base directories (Swift, pre-commit, …).
  { manager: 'xdg', env: { XDG_CACHE_HOME: 'xdg' } },
];

/** The env vars of every cache and the directories (relative to the cache root) they need. */
export function packageCacheEnv(mount = CACHE_MOUNT): { env: Record<string, string>; dirs: string[] } {
  const env: Record<string, string> = {};
  const dirs: string[] = [];
  for (const cache of PACKAGE_CACHES) {
    for (const [name, spec] of Object.entries(cache.env)) {
      const dir = typeof spec === 'string' ? spec : spec.dir;
      const path = `${mount}/${dir}`;
      env[name] = typeof spec === 'string' ? path : spec.value(path);
      dirs.push(dir);
    }
  }
  return { env, dirs };
}
