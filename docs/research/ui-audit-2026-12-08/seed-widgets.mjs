// UI audit round 3 (VM-1222): put one chat request of every widget kind into a controller session and a project chat
// of a seeded throwaway master, through the real API (POST /runs/:id/chat-requests as the owner), and answer a few so
// the answered / rejected / cancelled states show too. Not product code: a research tool kept in git.
//
//   node docs/research/ui-audit-2026-12-08/seed-widgets.mjs <base-url> <password>
//
// Prints a JSON map {session: run id, requests: {kind/state: request id}} for the screenshot pass.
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
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}
const login = await call('POST', '/auth/login', { password });
if (login.status >= 300) throw new Error(`login ${login.status}`);

const runs = (await call('GET', '/runs?limit=200')).json.items ?? [];
const projects = (await call('GET', '/projects?limit=50')).json.items ?? [];
const slug = Object.fromEntries(projects.map((p) => [p.id, p.slug]));
const active = (r) => !['succeeded', 'failed', 'stopped', 'lost', 'cancelled'].includes(r.status);
const isCtl = (r) => (r.kind ?? r.mode) === 'controller';
const isChat = (r) => (r.kind ?? r.mode) === 'chat';
const targets = [
  ['shop-controller', runs.find((r) => isCtl(r) && slug[r.project_id] === 'shop' && active(r))],
  ['global-controller', runs.find((r) => isCtl(r) && !slug[r.project_id] && active(r)) ?? runs.find((r) => isCtl(r) && !slug[r.project_id])],
  ['shop-chat', runs.find((r) => isChat(r) && slug[r.project_id] === 'shop' && active(r)) ?? runs.find((r) => isChat(r) && slug[r.project_id] === 'shop')],
];
const nodes = (await call('GET', '/nodes?limit=10')).json.items ?? [];
const someRun = runs.find((r) => slug[r.project_id] === 'shop' && !isCtl(r) && !isChat(r));
const long = 'checkout-service-production-eu-west-1-blue-green-deployment-with-a-very-long-unbroken-identifier';

const specs = [
  ['text', { title: 'Which branch should the release be cut from?', text: 'Both are green. **main** has 3 more commits.', placeholder: 'Branch name', options: ['main', 'release/1.4'] }],
  ['secret', { name: 'DEPLOY_SSH_KEY', type: 'ssh_private_key', description: 'SSH key for deploys to `web-1` (192.0.2.20).', public_key_hint: '~/.ssh/authorized_keys of deploy@web-1' }],
  ['questions', {
    title: 'Three choices for the checkout milestone',
    questions: [
      { id: 'q1', question: 'Which payment provider first?', options: [{ value: 'Stripe', description: 'Cards, SEPA; best docs' }, 'Adyen', 'Mollie'], recommended: 'Stripe' },
      { id: 'q2', question: 'Which locales ship in v1?', options: ['en-GB', 'de-DE', 'uk-UA', 'fr-FR', 'pl-PL'], multi: true, recommended: ['en-GB', 'uk-UA'] },
      { id: 'q3', question: `Name of the deployment (long: ${long})`, help: 'Free text is fine.', required: true },
    ],
  }],
  ['form', {
    title: 'Add a deploy target',
    text: 'Where the shop is deployed. The key stays in the vault.',
    fields: [
      { id: 'host', label: 'Host', type: 'text', placeholder: 'web-1.example.com', required: true },
      { id: 'port', label: 'SSH port', type: 'number', default: 22, min: 1, max: 65535, integer: true },
      { id: 'mode', label: 'Mode', type: 'select', options: ['docker compose', 'systemd', 'rsync'] },
      { id: 'blue', label: 'Blue/green', type: 'toggle', default: true },
      { id: 'node', label: 'Build on node', type: 'node' },
      { id: 'repo', label: 'Repository', type: 'repo', project: 'shop' },
      { id: 'secret', label: 'SSH key', type: 'secret' },
      { id: 'notes', label: 'Notes', type: 'text', multiline: true, help: 'Anything the deploy needs to know.' },
      { id: 'file', label: 'Compose file', type: 'file', accept: '.yml,.yaml' },
    ],
    submit_label: 'Save target',
  }],
  ['owner_action', { title: 'Turn on the project scheduler', method: 'PATCH', path: '/projects/shop/config', body: { scheduler: { enabled: true } }, what: 'Lets the scheduler start dev runs on ready tasks of **Shop**.', why: 'Five tasks are ready and nothing picks them up.', risk: 'medium', diff: '- scheduler.enabled: false\n+ scheduler.enabled: true' }],
  ['plan', {
    title: 'Plan for milestone v1.4 checkout',
    text: 'Six tasks; uncheck what you do not want.',
    items: [
      { id: 'a', kind: 'task', title: 'Checkout: Stripe payment intent', details: 'Server side intent + webhook.', fields: [{ key: 'priority', label: 'Priority', value: '1', options: ['1', '2', '3'] }] },
      { id: 'b', kind: 'task', title: `Very long plan item title that goes on and on to see wrapping in the plan card: ${long}` },
      { id: 'c', kind: 'lane', title: 'Lane C: checkout UI', checked: false },
      { id: 'd', kind: 'config', title: 'limits.max_parallel_runs = 3' },
      { id: 'e', kind: 'memory', title: 'Decision: Stripe first' },
      { id: 'f', kind: 'other', title: 'Ask the owner for the Stripe test key' },
    ],
  }],
  ['diff', { title: 'Tighten the dev prompt', target: 'prompt', subject: 'prompt_builder.dev.extra', format: 'markdown', before: 'Run the targeted tests.\nCommit often.', after: 'Run the targeted tests of the files you touched.\nCommit after every meaningful step.\nNever run e2e in dev runs.', risk: 'low' }],
  ['progress', someRun ? { ref: { type: 'run', id: someRun.id }, title: 'Dev run SHO-1', what: 'Watching the run.' } : null],
  ['follow_up', { when: { on: 'time', at: new Date(Date.now() + 36 * 3600e3).toISOString() }, instruction: 'Check whether the nightly test went green and tell me.', title: 'Check the nightly test' }],
  ['follow_up', { when: { on: 'cron', cron: '0 9 * * 1', tz: 'Europe/Kyiv' }, instruction: 'Weekly: summarise what moved.', title: 'Weekly summary' }],
  ['table', {
    title: 'Runs per mode, last 7 days',
    text: 'From the run stats.',
    rows: [
      { mode: 'dev', runs: 41, ok: 0.83, cost: 12.4, tokens: 1830000, time: 5400000 },
      { mode: 'test', runs: 17, ok: 0.71, cost: 4.1, tokens: 520000, time: 2100000 },
      { mode: 'merge', runs: 9, ok: 1, cost: 0.6, tokens: 41000, time: 600000 },
      { mode: `research-${long}`, runs: 2, ok: 0.5, cost: 1.9, tokens: 230000, time: 900000 },
    ],
    columns: [
      { key: 'mode', label: 'Mode' }, { key: 'runs', format: 'number' }, { key: 'ok', label: 'Succeeded', format: 'percent' },
      { key: 'cost', format: 'usd' }, { key: 'tokens', format: 'tokens' }, { key: 'time', label: 'Time', format: 'duration_ms' },
    ],
    sort: { key: 'runs', dir: 'desc' },
  }],
  ['table', { title: 'Account usage (dataset)', dataset: { name: 'account_usage', range: '7d', metric: 'cost' } }],
  ['chart', {
    title: 'Cost per day',
    rows: [1, 2, 3, 4, 5, 6, 7].map((d) => ({ day: `2026-12-0${d}`, dev: 1 + d * 0.7, test: 0.5 + (d % 3), merge: 0.2 })),
    columns: [{ key: 'day', label: 'Day' }, { key: 'dev', format: 'usd' }, { key: 'test', format: 'usd' }, { key: 'merge', format: 'usd' }],
    type: 'stacked', x: 'day', series: ['dev', 'test', 'merge'],
  }],
  ['chart', { title: 'Runs by mode (dataset)', dataset: { name: 'run_stats', group_by: 'mode', range: '7d' }, type: 'bar' }],
  ['chart', nodes[0] ? { title: `Node ${nodes[0].name} CPU and memory`, dataset: { name: 'node_history', node: nodes[0].name, range: '24h', metrics: ['cpu', 'memory'] }, type: 'line' } : null],
  ['login', { flow: 'setup_token', create: { name: 'claude-new' }, title: 'Sign in a new Claude account', what: 'A second subscription for the night runs.' }],
];

