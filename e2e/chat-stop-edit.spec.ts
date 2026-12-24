/**
 * Task VM-1415: the controller chat stops the reply in progress and edits the owner's last sent message. A Stop button
 * sits beside Send while a turn runs (`POST /runs/:id/turn/stop`); the partial answer stays with a "Reply stopped"
 * divider. Edit on the last owner bubble puts its text back into the composer; sending posts
 * `/runs/:id/inputs/:input_id/rerun`, and the earlier answer is then one collapsed "Earlier answer" row. At 1280 px and
 * 390 px (projects desktop/phone). The session's state is stubbed: the seeded global controller has no live node.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, quiet, test, type Page, type TestInfo } from './fixtures.js';

// `editedMessage()` of @vibem/shared (e2e does not import the workspace packages).
const editedMessage = (text: string) =>
  `[The owner edited their previous message: disregard your answer to the earlier version and answer this one]\n\n${text}`;

const SHOTS = process.env.VIBEM_E2E_SHOTS ?? '/var/tmp/VibeMachine-shots/e2e';
const base = () => process.env.VIBEM_E2E_BASE!;

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await quiet(page);
  const overflow = await page.evaluate(() => {
    const els = [document.documentElement, document.getElementById('main')].filter(Boolean) as HTMLElement[];
    return els.some((e) => e.scrollWidth > e.clientWidth + 1);
  });
  expect(overflow, `${name}: horizontal scrolling`).toBe(false);
  const text = await page.locator('body').innerText();
  expect(text, `${name}: raw placeholder`).not.toMatch(/\bundefined\b|\bNaN\b|\[object Object\]/);
  const dir = join(SHOTS, info.project.name);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

type Run = { id: string; project_id: string; status: string };

test(
  'controller chat: Stop the reply in progress, Edit the last sent message, the earlier answer collapsed (VM-1415)',
  { tag: '@both' },
  async ({ page }, info) => {
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const global = (await (await page.request.get(`${base()}/api/v1/controller`)).json()) as Run;
    const now = Date.now();
    const t = (s: number) => new Date(now - 10 * 60_000 + s * 1000).toISOString();
    // running → stopped → edited (the edited message answered).
    let phase: 'running' | 'stopped' | 'edited' = 'running';
    const asked = { stop: 0, rerun: [] as unknown[] };
    const record = (id: string, text: string, at: number) => ({
      id,
      run_id: global.id,
      text,
      actor: 'owner',
      state: 'delivered',
      created_at: t(at),
      delivered_at: t(at),
      dropped_at: null,
      drop_reason: null,
    });
    const entries = () => [
      { seq: 1, at: t(1), events: [{ kind: 'session', sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5' }] },
      {
        seq: 2,
        at: t(2),
        events: [{ kind: 'text', text: 'Deploying **shop** to prod — checking the pipeline first.' }],
      },
      {
        seq: 3,
        at: t(3),
        events: [{ kind: 'tool', name: 'Bash', input: { command: 'vibem pipeline ls --project shop' } }],
      },
      ...(phase === 'edited'
        ? [
            { seq: 4, at: t(200), events: [{ kind: 'text', text: 'Deploying **shop** to staging instead. Started.' }] },
            { seq: 5, at: t(201), events: [{ kind: 'result', ok: true }] },
          ]
        : []),
    ];
    const input = (id: string, input_id: string, text: string, at: number, extra: object = {}) => ({
      id,
      type: 'run.input',
      ts: t(at),
      actor: 'owner',
      project_id: global.project_id,
      run_id: global.id,
      summary: text,
      data: { text, input_id, ...extra },
    });
    await page.route(`**/api/v1/controller`, (r) =>
      r.request().method() === 'GET'
        ? r.fulfill({ json: { ...global, status: phase === 'running' ? 'running' : 'idle' } })
        : r.fallback(),
    );
    await page.route(`**/api/v1/runs/${global.id}/transcript**`, (r) => {
      const after = Number(new URL(r.request().url()).searchParams.get('after_seq') ?? 0);
      const items = entries();
      return r.fulfill({
        json: {
          run_id: global.id,
          format: 'normalized',
          items: items.filter((e) => e.seq > after),
          last_seq: items.at(-1)!.seq,
          next_after_seq: null,
        },
      });
    });
    await page.route(`**/api/v1/runs/${global.id}/inputs`, (r) =>
      r.fulfill({
        json: {
          busy: phase === 'running',
          items:
            phase === 'edited'
              ? [record('I1', 'Deploy shop to prod', 0), record('I2', editedMessage('Deploy shop to staging'), 120)]
              : [record('I1', 'Deploy shop to prod', 0)],
        },
      }),
    );
    await page.route('**/api/v1/activity?**', (r) => {
      const q = new URL(r.request().url()).searchParams;
      if (q.get('run') !== global.id) return r.fallback();
      const type = q.get('type');
      const items =
        type === 'run.input'
          ? [
              ...(phase === 'edited'
                ? [
                    {
                      id: 'E3',
                      type: 'run.input.superseded',
                      ts: t(120),
                      actor: 'owner',
                      project_id: global.project_id,
                      run_id: global.id,
                      summary: 'edited',
                      data: { input_id: 'I1', by: 'I2', stopped: true },
                    },
                    input('E2', 'I2', editedMessage('Deploy shop to staging'), 120, { supersedes: 'I1' }),
                  ]
                : []),
              input('E1', 'I1', 'Deploy shop to prod', 0),
            ]
          : type === 'run.turn_stopped' && phase !== 'running'
            ? [
                {
                  id: 'S1',
                  type: 'run.turn_stopped',
                  ts: t(60),
                  actor: 'owner',
                  project_id: global.project_id,
                  run_id: global.id,
                  summary: 'reply stopped by owner',
                  data: { stopped_at: t(60), mode: 'controller' },
                },
              ]
            : [];
      return r.fulfill({ json: { items, next_cursor: null } });
    });
    await page.route(`**/api/v1/runs/${global.id}/turn/stop`, (r) => {
      asked.stop++;
      phase = 'stopped';
      return r.fulfill({ json: { ...global, status: 'idle' } });
    });
    await page.route(`**/api/v1/runs/${global.id}/inputs/I1/rerun`, (r) => {
      asked.rerun.push(r.request().postDataJSON());
      phase = 'edited';
      return r.fulfill({ json: record('I2', editedMessage('Deploy shop to staging'), 120) });
    });

    await page.goto(`${base()}/controller`);
    await quiet(page);
    const transcript = page.getByRole('region', { name: 'Transcript' }).last();
    await expect(transcript).toContainText('Deploying shop to prod');
    // A turn runs: Stop beside Send.
    const stop = page.getByRole('button', { name: 'Stop reply' });
    await expect(stop).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
    await shot(page, info, 'vm1415-chat-running');
    await stop.click();
    await expect.poll(() => asked.stop).toBe(1);
    // Stopped: the Stop button is gone, the partial answer stays above a "Reply stopped" divider.
    await expect(stop).toBeHidden();
    await expect(transcript.getByRole('separator', { name: 'Reply stopped' })).toBeVisible();
    await expect(transcript).toContainText('Deploying shop to prod');
    await shot(page, info, 'vm1415-chat-stopped');

    // Edit the last message: its text goes into the composer, the composer says what sending does.
    await transcript.getByRole('button', { name: 'Edit message' }).click();
    const box = page.getByRole('textbox', { name: 'Message' });
    await expect(box).toHaveValue('Deploy shop to prod');
    await expect(page.getByTestId('composer-editing')).toContainText('Editing your last message');
    await shot(page, info, 'vm1415-chat-editing');
    // Cancel puts the draft back; Edit again and send.
    await page.getByTestId('composer-editing').getByRole('button', { name: 'Cancel' }).click();
    await expect(box).toHaveValue('');
    // An unsent message outlives an edit and a reload: the edit goes on, Cancel shows the message (VM-2618).
    await box.fill('And tell me the version');
    await transcript.getByRole('button', { name: 'Edit message' }).click();
    await box.fill('Deploy shop to test');
    await page.reload();
    await quiet(page);
    await expect(page.getByTestId('composer-editing')).toBeVisible();
    await expect(box).toHaveValue('Deploy shop to test');
    await page.getByTestId('composer-editing').getByRole('button', { name: 'Cancel' }).click();
    await expect(box).toHaveValue('And tell me the version');
    await box.fill('');
    await transcript.getByRole('button', { name: 'Edit message' }).click();
    await box.fill('Deploy shop to staging');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect.poll(() => asked.rerun).toEqual([{ text: 'Deploy shop to staging' }]);
    await expect(page.getByTestId('composer-editing')).toBeHidden();
    await expect(box).toHaveValue('');

    // Re-run: the old message is marked replaced, the earlier answer is one collapsed row, the edited message is marked.
    await page.reload();
    await quiet(page);
    const earlier = transcript.getByRole('button', { name: /^Earlier answer · superseded by your edit · stopped/ });
    await expect(earlier).toBeVisible();
    await expect(earlier).toHaveAttribute('aria-expanded', 'false');
    await expect(transcript).not.toContainText('Deploying shop to prod');
    await expect(transcript).toContainText('replaced by an edit');
    await expect(transcript).toContainText('Deploying shop to staging instead');
    await expect(transcript).not.toContainText('[The owner edited');
    // The edited message is now the last one: it can be edited again (a sleeping session loads its delivery list too).
    await expect(transcript.getByRole('button', { name: 'Edit message' })).toHaveCount(1);
    await expect(transcript.locator('[data-superseded]').getByRole('button', { name: 'Edit message' })).toHaveCount(0);
    await shot(page, info, 'vm1415-chat-superseded');
    await earlier.click();
    await expect(transcript).toContainText('Deploying shop to prod');
    await expect(transcript.getByRole('separator', { name: 'Reply stopped' })).toBeVisible();
    await shot(page, info, 'vm1415-chat-superseded-open');
    expect(errors).toEqual([]);
  },
);
