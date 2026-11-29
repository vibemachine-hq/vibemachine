// Package caches (task VM-89): one manager → env → directory table under the project's /vibem/cache.
import { describe, expect, it } from 'vitest';
import { CACHE_MOUNT, PACKAGE_CACHES, packageCacheEnv } from './package-caches.js';

/** What each manager must get (the acceptance list of task VM-89). */
const EXPECTED: Record<string, Record<string, string>> = {
  npm: { npm_config_cache: '/vibem/cache/npm' },
  pnpm: { npm_config_store_dir: '/vibem/cache/pnpm-store' },
  yarn: { YARN_CACHE_FOLDER: '/vibem/cache/yarn', YARN_GLOBAL_FOLDER: '/vibem/cache/yarn-berry' },
  bun: { BUN_INSTALL_CACHE_DIR: '/vibem/cache/bun' },
  deno: { DENO_DIR: '/vibem/cache/deno' },
  corepack: { COREPACK_HOME: '/vibem/cache/corepack' },
  pip: { PIP_CACHE_DIR: '/vibem/cache/pip' },
  uv: { UV_CACHE_DIR: '/vibem/cache/uv' },
  poetry: { POETRY_CACHE_DIR: '/vibem/cache/poetry' },
  cargo: { CARGO_HOME: '/vibem/cache/cargo' },
  go: { GOMODCACHE: '/vibem/cache/go/mod', GOCACHE: '/vibem/cache/go/build' },
  gradle: { GRADLE_USER_HOME: '/vibem/cache/gradle' },
  maven: { MAVEN_OPTS: '-Dmaven.repo.local=/vibem/cache/maven' },
  bundler: { BUNDLE_USER_CACHE: '/vibem/cache/bundler' },
  gem: { GEM_SPEC_CACHE: '/vibem/cache/gem/specs' },
  composer: { COMPOSER_CACHE_DIR: '/vibem/cache/composer' },
  pub: { PUB_CACHE: '/vibem/cache/pub' },
  nuget: { NUGET_PACKAGES: '/vibem/cache/nuget' },
  hex: { HEX_HOME: '/vibem/cache/hex' },
  mix: { MIX_HOME: '/vibem/cache/mix' },
  xdg: { XDG_CACHE_HOME: '/vibem/cache/xdg' },
};

describe('package caches (task VM-89)', () => {
  const { env, dirs } = packageCacheEnv();

  it.each(Object.entries(EXPECTED))('%s gets its cache env under /vibem/cache and a directory', (manager, vars) => {
    expect(PACKAGE_CACHES.some((c) => c.manager === manager)).toBe(true);
    for (const [name, value] of Object.entries(vars)) {
      expect(env[name]).toBe(value);
      const dir = value.slice(value.indexOf(CACHE_MOUNT) + CACHE_MOUNT.length + 1);
      expect(dirs).toContain(dir);
    }
  });

  it('covers exactly the listed managers, with distinct directories and no credentials', () => {
    expect(PACKAGE_CACHES.map((c) => c.manager).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(new Set(dirs).size).toBe(dirs.length);
    for (const name of Object.keys(env)) expect(name).not.toMatch(/TOKEN|PASSWORD|SECRET|AUTH/i);
    expect(packageCacheEnv('/elsewhere').env.UV_CACHE_DIR).toBe('/elsewhere/uv');
  });
});
