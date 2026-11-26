// M3 loop with a real provider (task 56, opt-in; spends a little of the owner's Codex limits — CLAUDE.md rule 5):
//   VIBEM_IT_DOCKER=1 VIBEM_IT_REAL=codex pnpm vitest run packages/master/test/m3-real.e2e.test.ts
// The scenario world of task 218 in real Docker: the real `codex` (gpt-6-luna, effort low) runs the real harness
// prompts in vibemachine-run:dev with the owner's node login `codex-pi` from the host node data dir. One small task goes
// ready → a dev run implements it and hands it to review → the master merges the run branch → a test run checks it
// with the project's test.sh and verifies it → done. At most 4 runs (2 when the agent gets it right the first time).
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1' && (process.env.VIBEM_IT_REAL ?? '').split(',').includes('codex');

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe.skipIf(!enabled)('M3 loop with the real Codex CLI (task 56)', () => {
  it('a task goes ready → dev → merged → test verifies → done', { timeout: 1_500_000 }, async () => {
    const gateway = (
      JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge'], { encoding: 'utf8' })) as {
        IPAM: { Config: { Gateway: string }[] };
      }[]
    )[0]!.IPAM.Config[0]!.Gateway;
    world = await createWorld({
      real: {
        provider: 'codex',
        model: 'gpt-6-luna',
        image: 'vibemachine-run:dev',
        host: gateway,
        hostData: join(homedir(), '.local', 'share', 'vibemachine', 'node'),
        account: 'codex-pi',
      },
      files: {
        'README.md': '# Demo\n\nA tiny sample project. Run the tests with `sh test.sh`.\n',
        'test.sh': '#!/bin/sh\n# The project tests.\n[ "$(cat src/greeting.txt 2>/dev/null)" = "hello VibeMachine" ]\n',
      },
    });
    const task = await world.addTask('Create src/greeting.txt', {
      description: 'Create the file src/greeting.txt containing exactly the line `hello VibeMachine`.',
      acceptance: ['`sh test.sh` exits 0'],
    });

    const runs: Run[] = [];
    while (world.task(task.key).status !== 'done' && runs.length < 4) {
      const started = await world.tick();
      expect(started.length, JSON.stringify(world.lastPass)).toBe(1);
      runs.push(...started);
      const run = started[0]!;
      expect(run.status, world.diagnose(run)).toBe('succeeded');
    }
    const summary = runs.map(
      (r) =>
        `${r.mode} ${r.status} ${r.provider}/${r.model} in=${r.usage.input} out=${r.usage.output} commits=${r.commits.length}`,
    );
    expect(world.task(task.key).status, summary.join('\n')).toBe('done');
    expect(runs.map((r) => r.mode)).toContain('test');
    expect(world.show('main', 'src/greeting.txt')).toBe('hello VibeMachine');
    // The record for docs/DECISIONS.md.
    process.stdout.write(`\nM3 real loop (task 56):\n${summary.join('\n')}\n`);
  });
});
