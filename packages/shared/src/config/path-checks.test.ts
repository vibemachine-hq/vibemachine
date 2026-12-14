// Checks by touched path (VM-1745): which rules a change touches, the commands and specs they need, and whether a
// required command shows in the run's shell commands.
import { describe, expect, it } from 'vitest';
import { resolveConfig, validateConfigOverrides } from './merge.js';
import { commandRan, missingCommands, pathChecksLines, requiredChecks } from './path-checks.js';

const MAP = [
  {
    paths: ['packages/shared/src/config/**', 'packages/web/src/pages/settings/'],
    commands: ['pnpm vitest run packages/shared/src/config packages/web/src/pages/settings'],
    e2e: ['e2e/screens-settings.spec.ts'],
  },
  { paths: ['packages/node/**'], commands: ['scripts/cluster-it.sh'], e2e: [] },
  { paths: ['docs/*.md'], commands: [], e2e: ['e2e/docs.spec.ts', 'e2e/screens-settings.spec.ts'] },
];

describe('checks by touched path (VM-1745)', () => {
  it('collects the commands and specs of every rule the change touches, once each, in map order', () => {
    const r = requiredChecks(MAP, ['packages/shared/src/config/schema.ts', 'docs/SPEC.md', 'README.md']);
    expect(r.commands).toEqual(['pnpm vitest run packages/shared/src/config packages/web/src/pages/settings']);
    expect(r.e2e).toEqual(['e2e/screens-settings.spec.ts', 'e2e/docs.spec.ts']);
    expect(r.matched.map((m) => [m.rule, m.files])).toEqual([
      [0, ['packages/shared/src/config/schema.ts']],
      [2, ['docs/SPEC.md']],
    ]);
    expect(requiredChecks(MAP, ['packages/web/src/pages/settings/Basic.tsx']).commands).toHaveLength(1);
    expect(requiredChecks(MAP, ['packages/cli/src/index.ts'])).toEqual({ commands: [], e2e: [], matched: [] });
    expect(requiredChecks([], ['x'])).toEqual({ commands: [], e2e: [], matched: [] });
  });

  it('a required command ran when a shell command contains it, whitespace folded', () => {
    const ran = [
      'cd /ws && timeout 600 pnpm vitest run packages/shared/src/config  packages/web/src/pages/settings 2>&1 | tail',
      'git status',
    ];
    expect(commandRan(MAP[0]!.commands[0]!, ran)).toBe(true);
    expect(commandRan('scripts/cluster-it.sh', ran)).toBe(false);
    expect(commandRan('  ', ran)).toBe(false);
    expect(missingCommands(['git status', 'scripts/cluster-it.sh'], ran)).toEqual(['scripts/cluster-it.sh']);
  });

  it('is a config key: validated, defaulting to an empty map; prompt lines per rule', () => {
    expect(resolveConfig({}).config.verification.paths).toEqual([]);
    expect(validateConfigOverrides({ verification: { paths: MAP } }).ok).toBe(true);
    expect(validateConfigOverrides({ verification: { paths: [{ paths: [], commands: [] }] } }).ok).toBe(false);
    expect(validateConfigOverrides({ verification: { paths: [{ paths: ['a'], nope: 1 }] } }).ok).toBe(false);
    // e2e and commands may be left out.
    const short = resolveConfig({ project: { verification: { paths: [{ paths: ['a/**'] }] } } as never });
    expect(short.config.verification.paths).toEqual([{ paths: ['a/**'], commands: [], e2e: [] }]);
    expect(pathChecksLines(MAP)).toEqual([
      '- `packages/shared/src/config/**`, `packages/web/src/pages/settings/` → run: `pnpm vitest run ' +
        'packages/shared/src/config packages/web/src/pages/settings`; e2e (test runs): `e2e/screens-settings.spec.ts`',
      '- `packages/node/**` → run: `scripts/cluster-it.sh`',
      '- `docs/*.md` → e2e (test runs): `e2e/docs.spec.ts`, `e2e/screens-settings.spec.ts`',
    ]);
  });
});
