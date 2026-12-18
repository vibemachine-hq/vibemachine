#!/usr/bin/env node
/* global document, window -- browser code in page.evaluate callbacks */
// README and docs screenshots (task VM-2118): seeds a throwaway master with the UI demo data (`scripts/seed-ui.mjs`
// plus a few docs-only touches: controller chat widgets, documentation addresses), starts it on a free test port
// (3101–3119), takes every screen of SCREENS in the dark theme at desktop (1440×900) and phone (390×844) width, the
// LIGHT ones in the light theme too, and the setup wizard from a second, empty master. Writes
// `docs/images/<screen>-<desktop|phone>[-light].png` and removes PNGs there that the set no longer has.
// Everything is demo data: no real names, hosts, tokens or emails.
//
//   pnpm build && node scripts/docs-screenshots.mjs [--out <dir>] [screen…]
//
// Chromium: VIBEM_E2E_CHROMIUM, else Playwright's own, else the newest cached one (as e2e/playwright.config.ts).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = resolve(outAt >= 0 ? args.splice(outAt, 2)[1] : join(root, 'docs/images'));
const only = args.filter((a) => !a.startsWith('-'));
const PASSWORD = 'docs-demo-owner-password'; // secret-scan: allow (fake)
const SETUP_CODE = 'DEMO-2RXV-9TNA-H4PE'; // secret-scan: allow (fake)

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};

/**
 * The set. `path` is opened on the seeded master (`{run}`, `{task}`, `{node}` are filled from its data); `light`: also
 * taken in the light theme; `prepare(page)`: clicks before the shot; `height`: a taller viewport per width.
 */
export const SCREENS = [
  { name: 'dashboard', path: '/', light: true },
  { name: 'board', path: '/projects/sync-music/board', light: true },
  { name: 'task', path: '/projects/shop/board?task={task}' },
  { name: 'run', path: '/projects/sync-music/runs/{run}' },
  { name: 'controller', path: '/controller', prepare: toChatEnd, height: { desktop: 1200, phone: 1400 } },
  { name: 'inbox', path: '/inbox' },
  { name: 'nodes', path: '/nodes' },
  { name: 'settings', path: '/settings' },
  { name: 'setup', path: '/', setup: true },
];

function chromiumPath() {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
  if (existsSync(chromium.executablePath())) return undefined;
  const dirs = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright')];
  try {
    for (const v of readdirSync('/vibem/tools/playwright')) dirs.push(join('/vibem/tools/playwright', v, 'browsers'));
  } catch {
    /* no node tool cache */
  }
  const found = [];
  for (const d of dirs.filter(Boolean)) {
    if (!existsSync(d)) continue;
    for (const e of readdirSync(d)) {
      const m = /^chromium-(\d+)$/.exec(e);
      if (!m) continue;
      for (const bin of ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-linux-arm64/chrome']) {
        if (existsSync(join(d, e, bin))) found.push({ rev: Number(m[1]), path: join(d, e, bin) });
      }
    }
  }
  found.sort((a, b) => b.rev - a.rev);
  if (!found[0]) throw new Error('no Chromium: set VIBEM_E2E_CHROMIUM');
  return found[0].path;
}

async function freePort() {
  for (let port = 3101; port <= 3119; port++) {
    const free = await new Promise((r) => {
      const s = createServer();
      s.once('error', () => r(false));
      s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
    });
    if (free) return port;
  }
  throw new Error('no free test port in 3101..3119');
}

