// First-run setup wizard (task 379): presets, size, first step markup; the git provider choice (task VM-44).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AuthSetupInfo } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { presetOf, presetTools, SETUP_INFO_KEY, setupGitChoice, SetupWizard, sizeLabel } from './SetupWizard.js';

const tool = (name: string, category: string, recommended: boolean, size_mb: number) =>
  ({ name, category, recommended, size_mb, description: name, source: 'tool' }) as AuthSetupInfo['tools'][number];
const tools = [
  tool('claude', 'agent', true, 210),
  tool('codex', 'agent', true, 160),
  tool('playwright', 'browser', true, 950),
  tool('ripgrep', 'search', false, 6),
];

describe('setup wizard (task 379)', () => {
  it('presets select, are recognised, and size the selection', () => {
    expect(presetTools('recommended', tools, [])).toEqual(['claude', 'codex', 'playwright']);
    expect(presetTools('minimal', tools, [])).toEqual(['claude', 'codex']);
    expect(presetTools('none', tools, ['x'])).toEqual([]);
    expect(presetTools('custom', tools, ['ripgrep'])).toEqual(['ripgrep']);
    expect(presetOf(['playwright', 'codex', 'claude'], tools)).toBe('recommended');
    expect(presetOf(['codex', 'claude'], tools)).toBe('minimal');
    expect(presetOf([], tools)).toBe('none');
    expect(presetOf(['ripgrep'], tools)).toBe('custom');
    expect(sizeLabel(['claude', 'codex', 'playwright'], tools)).toBe('≈ 1.3 GB');
    expect(sizeLabel(['ripgrep'], tools)).toBe('≈ 6 MB');
  });

  it('starts at the setup code with the log command and the four steps', () => {
    const c = new QueryClient();
    c.setQueryData(SETUP_INFO_KEY, {
      tools,
      default_tools: ['claude'],
      git: { provider: 'builtin', choices: ['builtin', 'gitea', 'none'] },
    });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Enter the setup code');
    // Both installs: the compose service log and the native unit's journal (VM-622).
    expect(html).toContain('docker compose logs master | grep &quot;setup code&quot;');
    expect(html).toContain('journalctl -u vibemachine-master | grep &quot;setup code&quot;');
    expect(html).not.toContain('break-all');
    expect(html).toContain('1 / 4');
    for (const s of ['Setup code', 'Owner password', 'Tools to preinstall', 'Git provider']) expect(html).toContain(s);
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('Continue — owner password');
  });

  it('turns the git pick into the setup body: builtin/none as is, Gitea with URL and pasted token, keep = absent', () => {
    const empty = { url: '', owner: '', token: null };
    expect(setupGitChoice('builtin', empty)).toEqual({ kind: 'builtin' });
    expect(setupGitChoice('none', empty)).toEqual({ kind: 'none' });
    expect(setupGitChoice('keep', empty)).toBeUndefined();
    expect(setupGitChoice('gitea', empty)).toEqual({ problem: 'Enter the URL.' });
    expect(setupGitChoice('gitea', { ...empty, url: 'gitea.lan' })).toMatchObject({ problem: /http/ });
    expect(setupGitChoice('gitea', { ...empty, url: 'http://gitea.lan:3000' })).toEqual({
      problem: 'Paste the admin token.',
    });
    expect(
      setupGitChoice('gitea', { url: ' http://gitea.lan:3000 ', owner: ' acme ', token: { value: ' tok ' } }),
    ).toEqual({ kind: 'gitea', url: 'http://gitea.lan:3000', owner: 'acme', token: 'tok' });
    expect(setupGitChoice('gitea', { url: 'http://g', owner: '', token: { secret: 'X' } })).toEqual({
      problem: 'Paste the admin token.',
    });
  });
});
