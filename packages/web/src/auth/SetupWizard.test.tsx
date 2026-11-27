// First-run setup wizard (task 379): presets, size, first step markup.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AuthSetupInfo } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { presetOf, presetTools, SETUP_INFO_KEY, SetupWizard, sizeLabel } from './SetupWizard.js';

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
    c.setQueryData(SETUP_INFO_KEY, { tools, default_tools: ['claude'], git: { provider: 'builtin' } });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <SetupWizard />
      </QueryClientProvider>,
    );
    expect(html).toContain('Enter the setup code');
    expect(html).toContain('docker compose logs master');
    expect(html).toContain('1 / 4');
    for (const s of ['Setup code', 'Owner password', 'Tools to preinstall', 'Git provider']) expect(html).toContain(s);
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('Continue — owner password');
  });
});
