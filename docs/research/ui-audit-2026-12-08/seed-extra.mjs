// UI audit round 3 (VM-1222): pipelines and integrations on a seeded throwaway master through the real API, so the
// Pipelines and Integrations pages have rows, runs and error states. HTTP steps call the master's own health endpoint
// (no outside call); integrations point at unresolvable example.com hosts (their tests fail: the error state).
// Not product code: a research tool kept in git.
//
//   node docs/research/ui-audit-2026-12-08/seed-extra.mjs <base-url> <password>
const [base, password] = process.argv.slice(2);
let cookie = '';
async function call(method, path, body) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie, origin: base },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: text };
  }
}
const out = {};
const log = (k, r) => (out[k] = r.status < 300 ? `${r.status} ${r.json?.id ?? ''}` : `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
if ((await call('POST', '/auth/login', { password })).status >= 300) throw new Error('login');
const health = `${base}/api/v1/health`;

const pipelines = [
  [
    'ok',
    `name: smoke-health\ndescription: Checks the master's health endpoint twice\ntriggers: [{ type: manual }, { type: task, to: verified }]\nsteps:\n  - name: health\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n  - name: health-again\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n`,
    'shop',
  ],
  [
    'fail',
    `name: deploy-web-production-eu-west-with-a-long-name\ndescription: Expects a teapot and fails on the second step; rollback runs\ntriggers: [{ type: manual }, { type: schedule, cron: '0 3 * * *' }]\nsteps:\n  - name: build\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n  - name: deploy\n    target: { http: { method: GET, url: '${health}', expect_status: [418] } }\n    on_failure: rollback\nrollback_steps:\n  - name: undo\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n`,
    'shop',
  ],
  [
    'approval',
    `name: release\ndescription: Needs the owner's approval\napproval: true\ntriggers: [{ type: manual }]\nsteps:\n  - name: tag\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n`,
    'shop',
  ],
  [
    'global',
    `name: nightly-health\ndescription: Global pipeline\ntriggers: [{ type: manual }]\nsteps:\n  - name: health\n    target: { http: { method: GET, url: '${health}', expect_status: [200] } }\n`,
    null,
  ],
];
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
for (const [k, yaml, project] of pipelines) {
  if (only && !only.test(`pipeline-${k}`)) continue;
  const r = await call('POST', '/pipelines', project ? { project, yaml } : { yaml });
  log(`pipeline-${k}`, r);
  if (r.status === 201) {
    const q = project ? `?project=${project}` : '';
    log(`pipeline-${k}-run`, await call('POST', `/pipelines/${r.json.id}/run${q}`, {}));
    if (k === 'ok') log(`pipeline-${k}-run2`, await call('POST', `/pipelines/${r.json.id}/run${q}`, {}));
  }
}

const integrations = [
  { name: 'gitea-home', provider: 'gitea', url: 'https://gitea.example.com', auth: { method: 'token', secret: { value: 'audit-dummy-token-0123456789' } } },
  { name: 'ntfy-phone', provider: 'ntfy', url: 'https://ntfy.example.com/vibem-audit', auth: { method: 'token', secret: { value: 'audit-dummy-token-ntfy' } } },
  { name: 'ghcr', provider: 'ghcr', auth: { method: 'token', secret: { value: 'audit-dummy-token-ghcr' } } },
  { name: 'registry-home', provider: 'oci', url: 'https://registry.example.com', auth: { method: 'basic', username: 'audit', secret: { value: 'audit-dummy-pass' } } },
  { name: 'openrouter-key', provider: 'openrouter', auth: { method: 'token', secret: { value: 'audit-dummy-openai' } } },
  { name: 'vault-home', provider: 'vault', url: 'https://vault.example.com', auth: { method: 'token', secret: { value: 'audit-dummy-vault' } } },
  { name: 'plane-tracker', provider: 'plane', url: 'https://plane.example.com', auth: { method: 'token', secret: { value: 'audit-dummy-linear' } } },
  { name: 'portainer-lab', provider: 'portainer', url: 'https://portainer.example.com', auth: { method: 'token', secret: { value: 'audit-dummy-portainer' } } },
];
for (const i of integrations) if (!only || only.test(`integration-${i.name}`)) log(`integration-${i.name}`, await call('POST', '/integrations', i));
console.log(JSON.stringify(out, null, 1));
