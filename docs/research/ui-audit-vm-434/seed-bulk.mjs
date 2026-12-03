#!/usr/bin/env node
// UI audit VM-434: adds very long lists and very long free text to a master database already seeded with
// scripts/seed-ui.mjs. Research tool, not product code. Throwaway data dirs only.
//
//   node docs/research/ui-audit-vm-434/seed-bulk.mjs <data-dir>
// Adds to project `shop`: 420 tasks (every status, labels incl. very long ones, 9 milestones), 320 runs, 260 inbox
// items (project + global), 320 memory entries, a repo with a 300-char remote URL; a second node with a 63-char name;
// an account with a long name; a project with a 160-char unbroken name.
import { join, resolve } from 'node:path';
import { createMasterDatabase } from '../../../packages/master/dist/db/index.js';

const dir = process.argv[2];
const db = createMasterDatabase({ path: join(resolve(dir), 'vibemachine.db') });
const r = db.repos;
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
const pick = (arr, i) => arr[i % arr.length];

const shop = r.projects.getBySlug('shop');
const node = r.nodes.getByName('pi5-master');
const account = r.accounts.list().find?.((a) => a.provider === 'claude') ?? r.accounts.list()[0];

const WORD = 'Supercalifragilisticexpialidocious_unbroken_identifier_' + 'x'.repeat(140);
const LONGTITLE =
  'Checkout: when a customer switches the shipping country after applying a voucher, recompute VAT, the voucher ' +
  'cap, the free-shipping threshold and the currency rounding, and show every changed line in the cart summary ' +
  'with a short explanation of why it changed, also for B2B orders with reverse charge and for split shipments ' +
  'that leave from two warehouses in different countries on different days';
const LONGURL =
  'https://gitea.example.com/organisation-with-a-long-name/' + 'very-long-repository-name-'.repeat(8) + 'end.git';

// Milestones, one with a very long title.
const ms = [];
for (let i = 1; i <= 8; i++)
  ms.push(r.milestones.create({ project_id: shop.id, title: `Release ${i}: ${pick(['payments', 'search', 'catalogue', 'accounts'], i)}` }));
ms.push(r.milestones.create({ project_id: shop.id, title: LONGTITLE.slice(0, 180) }));

const STATUSES = ['backlog', 'ready', 'in_progress', 'review', 'done', 'blocked', 'cancelled'];
const LABELS = [['ui'], ['api', 'db'], ['checkout', 'vat', 'b2b', 'reverse-charge', 'eu'], ['a-very-long-label-name-that-keeps-going-and-going-for-the-layout'], []];
const tasks = [];
for (let i = 0; i < 420; i++) {
  const t = r.tasks.create({
    project_id: shop.id,
    title:
      i === 0 ? LONGTITLE : i === 1 ? WORD : i === 2 ? `See ${LONGURL}` : `Bulk task ${i}: ${pick(['fix the cart total', 'add a search facet', 'translate the invoice footer', 'speed up the product list', 'refactor the payment adapter'], i)}`,
    description: i < 3 ? `${LONGTITLE}\n\n${LONGURL}\n\n${WORD}` : undefined,
    status: pick(STATUSES, i),
    priority: (i % 4) + 1,
    labels: i < 3 ? [...LABELS[2], LABELS[3][0], WORD.slice(0, 80)] : pick(LABELS, i),
    milestone_id: pick(ms, i).id,
    type: pick(['feature', 'bug', 'chore', 'research'], i),
  });
  tasks.push(t);
}

// Runs: every mode and status, most ended.
const MODES = ['dev', 'test', 'research', 'merge', 'controller', 'chat'];
const RSTAT = ['succeeded', 'failed', 'stopped', 'lost', 'succeeded', 'succeeded', 'limited'];
for (let i = 0; i < 320; i++) {
  const mode = pick(MODES, i);
  const run = r.runs.create({
    project_id: shop.id,
    mode,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    status: pick(RSTAT, i),
    node_id: node.id,
    account_id: account?.id ?? null,
    task_ids: ['dev', 'test', 'research'].includes(mode) ? [tasks[i % tasks.length].id] : [],
  });
  const started = 60 + i * 37;
  r.runs.update(run.id, {
    started_at: iso(started),
    ended_at: iso(started - 15 - (i % 50)),
    usage: { input: 1000 * i, output: 200 * i, cache_read: 3000 * i, cache_write: 0, cost_usd: i / 50 },
  });
}

// Inbox: project and global, several kinds, some with very long titles/options.
for (let i = 0; i < 260; i++) {
  const long = i % 25 === 0;
  r.inbox.create({
    project_id: i % 3 === 0 ? null : shop.id,
    type: pick(['question', 'decision', 'blocked', 'info'], i),
    title: long ? LONGTITLE : `Bulk inbox item ${i}: ${pick(['which tax table wins?', 'merge conflict in cart.ts', 'flaky checkout test', 'weekly summary'], i)}`,
    context: long ? `${LONGTITLE}\n${LONGURL}\n${WORD}` : 'Context line.',
    options: long
      ? [
          { key: 'a', label: LONGTITLE.slice(0, 160) },
          { key: 'b', label: WORD.slice(0, 120) },
        ]
      : [
          { key: 'a', label: 'Yes' },
          { key: 'b', label: 'No' },
        ],
    default_option: 'a',
    urgency: pick(['normal', 'normal', 'urgent', 'low'], i),
    blocking: i % 7 === 0,
    task_ids: [tasks[i % tasks.length].id],
    run_id: null,
    created_by: 'controller:bulk',
  });
}

// Memory.
for (let i = 0; i < 320; i++) {
  const long = i % 40 === 0;
  r.memory.create({
    project_id: shop.id,
    kind: pick(['fact', 'decision', 'run_summary', 'note'], i),
    title: long ? LONGTITLE : `Bulk memory ${i}: ${pick(['tax tables live in tax/', 'never mock the payment gateway', 'run summary'], i)}`,
    body: long ? `${LONGTITLE}\n\n${LONGURL}\n\n${WORD}` : 'Body.',
    tags: long ? ['checkout', WORD.slice(0, 60), 'a-very-long-tag-name-for-the-layout-check'] : pick([['a'], ['b', 'c'], []], i),
    source: 'system',
  });
}

// Long names: repo URL, node, account, project.
try {
  r.repos.create({ project_id: shop.id, name: 'very-long-repository-name-for-the-layout-check-of-tables', role: 'reference', remote: LONGURL });
} catch (e) {
  console.error('repo', String(e));
}
r.nodes.create({ name: 'build-server-in-the-basement-next-to-the-washing-machine-0123', arch: 'amd64', vibem_version: '0.4.0' });
try {
  r.accounts.create({ name: 'claude-max-shared-family-account-with-a-long-descriptive-name', provider: 'claude', kind: 'subscription' });
} catch (e) {
  console.error('account', String(e));
}
r.projects.create({ slug: 'unbroken-name', name: WORD.slice(0, 160) });
console.log('bulk seed done');
