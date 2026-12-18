// `vibem tool ls --node` / `tool update` on a node with several tool sets (VM-2172: a Mac's Linux and darwin tools).
import { describe, expect, it } from 'vitest';
import { changeLine, nodeToolLines } from './tools.js';

const NODE = '01MA5QZD8CM92RT2PKR3V3K7NJ';

describe('vibem tool ls --node with tool sets (VM-2172)', () => {
  it('prints each set of a Mac under the tool, nothing extra for a Linux-only node', () => {
    expect(
      nodeToolLines([
        {
          name: 'claude',
          package: '@anthropic-ai/claude-code',
          current: '2.0.0',
          versions: ['2.0.0', '2.1.0'],
          sets: [
            { platform: 'linux', current: '2.1.0', versions: ['2.0.0', '2.1.0'] },
            { platform: 'darwin-arm64', current: '2.0.0', versions: ['2.0.0'] },
          ],
        },
        { name: 'codex', package: '@openai/codex', current: null, versions: [] },
      ]),
    ).toEqual([
      'TOOL  CURRENT  OTHER VERSIONS',
      'claude  2.0.0  2.1.0',
      '  linux  2.1.0  2.0.0',
      '  darwin-arm64  2.0.0  (none)',
      'codex  (not installed)  (none)',
    ]);
    expect(
      nodeToolLines([
        {
          name: 'codex',
          package: '@openai/codex',
          current: '1.0.0',
          versions: ['1.0.0'],
          sets: [{ platform: 'linux', current: '1.0.0', versions: ['1.0.0'] }],
        },
      ]),
    ).toEqual(['TOOL  CURRENT  OTHER VERSIONS', 'codex  1.0.0  (none)']);
  });

  it('a change names what each set did, a failed one with its error', () => {
    const base = {
      node_id: NODE,
      node_name: 'mac',
      name: 'claude',
      previous: '2.0.0',
      current: '2.1.0',
      action: 'installed' as const,
      smoke: '2.1.0',
      removed: [],
    };
    expect(
      changeLine({
        ...base,
        sets: [
          { platform: 'linux', change: { previous: '2.1.0', current: '2.1.0', action: 'unchanged' } },
          { platform: 'darwin-arm64', change: { previous: '2.0.0', current: '2.1.0', action: 'installed' } },
        ],
      }),
    ).toBe('mac: claude 2.0.0 → 2.1.0 (installed)\n  linux: stays at 2.1.0\n  darwin-arm64: 2.0.0 → 2.1.0');
    expect(
      changeLine({
        ...base,
        sets: [
          { platform: 'linux', error: 'no Docker' },
          { platform: 'darwin-arm64', change: { previous: null, current: '2.1.0', action: 'installed' } },
        ],
      }),
    ).toBe('mac: claude 2.0.0 → 2.1.0 (installed)\n  linux: failed: no Docker\n  darwin-arm64: none → 2.1.0');
    expect(changeLine(base)).toBe('mac: claude 2.0.0 → 2.1.0 (installed)');
  });
});
