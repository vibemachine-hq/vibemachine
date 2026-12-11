#!/usr/bin/env node
// VM-1598 design tool: after `scripts/seed-ui.mjs` and VM-1426's `seed-big.mjs`, reopens the newest inbox items of
// the big project so its "Needs you" count, the global Inbox and the board badges look like a working day
// (the exports hold only answered/resolved items). Uses the built master (`pnpm build` first).
//
//   node scripts/seed-ui.mjs <dir> && node docs/design/proposals/VM-1426/tools/seed-big.mjs <dir> <export-dir> \
//     && node docs/design/proposals/VM-1598/tools/seed-phone.mjs <dir>
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { createMasterDatabase } = await import(join(root, 'packages/master/dist/db/index.js'));
const dir = process.argv[2];
if (!dir) {
  console.error('usage: seed-phone.mjs <data-dir>');
  process.exit(2);
}
const db = createMasterDatabase({ path: join(resolve(dir), 'vibemachine.db') });
const r = db.repos;
const project = r.projects.list().find((p) => p.slug === 'vibe-machine');
const items = r.inbox.list({ project_id: project.id }).filter((i) => (i.options ?? []).length > 0);
let n = 0;
for (const i of items.slice(0, 6)) {
  r.inbox.update(i.id, { status: 'open', answer: null });
  n++;
}
console.log(`vibe-machine: ${n} inbox items reopened`);
