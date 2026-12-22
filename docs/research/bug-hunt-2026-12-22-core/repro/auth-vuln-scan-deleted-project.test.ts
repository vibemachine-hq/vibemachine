/**
 * VM-2222: `queueVulnScans` leaves out archived projects only. A project in the trash (status `deleted`) is still
 * fetched and scanned every day or week, and its findings become bug tasks in it or notices the owner cannot place.
 * Expected: SPEC §4.1: a project in the trash is "hidden, frozen, no runs" until it is restored or purged; the
 * code leaves out archived projects for the same reason.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/service.js';
import { queueVulnScans } from '../../../../packages/master/src/security/vuln-scan.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-12-22T08:00:00Z');
let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
  db.repos.config.put({ security: { vuln_scan: 'daily' } } as never);
});
afterEach(() => db.close());

function scansOf(status: 'active' | 'archived' | 'deleted'): number {
  const p = db.repos.projects.create({ slug: `p-${status}`, name: status });
  db.repos.repos.create({ project_id: p.id, name: 'app', remote: 'https://git.example.com/o/app.git' } as never);
  db.repos.projects.update(p.id, { status } as never);
  const jobs = new JobService({ db } as never);
  return queueVulnScans({ repos: db.repos, jobs }, NOW).length;
}

it('control: an active project is scanned, an archived one is not', () => {
  expect(scansOf('active')).toBe(1);
  expect(scansOf('archived')).toBe(0);
});
it('a project in the trash is not scanned', () => {
  expect(scansOf('deleted')).toBe(0);
});
