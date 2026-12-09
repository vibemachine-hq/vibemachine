// The CLI bundle's build stamp (VM-1385): a nightly's VIBEM_BUILD_PACKAGE_VERSION reaches `vibem --version`.
import { VERSION } from '@vibem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- plain ESM build script without types
import { stamp } from '../build.mjs';
import { cliBuild } from '../src/commands/core.js';

const SHA = 'dd9dcf57aa11bb22cc33dd44ee55ff6677889900';
const noScripts = () => Promise.reject(new Error('no scripts/'));

describe('build stamp', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes the version from scripts/build-info.mjs, nightly version included', async () => {
    const env = {
      VIBEM_BUILD_PACKAGE_VERSION: '0.5.1-nightly.20261209',
      VIBEM_BUILD_COMMIT: SHA,
      VIBEM_BUILD_DIRTY: '0',
    };
    vi.stubEnv('VIBEM_BUILD_PACKAGE_VERSION', env.VIBEM_BUILD_PACKAGE_VERSION);
    vi.stubEnv('VIBEM_BUILD_COMMIT', SHA);
    vi.stubEnv('VIBEM_BUILD_DIRTY', '0');
    try {
      expect(await stamp(undefined, env)).toEqual({ version: '0.5.1-nightly.20261209', commit: SHA, dirty: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps package.json's version without the env (release builds)", async () => {
    vi.stubEnv('VIBEM_BUILD_PACKAGE_VERSION', '');
    try {
      expect((await stamp(undefined, {})).version).toBe(VERSION);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to the env when scripts/ is not there (run image)', async () => {
    expect(
      await stamp(noScripts, {
        VIBEM_BUILD_PACKAGE_VERSION: ' 0.5.1-nightly.20261209 ',
        VIBEM_BUILD_COMMIT: SHA,
        VIBEM_BUILD_DIRTY: '1',
      }),
    ).toEqual({ version: '0.5.1-nightly.20261209', commit: SHA, dirty: true });
    expect(await stamp(noScripts, {})).toEqual({ version: null, commit: null, dirty: null });
  });

  it('vibem --version prints the stamped version, else package.json’s', () => {
    vi.stubGlobal('__VIBEM_CLI_BUILD__', { version: '0.5.1-nightly.20261209', commit: SHA, dirty: false });
    expect(cliBuild()).toBe('0.5.1-nightly.20261209+dd9dcf57');
    vi.stubGlobal('__VIBEM_CLI_BUILD__', { version: null, commit: SHA, dirty: false });
    expect(cliBuild()).toBe(`${VERSION}+dd9dcf57`);
    vi.stubGlobal('__VIBEM_CLI_BUILD__', { commit: SHA, dirty: true });
    expect(cliBuild()).toBe(`${VERSION}+dd9dcf57-dirty`);
  });
});
