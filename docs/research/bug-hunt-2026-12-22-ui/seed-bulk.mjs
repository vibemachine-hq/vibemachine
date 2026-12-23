#!/usr/bin/env node
// UI bug hunt VM-2223: many items and long, non-Latin text, added to a master database already seeded with
// scripts/seed-ui.mjs. Research tool, not product code. Throwaway data dirs only (start-master.sh … bulk).
//
//   node docs/research/bug-hunt-2026-12-22-ui/seed-bulk.mjs <data-dir>
// Adds a project `bulk` (a mixed-script name) with 160 tasks (every status, type and priority; Cyrillic, CJK, Arabic,
// emoji and 300-character titles), 6 milestones, 180 ended runs (every mode and end status) with usage, 120 inbox
// items (project and global) and 120 memory entries.
import { join, resolve } from 'node:path';
import { createMasterDatabase } from '../../../packages/master/dist/db/index.js';

const dir = process.argv[2];
const db = createMasterDatabase({ path: join(resolve(dir), 'vibemachine.db') });
const r = db.repos;
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
const pick = (arr, i) => arr[i % arr.length];

const node = r.nodes.getByName('pi5-master');
const account = r.accounts.list().find((a) => a.provider === 'claude') ?? r.accounts.list()[0];
const bulk = r.projects.create({ slug: 'bulk', name: 'Bulk — масові дані 批量数据 🚚' });

const LONG =
  'Checkout: when a customer switches the shipping country after applying a voucher, recompute VAT, the voucher ' +
  'cap, the free-shipping threshold and the currency rounding, and show every changed line in the cart summary ' +
  'with a short explanation of why it changed, also for B2B orders with reverse charge';
const WORD = 'Unbroken_identifier_without_spaces_' + 'x'.repeat(90);
const TITLES = [
  'Fix the cart total after a voucher',
  'Імпорт показників лічильників з фото та перевірка аномалій у квитанціях',
  '修复购物车在切换语言后显示错误的价格和运费',
  'إصلاح عرض الأسعار في سلة التسوق عند تغيير البلد',
  'Emoji in product names 🛒🎁🔥 break the search index',
  'Add a search facet for the brand',
  'Speed up the product list (p95 > 800 ms)',
  'Translate the invoice footer — ünïcödé ✓',
];
const STATUSES = ['backlog', 'ready', 'in_progress', 'review', 'verified', 'done', 'blocked', 'waiting', 'cancelled'];
const TYPES = ['feature', 'bug', 'chore', 'research', 'design', 'test'];
const LABELS = [['ui'], ['api', 'db'], ['checkout', 'vat', 'b2b'], ['дуже-довга-мітка-українською'], [], ['性能']];

const ms = [];
for (let i = 1; i <= 5; i++)
  ms.push(r.milestones.create({ project_id: bulk.id, title: `Release ${i}: ${pick(['payments', 'search', 'каталог', '账户'], i)}` }));
ms.push(r.milestones.create({ project_id: bulk.id, title: LONG.slice(0, 150) }));

const tasks = [];
for (let i = 0; i < 160; i++) {
  const title =
    i === 0 ? LONG : i === 1 ? WORD : `${pick(TITLES, i)} #${i}`;
  tasks.push(
    r.tasks.create({
      project_id: bulk.id,
      title,
      description: i < 4 ? `${LONG}\n\n${WORD}\n\n${TITLES.join('\n')}` : undefined,
      status: pick(STATUSES, i),
      priority: (i % 4) + 1,
      labels: i < 2 ? ['checkout', 'vat', 'b2b', 'дуже-довга-мітка-українською', '性能'] : pick(LABELS, i),
      milestone_id: pick(ms, i).id,
      type: pick(TYPES, i),
    }),
  );
}

const MODES = ['dev', 'test', 'research', 'merge', 'chat', 'design'];
const RSTAT = ['succeeded', 'failed', 'stopped', 'lost', 'succeeded', 'limited', 'yielded'];
for (let i = 0; i < 180; i++) {
  const mode = pick(MODES, i);
  const run = r.runs.create({
    project_id: bulk.id,
    mode,
    provider: i % 5 === 0 ? 'codex' : 'claude',
    model: i % 5 === 0 ? 'gpt-5-codex' : 'claude-sonnet-5-5',
    effort: 'medium',
    status: pick(RSTAT, i),
    node_id: node.id,
    account_id: account?.id ?? null,
    task_ids: ['dev', 'test', 'research', 'design'].includes(mode) ? [tasks[i % tasks.length].id] : [],
  });
  const started = 30 + i * 23;
  const cost = (i % 13) / 7;
  r.runs.update(run.id, {
    started_at: iso(started),
    ended_at: iso(started - 5 - (i % 40)),
    reason: i % 7 === 1 ? `exit code 1: ${LONG}` : undefined,
    usage: { input: 1000 * i, output: 200 * i, cache_read: 3000 * i, cache_write: 0, cost_usd: cost },
  });
  r.usage.add({
    at: iso(Math.max(1, started - 4)),
    project_id: bulk.id,
    run_id: run.id,
    account_id: account?.id ?? null,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    input: 1000 * i,
    output: 200 * i,
    cache_read: 3000 * i,
    cache_write: 0,
    reasoning: 0,
    requests: 5,
    cost_usd: cost,
  });
}

for (let i = 0; i < 120; i++) {
  const long = i % 20 === 0;
  r.inbox.create({
    project_id: i % 4 === 0 ? null : bulk.id,
    type: pick(['question', 'decision', 'blocked', 'question'], i),
    title: long ? LONG : `${pick(['Which tax table wins?', 'Який формат дати в рахунку?', '发票使用哪种日期格式？', 'Flaky checkout test'], i)} (${i})`,
    context: long ? `${LONG}\n${WORD}` : 'Context line.',
    options: long
      ? [
          { key: 'a', label: LONG.slice(0, 140) },
          { key: 'b', label: WORD.slice(0, 100) },
        ]
      : [
          { key: 'a', label: 'Yes' },
          { key: 'b', label: 'No' },
        ],
    default_option: 'a',
    urgency: pick(['normal', 'normal', 'urgent', 'low'], i),
    blocking: i % 9 === 0,
    task_ids: [tasks[i % tasks.length].id],
    run_id: null,
    created_by: 'controller:bulk',
  });
}

for (let i = 0; i < 120; i++) {
  const long = i % 30 === 0;
  r.memory.create({
    project_id: bulk.id,
    kind: pick(['fact', 'decision', 'run_summary', 'note'], i),
    title: long ? LONG : `${pick(['Tax tables live in tax/', 'Ніколи не мокати платіжний шлюз', '运行摘要', 'Run summary'], i)} ${i}`,
    body: long ? `${LONG}\n\n${WORD}` : 'Body.',
    tags: long ? ['checkout', WORD.slice(0, 50)] : pick([['a'], ['b', 'c'], []], i),
    source: 'system',
  });
}
console.log('bulk seed done');
