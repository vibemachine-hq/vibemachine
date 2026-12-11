import { describe, expect, it } from 'vitest';
import { passphraseProblem, secretsFileName } from './SecretsTransfer.js';

describe('secrets export dialog (VM-1481)', () => {
  it('asks for 12+ characters typed twice', () => {
    expect(passphraseProblem('short', 'short')).toBe('At least 12 characters.');
    expect(passphraseProblem('long enough pass', '')).toBe('Type it again to confirm.');
    expect(passphraseProblem('long enough pass', 'long enough pas')).toBe('The two passphrases differ.');
    expect(passphraseProblem('long enough pass', 'long enough pass')).toBeNull();
  });

  it('names the download by time with the secrets suffix', () => {
    expect(secretsFileName(new Date('2026-12-10T16:30:12Z'))).toBe('secrets-20261210-1630.vibem-secrets');
  });
});
