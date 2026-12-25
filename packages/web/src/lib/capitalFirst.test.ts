import { describe, expect, it } from 'vitest';
import { capitalFirst } from './capitalFirst.js';

describe('capitalFirst (VM-2993)', () => {
  it.each([
    ['the registry is unreachable', 'The registry is unreachable'],
    ['no bot token set', 'No bot token set'],
    ['read-only token', 'Read-only token'],
    ['docker is not installed', 'Docker is not installed'],
    ['read/write access is missing', 'read/write access is missing'],
    ['Already a sentence', 'Already a sentence'],
    ['404 from the server', '404 from the server'],
    ['', ''],
  ])('%s → %s', (text, shown) => expect(capitalFirst(text)).toBe(shown));

  it.each([
    'ntfy is unreachable (connection refused)',
    'ntfy: 403',
    'tcp:// needs TLS: add the CA certificate',
    'https://git.example.com does not answer',
    'git.example.com does not answer',
    'settings.room is not a Matrix room id',
    'max_dev_runs is too large',
    'ssh key refused',
    'vibem login first',
  ])('a name keeps its case: %s', (text) => expect(capitalFirst(text)).toBe(text));

  it('a word that only starts like a name is no name', () => {
    expect(capitalFirst('npmrc file missing')).toBe('Npmrc file missing');
  });
});
