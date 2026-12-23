// UI looks audit VM-2224: answers of a node with Docker (containers, images, volumes, the live monitor of a run) for take.mjs. Research tooling.
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const ct = (n, o = {}) => ({ id: `c${n}`.padEnd(64, 'a1b2'), name: `vibem-run-${n}`, image: 'ghcr.io/vibemachine-hq/vibemachine-run:0.5.4', state: 'running', status: 'Up 42 minutes', created_at: ago(42 + n), ports: [], labels: { 'vibem.managed': 'true' }, managed: true, project_id: o.project ?? null, kind: 'run', run_id: null, orphan: null, ...o });
const port = (a, b) => ({ private: a, public: b, ip: b ? '0.0.0.0' : null, type: 'tcp' });
export const containers = (project, node) => {
  const at = (x) => ({ project_id: project, ...x, node_id: node.id, node_name: node.name });
  return {
    containers: [
      at(ct(1, { name: 'vibem-run-01magbch10nrdkrwp71m9j3mbx', status: 'Up 42 minutes (healthy)' })),
      at(ct(2, { name: 'vibem-controller-looks-files', kind: 'controller', status: 'Up 3 days' })),
      at(ct(3, { name: 'looks-files-e2e-postgres-with-a-long-service-name-1', kind: 'test_stack', image: 'registry.example.com/team/platform/postgres-with-extensions:16.4-bookworm', ports: [port(5432, 55432), port(9187, null)] })),
      at(ct(4, { name: 'looks-files-e2e-web-1', kind: 'test_stack', image: 'node:22-bookworm-slim', ports: [port(3000, 3105), port(3001, 3106), port(9229, null)] })),
      at(ct(5, { name: 'looks-files-e2e-seed-1', kind: 'test_stack', image: 'node:22-bookworm-slim', state: 'exited', status: 'Exited (1) 12 minutes ago' })),
      at(ct(6, { name: 'vibem-browser-01mafwpg57hgw893x8nkp9aaaa', kind: 'browser', image: 'mcr.microsoft.com/playwright:v1.64.1' })),
      at(ct(7, { name: 'vibem-run-01mafwpg57hgw893x8nkp9zzzz', status: 'Up 5 hours', orphan: { reason: 'run_ended', since: ago(4), stop_at: ago(-6), stopped_at: null, stop_error: null } })),
    ],
    images: [
      at({ id: `sha256:${'1f'.repeat(32)}`, tags: ['vibem-proj-looks-files:2026-12-23-0211'], size_bytes: 3.1e9, created_at: ago(300), containers: 2, managed: true, kind: 'project_image', labels: {} }),
      at({ id: `sha256:${'2e'.repeat(32)}`, tags: ['vibem-proj-looks-files:2026-12-20-1802'], size_bytes: 2.9e9, created_at: ago(4300), containers: 0, managed: true, kind: 'project_image', labels: {} }),
      at({ id: `sha256:${'3d'.repeat(32)}`, tags: [], size_bytes: 1.2e9, created_at: ago(9000), containers: 0, managed: true, kind: 'project_image', labels: {} }),
    ],
    volumes: [
      at({ name: 'vibem-cache-looks-files-node-modules', driver: 'local', created_at: ago(9000), size_bytes: 1.4e9, containers: 1, managed: true, kind: 'cache', labels: {} }),
      at({ name: 'looks-files-e2e_pgdata', driver: 'local', created_at: ago(40), size_bytes: 6.1e7, containers: 1, managed: true, kind: 'test_stack', labels: {} }),
    ],
  };
};
export const monitor = (run, node) => {
  const proc = (pid, ppid, cmd, cpu, mb, background = false) => ({ pid, ppid, state: 'S', cpu_pct: cpu, rss_mb: mb, elapsed_s: 60 * pid, cmd, background });
  return {
    run_id: run, collected_at: ago(0), node_id: node.id, node_name: node.name, status: 'running', error: null,
    container: { id: 'c1', name: `vibem-run-${run.toLowerCase()}`, state: 'running', memory_mb: 3710, memory_limit_mb: 4096, cpu_pct: 143, pids: 212 },
    processes: [proc(1, 0, 'tini -- claude', 0, 2), proc(7, 1, 'claude -p --input-format stream-json --output-format stream-json --verbose --model claude-opus-5-6', 12.4, 412), proc(30, 7, 'node /vibem/cache/pnpm/store/v10/vitest/node_modules/.bin/vitest run packages/web/src/pages --reporter=dot', 98, 1830), proc(31, 30, 'node (vitest 1)', 31, 610), proc(44, 1, 'pnpm dev --port 5173 --host 0.0.0.0', 2.1, 210, true)],
    ports: [{ port: 5173, address: '0.0.0.0', pid: 44 }, { port: 9229, address: '127.0.0.1', pid: 7 }],
    children: [{ id: 'k1', name: 'looks-files-e2e-postgres-with-a-long-service-name-1', image: 'postgres:16', state: 'running', kind: 'test_stack' }, { id: 'k2', name: 'looks-files-e2e-seed-1', image: 'node:22', state: 'exited', kind: 'test_stack' }],
    agent: { last_tool: { name: 'Bash', at: ago(1) }, subagent_calls: 2, last_event_at: ago(0), background: [], wake: null, waiting: false },
    previews: [{ port: 5173, path: '/preview-open/x/5173', mode: 'origin' }],
  };
};
