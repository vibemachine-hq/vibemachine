// Checks of scripts/proxy-it.sh (task VM-13), run in a throwaway container on the test network: the TLS proxy in front
// of a fresh master. Args: <proxy host> <master host> <setup code>. Prints one line per check; exits 1 on a failure.
import { request } from 'node:https';

const [proxy, master, setupCode] = process.argv.slice(2);
const https = `https://${proxy}`;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
};
const json = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const cookieOf = (res) => (res.headers.get('set-cookie') ?? '').split(';')[0];

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${https}/api/v1/health`)).ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('the proxy never answered /api/v1/health');
}

await waitUp();
const redirect = await fetch(`http://${proxy}/api/v1/health`, { redirect: 'manual' });
check(
  'http redirects to https',
  [301, 302, 307, 308].includes(redirect.status) &&
    (redirect.headers.get('location') ?? '').startsWith(`https://${proxy}/`),
  `${redirect.status} ${redirect.headers.get('location')}`,
);

const health = await fetch(`${https}/api/v1/health`);
const hsts = health.headers.get('strict-transport-security') ?? '';
check('https answers', health.status === 200, String(health.status));
check('HSTS header', /max-age=\d{6,}/.test(hsts), hsts);
check('no Server header', !health.headers.has('server'), health.headers.get('server') ?? '');
check('nosniff', health.headers.get('x-content-type-options') === 'nosniff');

const anon = await fetch(`${https}/api/v1/projects`);
check('login required (no session → 401)', anon.status === 401, String(anon.status));

const setup = await fetch(
  `${https}/api/v1/auth/setup`,
  json({ password: 'proxy-it-password-1', setup_code: setupCode, tools: 'none' }),
);
const setCookie = setup.headers.get('set-cookie') ?? '';
check('setup over the proxy', setup.status === 201, String(setup.status));
check(
  'session cookie is Secure and HttpOnly over the proxy',
  /;\s*Secure/i.test(setCookie) && /HttpOnly/i.test(setCookie),
  setCookie.replace(/=[^;]+/, '=…'),
);
const cookie = cookieOf(setup);

const direct = await fetch(`http://${master}:3100/api/v1/auth/login`, json({ password: 'proxy-it-password-1' }));
check(
  'a plain-http login straight to the master gets no Secure cookie',
  direct.ok && !/;\s*Secure/i.test(direct.headers.get('set-cookie') ?? ''),
  String(direct.status),
);

const projects = await fetch(`${https}/api/v1/projects`, { headers: { cookie } });
check('the session works through the proxy', projects.status === 200, String(projects.status));

const sessions = await fetch(`${https}/api/v1/auth/sessions`, { headers: { cookie } });
const mine = ((await sessions.json()).items ?? []).find((s) => s.current);
check('the master sees the client address, not the proxy', !!mine?.ip && !mine.ip.endsWith('.6'), mine?.ip ?? 'none');

const upgraded = await new Promise((resolve) => {
  const req = request(`${https}/api/v1/events`, {
    headers: {
      cookie,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': Buffer.from('vibemachine-vm13').toString('base64'),
      origin: https,
    },
    rejectUnauthorized: false,
  });
  req.on('upgrade', (res, socket) => {
    socket.destroy();
    resolve(res.statusCode);
  });
  req.on('response', (res) => resolve(res.statusCode));
  req.on('error', (err) => resolve(err.message));
  req.end();
});
check('WebSocket upgrade through the proxy', upgraded === 101, String(upgraded));

process.exit(failed ? 1 : 0);