const out = {};
for (const [name, run] of targets) {
  if (!run) {
    out[name] = { error: 'no session' };
    continue;
  }
  const made = { session: run.id, project: slug[run.project_id], requests: {}, errors: {} };
  const list = name === 'shop-controller' ? specs : specs.filter(([k]) => ['questions', 'plan', 'table', 'owner_action', 'diff'].includes(k));
  for (const [kind, spec] of list) {
    if (!spec) continue;
    const r = await call('POST', `/runs/${run.id}/chat-requests`, { kind, spec });
    let key = kind;
    for (let i = 2; made.requests[key] || made.errors[key]; i++) key = `${kind}-${i}`;
    if (r.status === 201) made.requests[key] = r.json.id;
    else made.errors[key] = `${r.status} ${JSON.stringify(r.json).slice(0, 300)}`;
  }
  out[name] = made;
}
// Answered / rejected / cancelled states in the Shop controller session: a second request of a few kinds, resolved.
const shop = out['shop-controller'];
if (shop?.session) {
  const resolve = async (kind, spec, answer, cancel) => {
    const r = await call('POST', `/runs/${shop.session}/chat-requests`, { kind, spec });
    if (r.status !== 201) return (shop.errors[`${kind}-resolved`] = `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
    const a = cancel
      ? await call('POST', `/chat-requests/${r.json.id}/cancel`, {})
      : await call('POST', `/chat-requests/${r.json.id}/answer`, { answer });
    shop.requests[`${kind}-${cancel ? 'cancelled' : 'answered'}`] = r.json.id;
    if (a.status >= 300) shop.errors[`${kind}-answer`] = `${a.status} ${JSON.stringify(a.json).slice(0, 200)}`;
  };
  const byKind = Object.fromEntries(specs.filter(([, s]) => s));
  await resolve('text', byKind.text, { text: 'main' });
  await resolve('questions', byKind.questions, { answers: { q1: { selected: ['Stripe'] }, q2: { selected: ['en-GB', 'uk-UA'] }, q3: { other: 'shop-eu' } } });
  await resolve('owner_action', byKind.owner_action, { decision: 'reject', reason: 'Not yet: I turn the scheduler on myself after the release.' });
  await resolve('diff', byKind.diff, { decision: 'reject', reason: 'Keep the old wording.' });
  await resolve('plan', byKind.plan, null, true);
}
console.log(JSON.stringify(out, null, 1));