/** Starts the built master on `dir` and waits for its health check. */
async function startMaster(dir, extra = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    VIBEM_DATA_DIR: dir,
    VIBEM_ROLE: 'master',
    VIBEM_SCHEDULER: '0',
    VIBEM_LOG_LEVEL: 'warn',
    VIBEM_NODE_LOST_AFTER_S: '86400', // the seeded node never connects: keep its live runs (e2e/fixtures.ts)
    VIBEM_HOST: '127.0.0.1',
    VIBEM_PORT: String(port),
    ...extra,
  };
  const main = join(root, 'packages/master/dist/main.js');
  if (!extra.VIBEM_SETUP_CODE) {
    const reset = spawnSync(process.execPath, [main, 'reset-password'], { env, input: `${PASSWORD}\n` });
    if (reset.status !== 0) throw new Error(`reset-password failed: ${reset.stderr}`);
  }
  const proc = spawn(process.execPath, [main], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`master exited: ${stderr}`);
    const ok = await fetch(`${base}/api/v1/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline) throw new Error(`master did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    base,
    stop: () =>
      new Promise((r) => {
        if (proc.exitCode !== null) return r();
        proc.once('exit', r);
        proc.kill('SIGTERM');
      }),
  };
}

/** Docs-only touches on the seeded database: documentation addresses, controller chat widgets. */
async function polish(dir) {
  const { createMasterDatabase } = await import('../packages/master/dist/db/index.js');
  const shared = await import('../packages/shared/dist/index.js');
  const db = createMasterDatabase({ path: join(dir, 'vibemachine.db') });
  const sql = db.sqlite;
  // The seed's private test range (10.0.1.x) reads as a LAN; docs use RFC 5737 192.0.2.x (CLAUDE.md rule 10).
  for (const { name } of sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const col of sql.prepare(`PRAGMA table_info("${name}")`).all()) {
      if (!/TEXT/i.test(col.type)) continue;
      sql
        .prepare(
          `UPDATE "${name}" SET "${col.name}" = replace("${col.name}", '10.0.1.', '192.0.2.') WHERE "${col.name}" LIKE '%10.0.1.%'`,
        )
        .run();
    }
  }
  // Test-only wording of the e2e seed reads oddly in docs: an English project name, a lane without "check the wrap", no
  // open master-down alarm (the seed's never resolves itself).
  sql
    .prepare(
      "UPDATE projects SET name = 'Home budget — utility bills and meters' WHERE slug = 'kvartyrna-bukhhalteriia'",
    )
    .run();
  sql.prepare("UPDATE lanes SET name = 'Devices and transcoding' WHERE name LIKE 'Пристрої%'").run();
  sql
    .prepare(
      "UPDATE tasks SET title = 'Merge the lane B branch into main (workspace)' WHERE title LIKE 'Merge vibem/run-%'",
    )
    .run();
  sql
    .prepare("UPDATE tasks SET acceptance = ?, handoff = ? WHERE title = 'Checkout: apply VAT per country'")
    .run(
      JSON.stringify([
        'The cart shows net, VAT and gross for the shipping country',
        'B2B orders with a valid VAT id are reverse-charged',
        'Rates update without a deploy',
      ]),
      'Done: rates table and the cart lines (commit 4f2c9a1). Left: reverse charge for B2B orders. Verify: pnpm test checkout.',
    );
  sql.prepare("UPDATE inbox_items SET status = 'resolved' WHERE dedup_key = 'master-down'").run();
  // A live dev run with a short, readable transcript (the e2e seed leaves the live Sync Music run empty).
  const { FileTranscriptStore } = await import('../packages/master/dist/transcripts/store.js');
  const { ClaudeCodeAdapter } = await import('../packages/agent-adapters/dist/claude.js');
  const store = new FileTranscriptStore(join(dir, 'transcripts'));
  const adapter = new ClaudeCodeAdapter();
  const append = (runId, raw, startAt) => {
    const first = store.lastSeq(runId) + 1;
    store.append(
      runId,
      raw.map((msg, i) => {
        const line = JSON.stringify(msg);
        return {
          seq: first + i,
          at: new Date(startAt + i * 7_000).toISOString(),
          line,
          events: adapter.parse(line).slice(0, 64),
        };
      }),
    );
  };
  const live = sql
    .prepare(
      "SELECT r.id FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.slug = 'sync-music' AND r.mode = 'dev' AND r.status = 'running'",
    )
    .get();
  if (live) append(live.id, demoTranscript(), Date.now() - 12 * 60_000);
  // The global controller's chat shows three chat widgets (VM-1003, VM-996): a chart, a table and a questions window.
  const session = sql
    .prepare(
      "SELECT r.id, r.project_id FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.slug = 'global-controller' AND r.mode = 'controller' AND r.chat_id IS NULL ORDER BY r.created_at DESC",
    )
    .get();
  if (session) {
    const at = (s) => new Date(Date.now() + s * 1000).toISOString();
    const expires = at(7 * 24 * 3600);
    const add = (kind, spec, s, answered) => {
      const req = db.repos.chatRequests.create({
        project_id: session.project_id,
        run_id: session.id,
        kind,
        spec,
        created_by: `run:${session.id}`,
        expires_at: expires,
        created_at: at(s),
      });
      if (answered) {
        db.repos.chatRequests.resolve(req.id, {
          state: 'answered',
          answer: { shown: true },
          summary: null,
          resolved_by: null,
          delivered_to: null,
        });
      }
    };
    // Its seeded reply is a test fixture ("pineapple"): replace the transcript with a demo answer to the owner's request.
    rmSync(join(dir, 'transcripts', `${session.id.toUpperCase()}.jsonl`), { force: true });
    append(
      session.id,
      [
        assistant([
          {
            type: 'text',
            text: 'A habit tracker fits: last week **46 dev runs** and **24 test runs** finished and the other projects have room. Below: runs per day and the open tasks per project — and one question before I file the first tasks.',
          },
        ]),
      ],
      Date.now() + 50_000,
    );
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    add(
      'chart',
      shared.ChatRequestChartSpec.parse({
        title: 'Runs per day, last week',
        type: 'stacked',
        x: 'day',
        rows: days.map((day, i) => ({ day, dev: [6, 9, 7, 11, 8, 3, 2][i], test: [3, 4, 4, 6, 5, 1, 1][i] })),
      }),
      60,
      true,
    );
    add(
      'table',
      shared.ChatRequestTableSpec.parse({
        title: 'Open tasks by project',
        columns: [
          { key: 'project', label: 'Project' },
          { key: 'ready', label: 'Ready', format: 'number' },
          { key: 'progress', label: 'In progress', format: 'number' },
          { key: 'review', label: 'In review', format: 'number' },
        ],
        rows: [
          { project: 'Shop', ready: 4, progress: 2, review: 1 },
          { project: 'Sync Music', ready: 7, progress: 3, review: 2 },
          { project: 'Habit tracker', ready: 5, progress: 0, review: 0 },
        ],
      }),
      61,
      true,
    );
    add(
      'questions',
      shared.ChatRequestQuestionsSpec.parse({
        title: 'Habit tracker: first plan',
        text: 'One decision before I file the first tasks.',
        questions: [
          {
            id: 'platform',
            question: 'Where should the app run first?',
            options: [{ value: 'pwa', description: 'installable web app, reminders through web push' }, 'android'],
            recommended: 'pwa',
            other: false,
          },
        ],
      }),
      62,
      false,
    );
  }
  sql.close();
}

