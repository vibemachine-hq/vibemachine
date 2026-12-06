// Master built-ins (SPEC §17.4): the test-only integration adapter is registered only with both switches (VM-1037).
import { describe, expect, it } from 'vitest';
import { fakeIntegrationsEnabled, registerMasterBuiltins } from './extensions.js';

const env = { gitProvider: 'none', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: '' };

describe('master built-ins', () => {
  it('registers the fake integration adapter only with VIBEM_TESTING=1 and VIBEM_TEST_FAKE_INTEGRATIONS=1', () => {
    const on = { VIBEM_TESTING: '1', VIBEM_TEST_FAKE_INTEGRATIONS: '1' };
    expect(fakeIntegrationsEnabled(on)).toBe(true);
    expect(fakeIntegrationsEnabled({ VIBEM_TEST_FAKE_INTEGRATIONS: '1' })).toBe(false);
    expect(fakeIntegrationsEnabled({ VIBEM_TESTING: '1' })).toBe(false);
    const fake = registerMasterBuiltins({ env, vault: undefined, processEnv: on }).get('adapter', 'fake');
    expect(fake?.kinds).toEqual(['git', 'registry', 'notify']);
    expect(registerMasterBuiltins({ env, vault: undefined, processEnv: {} }).get('adapter', 'fake')).toBeUndefined();
  });
});
