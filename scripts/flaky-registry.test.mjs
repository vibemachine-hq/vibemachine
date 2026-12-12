// The gate's side of the flaky-test registry (VM-1670): when it talks to the master, the quarantine list, matching and
// the `vibem test flaky` calls (against a fake `vibem` on PATH that records its arguments).
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isQuarantined, parseQuarantine, quarantinedTests, registryEnabled, reportFlaky } from './flaky-registry.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vibem-flaky-registry-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake `vibem` that appends its arguments (one JSON line per call) and prints `out` (exit `code`). */
function fakeVibem(out, code = 0) {
  const bin = mkdtempSync(join(dir, 'bin-'));
  const log = join(bin, 'calls.jsonl');
  writeFileSync(
    join(bin, 'vibem'),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.stdout.write(${JSON.stringify(out)});\nprocess.exit(${code});\n`,
  );
  chmodSync(join(bin, 'vibem'), 0o755);
  const calls = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  return { env: { PATH: `${bin}:${process.env.PATH}`, VIBEM_RUN_ID: '01RUN' }, calls };
}

describe('flaky-test registry in the gate (VM-1670)', () => {
  it('talks to the registry inside runs or when asked, never when turned off', () => {
    expect(registryEnabled({})).toBe(false);
    expect(registryEnabled({ VIBEM_RUN_ID: 'r' })).toBe(true);
    expect(registryEnabled({ VIBEM_FLAKY_REGISTRY: '1' })).toBe(true);
    expect(registryEnabled({ VIBEM_RUN_ID: 'r', VIBEM_FLAKY_REGISTRY: '0' })).toBe(false);
  });

  it('matches quarantined tests by file and name; `*` stands for the whole file', () => {
    const q = [
      { file: 'e2e/screens-chat.spec.ts', name: 'chat › status bar' },
      { file: './e2e/old.spec.ts', name: '*' },
    ];
    expect(isQuarantined(q, './e2e/screens-chat.spec.ts', 'chat › status bar')).toBe(true);
    expect(isQuarantined(q, 'e2e/screens-chat.spec.ts', 'chat › composer')).toBe(false);
    expect(isQuarantined(q, 'e2e/old.spec.ts', 'anything')).toBe(true);
    expect(isQuarantined([], 'e2e/old.spec.ts', 'anything')).toBe(false);
  });

  it('reads the quarantine from VIBEM_QUARANTINE_FILE (CLI JSON or a plain list), else from the registry', () => {
    expect(
      parseQuarantine(
        JSON.stringify({
          items: [
            { file: 'a.test.ts', name: 'x', quarantined: true },
            { file: 'b.test.ts', name: 'y', quarantined: false },
          ],
          next_cursor: null,
        }),
      ),
    ).toEqual([{ file: 'a.test.ts', name: 'x' }]);
    const file = join(dir, 'q.json');
    writeFileSync(file, JSON.stringify([{ file: 'c.test.ts', name: 'z' }]));
    expect(quarantinedTests({ VIBEM_QUARANTINE_FILE: file })).toEqual([{ file: 'c.test.ts', name: 'z' }]);
    expect(quarantinedTests({})).toEqual([]);

    const fake = fakeVibem(JSON.stringify({ items: [{ file: 'd.test.ts', name: 'w', quarantined: true }] }));
    expect(quarantinedTests(fake.env)).toEqual([{ file: 'd.test.ts', name: 'w' }]);
    expect(fake.calls()).toEqual([['test', 'flakes', '--quarantined', '--all', '--json']]);
  });

  it('a failing registry leaves no test quarantined and says so', () => {
    const fake = fakeVibem('', 1);
    const log = [];
    expect(quarantinedTests(fake.env, (l) => log.push(l))).toEqual([]);
    expect(log.join('\n')).toContain('none tolerated');
  });

  it('reports each flaky test once with its error; nothing outside runs', () => {
    expect(reportFlaky([{ file: 'a.test.ts', name: 'x' }], {})).toEqual([]);
    const fake = fakeVibem(JSON.stringify({ action: 'task_created', test: { task_key: 'VM-9', occurrences: 2 } }));
    const lines = reportFlaky(
      [
        { file: './e2e/a.spec.ts', name: 'a › b', error: '-x: timed out' },
        { file: 'e2e/a.spec.ts', name: 'a › b', error: 'again' },
        { file: 'e2e/a.spec.ts', name: '*' },
        { file: 'pkg/c.test.ts', name: 'c > d' },
      ],
      fake.env,
    );
    expect(lines).toEqual([
      'e2e/a.spec.ts › a › b: task_created VM-9 (×2)',
      'pkg/c.test.ts › c > d: task_created VM-9 (×2)',
    ]);
    expect(fake.calls()).toEqual([
      ['test', 'flaky', 'e2e/a.spec.ts', 'a › b', '--json', '--error=-x: timed out'],
      ['test', 'flaky', 'pkg/c.test.ts', 'c > d', '--json'],
    ]);
  });
});