/**
 * The seeded node never connects: the master's sweep turns it `unreachable` a minute after its last heartbeat. Keep the
 * stored heartbeat fresh (and the node ready) while the shots are taken; returns the stop function.
 */
async function heartbeatPump(dir) {
  const { createMasterDatabase } = await import('../packages/master/dist/db/index.js');
  const { sqlite } = createMasterDatabase({ path: join(dir, 'vibemachine.db') });
  const beat = sqlite.prepare(
    "UPDATE nodes SET status = 'ready', last_heartbeat = json_set(last_heartbeat, '$.at', ?) WHERE last_heartbeat IS NOT NULL AND status IN ('ready', 'unreachable')",
  );
  const tick = () => beat.run(new Date().toISOString());
  tick();
  const timer = setInterval(tick, 5_000);
  return () => {
    clearInterval(timer);
    sqlite.close();
  };
}

let msgSeq = 0;
/** A Claude Code stream-json assistant message. */
function assistant(content) {
  msgSeq++;
  return {
    type: 'assistant',
    message: {
      id: `msg_docs${msgSeq}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content,
      usage: {
        input_tokens: 1200,
        output_tokens: 180,
        cache_read_input_tokens: 24_000,
        cache_creation_input_tokens: 0,
      },
    },
  };
}
function tool(id, name, input) {
  return assistant([{ type: 'tool_use', id: `toolu_docs_${id}`, name, input }]);
}
function result(id, content, isError = false) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `toolu_docs_${id}`, content, is_error: isError }],
    },
  };
}

/** SM-1 "Playlist sync: resume after network loss" as a dev run tells it. */
function demoTranscript() {
  return [
    assistant([
      {
        type: 'text',
        text: 'Starting **SM-1**: a sync that loses the network should resume where it stopped instead of uploading the whole playlist again. Reading the sync engine first.',
      },
    ]),
    tool('1', 'Bash', { command: 'vibem task show SM-1', description: 'Read the task and its acceptance' }),
    result(
      '1',
      'SM-1 Playlist sync: resume after network loss\nstatus: in_progress · priority 1 · lane A\nacceptance:\n  - an interrupted sync resumes from the last confirmed track\n  - no track is uploaded twice',
    ),
    tool('2', 'Read', { file_path: '/workspace/src/sync/engine.ts' }),
    result(
      '2',
      "1\timport { uploadTrack } from './upload.js';\n2\t\n3\texport async function syncPlaylist(p: Playlist, remote: Remote) {\n4\t  for (const track of p.tracks) await uploadTrack(remote, track);\n5\t}",
    ),
    assistant([
      {
        type: 'text',
        text: 'The loop has no checkpoint. I will store the last confirmed track per playlist and skip what the remote already has.',
      },
    ]),
    tool('3', 'Edit', {
      file_path: '/workspace/src/sync/engine.ts',
      old_string: '  for (const track of p.tracks) await uploadTrack(remote, track);',
      new_string:
        '  const done = await checkpoints.load(p.id);\n  for (const track of p.tracks.slice(done)) {\n    await uploadTrack(remote, track);\n    await checkpoints.save(p.id, p.tracks.indexOf(track) + 1);\n  }',
    }),
    result('3', 'The file /workspace/src/sync/engine.ts has been updated.'),
    tool('4', 'Bash', { command: 'pnpm vitest run src/sync', description: 'Run the sync tests' }),
    result(
      '4',
      ' ✓ src/sync/engine.test.ts (9 tests) 412ms\n ✓ src/sync/checkpoints.test.ts (4 tests) 38ms\n\n Test Files  2 passed (2)\n      Tests  13 passed (13)',
    ),
    tool('5', 'Bash', {
      command: 'git commit -am "feat(sync): resume after network loss (SM-1)"',
      description: 'Commit the change',
    }),
    result(
      '5',
      '[vibem/run-sm1 4f2c9a1] feat(sync): resume after network loss (SM-1)\n 3 files changed, 64 insertions(+), 3 deletions(-)',
    ),
    assistant([
      {
        type: 'text',
        text: 'Resume works and the tests pass. Next: a test that cuts the connection in the middle of an upload.',
      },
    ]),
  ];
}

/** The controller chat opens at its newest message (the widgets); wait for them to render. */
async function toChatEnd(page) {
  const cards = page.getByTestId('chat-request');
  await cards
    .last()
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
}

async function main() {
  const { chromium } = createRequire(join(root, 'package.json'))('@playwright/test');
  const screens = only.length ? SCREENS.filter((s) => only.includes(s.name)) : SCREENS;
  const browser = await chromium.launch({ executablePath: chromiumPath(), args: ['--disable-gpu'] });
  const tmp = mkdtempSync(join(tmpdir(), 'vibem-docs-shots-'));
  const masters = [];
  const written = [];
  try {
    const dir = join(tmp, 'demo');
    const seed = spawnSync(process.execPath, [join(root, 'scripts/seed-ui.mjs'), dir], { encoding: 'utf8' });
    if (seed.status !== 0) throw new Error(`seed failed: ${seed.stderr}`);
    await polish(dir);
    const demo = await startMaster(dir, { VIBEM_SCHEDULER: '' });
    masters.push(demo);
    // After the start-up (its migrations): a write meanwhile makes them fail with SQLITE_BUSY_SNAPSHOT.
    const stopPump = await heartbeatPump(dir);
    masters.unshift({ stop: async () => stopPump() });
    const login = await fetch(`${demo.base}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (!login.ok) throw new Error(`login failed: ${login.status}`);
    const cookies = login.headers.getSetCookie().map((c) => {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      return { name: pair.slice(0, i), value: pair.slice(i + 1), url: demo.base };
    });
    const auth = { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
    const get = async (path) => (await fetch(`${demo.base}/api/v1${path}`, { headers: auth })).json();
    const list = (v) => (Array.isArray(v) ? v : (v.items ?? v.data ?? []));
    const music = list(await get('/projects')).find((p) => p.slug === 'sync-music');
    const runs = list(await get(`/runs?project=${music.id}`));
    const run = runs.find((r) => r.mode === 'dev' && r.status === 'running') ?? runs.find((r) => r.mode === 'dev');
    const shop = list(await get('/projects')).find((p) => p.slug === 'shop');
    const tasks = list(await get(`/projects/${shop.id}/tasks`));
    const task = tasks.find((t) => t.status === 'in_progress') ?? tasks[0];
    const fill = (path) => path.replace('{run}', run?.id ?? '').replace('{task}', task?.key ?? '');

    let setup = null;
    mkdirSync(out, { recursive: true });
    for (const s of screens) {
      let base = demo.base;
      if (s.setup) {
        setup ??= await startMaster(join(tmp, 'empty'), { VIBEM_SETUP_CODE: SETUP_CODE, VIBEM_TRUSTED_CIDRS: '' });
        if (!masters.includes(setup)) masters.push(setup);
        base = setup.base;
      }
      for (const [width, viewport] of Object.entries(VIEWPORTS)) {
        if (s.phone === false && width === 'phone') continue;
        for (const scheme of s.light ? ['dark', 'light'] : ['dark']) {
          const ctx = await browser.newContext({
            ...viewport,
            viewport: { width: viewport.width, height: s.height?.[width] ?? viewport.height },
            colorScheme: scheme,
            reducedMotion: 'reduce',
            timezoneId: 'UTC',
            locale: 'en-US',
          });
          if (!s.setup) await ctx.addCookies(cookies);
          const page = await ctx.newPage();
          await page.goto(`${base}${fill(s.path)}`);
          await settle(page);
          if (s.setup) {
            await page.getByRole('textbox', { name: 'Setup code' }).fill(SETUP_CODE);
            await page.getByLabel('Password', { exact: true }).fill('correct horse battery staple');
            await page.getByLabel('Repeat password').fill('correct horse battery staple');
            const ui = page.getByRole('textbox', { name: /Address of this UI/ });
            if (await ui.count()) await ui.fill('https://vibemachine.example.com');
            await page.evaluate(() => document.activeElement?.blur());
            await page.evaluate(() => window.scrollTo(0, 0));
          }
          await s.prepare?.(page);
          await page.addStyleTag({ content: '*{caret-color:transparent!important}' });
          await settle(page);
          const file = join(out, `${s.name}-${width}${scheme === 'light' ? '-light' : ''}.png`);
          await page.screenshot({ path: file });
          written.push(file);
          console.log(`${file.replace(`${root}/`, '')}  ${Math.round(statSync(file).size / 1024)} KB`);
          await ctx.close();
        }
      }
    }
    if (!only.length) {
      // A full run owns the directory: PNGs the set no longer makes are outdated.
      for (const f of readdirSync(out)) {
        if (f.endsWith('.png') && !written.includes(join(out, f))) {
          rmSync(join(out, f));
          console.log(`removed ${f}`);
        }
      }
    }
    writeFileSync(join(tmp, 'done'), '');
  } finally {
    await browser.close();
    for (const m of masters) await m.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
