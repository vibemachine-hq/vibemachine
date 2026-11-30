// Seed catalog (tasks 296, VM-90): package managers and toolchains name their caches from the VM-89 table, so their
// downloads persist per project; pnpm/yarn are listed as part of the run image.
import { describe, expect, it } from 'vitest';
import { cacheEnvOf, CATALOG_SEED } from './catalog.js';
import { packageCacheEnv } from './package-caches.js';

const byName = new Map(CATALOG_SEED.map((e) => [e.name, e]));

describe('tool catalog (VM-90)', () => {
  it('has the package managers and toolchains with description, size, licence and smoke test', () => {
    for (const name of ['poetry', 'pipx', 'gradle', 'maven', 'ruby', 'php', 'composer', 'dotnet', 'dart', 'elixir']) {
      const e = byName.get(name);
      expect(e, name).toBeDefined();
      expect(e).toMatchObject({ source: 'nix', category: 'toolchain' });
      expect(e!.attr).toBeTruthy();
      expect(e!.description.length).toBeGreaterThan(10);
      expect(e!.size_mb).toBeGreaterThan(0);
      expect(e!.licence).toBeTruthy();
      expect(e!.smoke).toMatch(/--version/);
    }
    expect(new Set(CATALOG_SEED.map((e) => e.name)).size).toBe(CATALOG_SEED.length);
  });

  it('every cache an entry names is in the VM-89 table and lands under /vibem/cache', () => {
    const { env } = packageCacheEnv();
    for (const e of CATALOG_SEED) {
      for (const v of cacheEnvOf(e)) expect(env[v], `${e.name}: ${v}`).toContain('/vibem/cache/');
    }
    expect(cacheEnvOf(byName.get('gradle')!)).toEqual(['GRADLE_USER_HOME']);
    expect(cacheEnvOf(byName.get('maven')!)).toEqual(['MAVEN_OPTS']);
    expect(cacheEnvOf(byName.get('elixir')!)).toEqual(['HEX_HOME', 'MIX_HOME']);
    expect(cacheEnvOf(byName.get('poetry')!)).toEqual(['POETRY_CACHE_DIR', 'PIP_CACHE_DIR']);
    expect(() => cacheEnvOf({ name: 'x', caches: ['nope'] })).toThrow(/no package cache for nope/);
  });

  it('pnpm and yarn are part of the run image, nothing to install', () => {
    for (const name of ['pnpm', 'yarn']) {
      expect(byName.get(name)).toMatchObject({ source: 'image', size_mb: 0, recommended: false });
      expect(byName.get(name)!.attr).toBeUndefined();
    }
  });
});
