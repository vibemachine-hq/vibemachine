// Chat attachments (task 537) on the real platform: master, in-process node, the mock Claude CLI as a local process.
// A chat opened with a pasted PNG and a log file: the CLI gets the image as a stream-json image block, the log lands in
// the workspace under attachments/<date>/ (git-excluded, redacted), both are artifacts of the run, and the run.input
// event lists them for the transcript.
import type { Artifact, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

// Built at runtime so the source holds no token-shaped literal (GitHub push protection, VM-59).
const FAKE_GH_TOKEN = `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`;

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };
// A 1×1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const LOG = `npm ERR! code 1\nnpm ERR! token ${FAKE_GH_TOKEN}\n`;

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('chat attachments (task 537)', () => {
  it(
    'image block to the CLI, files in attachments/<date>/ (not committed, redacted), artifacts and event refs',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE } } });
      const w = world;
      w.queue = [
        JSON.stringify({
          turns: [
            {
              steps: [
                // What the CLI received as the user message (the mock renders image blocks as `[image: …]`).
                { write: { path: 'seen.txt', content: '{{prompt}}' } },
                { shell: 'cat attachments/*/*-build.log > seen-log.txt' },
                { commit: 'chore: what the agent saw' },
                'Seen the screenshot and the log.',
              ],
            },
          ],
        }),
      ];
      const chat = await w.api<Run>('POST', '/projects/demo/chats', {
        text: 'Why does the build fail?',
        provider: 'claude',
        attachments: [
          { name: 'image.png', mime: 'image/png', data: PNG },
          { name: 'build.log', mime: 'text/plain', data: Buffer.from(LOG).toString('base64') },
        ],
      });
      expect(chat.status, JSON.stringify(chat.body)).toBe(201);
      const id = chat.body.id;
      await eventually(
        async () => {
          const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>(
            'GET',
            `/runs/${id}/transcript`,
          );
          return t.body.items.some((i) => (i.events ?? []).some((e) => e.text?.includes('Seen the screenshot')));
        },
        30_000,
        'the answer',
      );
      // The run's artifacts: both attachments, kind `attachment`.
      const artifacts = await w.api<{ items: Artifact[] }>('GET', `/artifacts?run=${id}`);
      expect(artifacts.body.items.map((a) => [a.kind, a.mime, a.name.replace(/^\d{6}-/, '')]).sort()).toEqual([
        ['attachment', 'image/png', 'image.png'],
        ['attachment', 'text/plain', 'build.log'],
      ]);
      const [input] = w.db.repos.events.list({ type: 'run.input' });
      expect(input!.data).toMatchObject({
        text: 'Why does the build fail?',
        started: true,
        attachments: [
          expect.objectContaining({ kind: 'image', mime: 'image/png', artifact_id: expect.any(String) }),
          expect.objectContaining({
            kind: 'file',
            redacted: true,
            path: expect.stringMatching(/^attachments\/\d{4}-/),
          }),
        ],
      });

      const stopped = await w.api<Run>('POST', `/runs/${id}/stop`, {});
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
      const ended = await w.waitEnded(id);
      expect(
        ended.commits.map((c) => c.message),
        w.diagnose(ended),
      ).toEqual(['chore: what the agent saw']);
      await expect.poll(() => w.ls('main'), { timeout: 15_000 }).toEqual(expect.arrayContaining(['seen.txt']));
      const seen = w.show('main', 'seen.txt');
      expect(seen).toContain('Why does the build fail?');
      expect(seen).toMatch(/\[image: image\/png, \d+ bytes\]/);
      expect(seen).toMatch(/attachments\/\d{4}-\d{2}-\d{2}\/\d{6}-build\.log \(text\/plain, 1 KB, secrets redacted\)/);
      const log = w.show('main', 'seen-log.txt');
      expect(log).toContain('npm ERR! code 1');
      expect(log).not.toContain('ghp_abcdefghij');
      // `git add -A` of the agent left the attachments out (git-excluded workspace directory).
      expect(w.ls('main').some((p) => p.startsWith('attachments/'))).toBe(false);
    },
  );
});
