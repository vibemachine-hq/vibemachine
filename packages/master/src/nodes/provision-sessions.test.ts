import { describe, expect, it } from 'vitest';
import { nodeServiceScript } from './provision-agent.js';
import { recipeScript } from './provision-sessions.js';

describe('recipeScript (tasks 511, VM-216)', () => {
  const script = nodeServiceScript({
    image: 'vibemachine:dev',
    token: 'SECRET-JOIN',
    name: 'gpu-box',
    caFingerprint: null,
  });

  it('keeps the node service script only as its first line with the hint, never the token', () => {
    const kept = recipeScript(script);
    expect(kept).toBe(
      '# vibem node service for gpu-box (join token inside, single use) — issue a new one with ' +
        '`vibem provision join-token <id>` and run its script',
    );
    expect(kept).not.toContain('SECRET-JOIN');
  });

  it('a recipe re-applied as written (its node service line run again) keeps the hint once', () => {
    const once = recipeScript(script);
    expect(recipeScript(once)).toBe(once);
    expect(recipeScript(recipeScript(once))).toBe(once);
  });

  it('other scripts stay as they are; very long ones are cut', () => {
    expect(recipeScript('apt-get install -y docker.io')).toBe('apt-get install -y docker.io');
    expect(recipeScript('x'.repeat(20_000))).toMatch(/\n# … \(cut\)$/);
  });
});
