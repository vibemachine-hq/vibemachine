// What the container details hide and show (VM-2849). Every value below is made up.
import { describe, expect, it } from 'vitest';
import { containerDetails, HIDDEN, maskArgs, maskEnv, maskInspect, maskText, secretName } from './inspect.js';

describe('names of secrets', () => {
  it.each([
    'GITHUB_TOKEN',
    'DB_PASSWORD',
    'DB_PASS',
    'STRIPE_KEY',
    'apiToken',
    'AWS_SECRET_ACCESS_KEY',
    'APIKEY',
    'PGPASS',
    'requirepass',
  ])('%s', (n) => expect(secretName(n)).toBe(true));
  it.each(['PATH', 'PWD', 'HOME', 'KEYBOARD_LAYOUT', 'NODE_VERSION', 'TZ', 'AUTHOR', 'PATTERN'])('not %s', (n) =>
    expect(secretName(n)).toBe(false),
  );
});

describe('hidden values', () => {
  it('of the environment: by name, by looks, and passwords in URLs', () => {
    expect(maskEnv('DB_PASSWORD=made up = value')).toBe(`DB_PASSWORD=${HIDDEN}`);
    expect(maskEnv('SEED=a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8')).toBe(`SEED=${HIDDEN}`);
    const url = 'DATABASE_URL=postgres://app:madeup@db:5432/shop'; // secret-scan: allow (fake)
    expect(maskEnv(url)).toBe(`DATABASE_URL=postgres://${HIDDEN}@db:5432/shop`);
    expect(maskEnv('PATH=/usr/local/bin:/usr/bin')).toBe('PATH=/usr/local/bin:/usr/bin');
    expect(maskEnv('NODE_VERSION=22.11.0')).toBe('NODE_VERSION=22.11.0');
    expect(maskEnv('TOKEN=')).toBe('TOKEN=');
  });

  it('of a command: flags, assignments and headers', () => {
    expect(maskArgs(['redis', '--requirepass', 'madeup', '--port', '6379'])).toEqual([
      'redis',
      '--requirepass',
      HIDDEN,
      '--port',
      '6379',
    ]);
    expect(maskArgs(['--api-key=madeup', '--password', '--verbose'])).toEqual([
      `--api-key=${HIDDEN}`,
      '--password',
      '--verbose',
    ]);
    expect(maskText('DB_PASS=madeup node app.js --token madeup2 --port 80')).toBe(
      `DB_PASS=${HIDDEN} node app.js --token ${HIDDEN} --port 80`,
    );
    expect(maskText('curl -H "Authorization: Basic madeup" http://web')).not.toContain('madeup');
    expect(maskText('https://web/?a=1&token=madeup')).toBe(`https://web/?a=1&token=${HIDDEN}`);
  });
});

describe('shapes a name does not give away (VM-3026)', () => {
  // secret-scan: allow (fake) — every value is made up
  it.each([
    ['WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/madeup', `WEBHOOK_URL=https://hooks.slack.com/${HIDDEN}`],
    ['WEBHOOK=https://ci.example.com/madeup?x=madeup', `WEBHOOK=https://ci.example.com/${HIDDEN}`],
    ['WEBHOOK_PORT=9000', 'WEBHOOK_PORT=9000'],
    ['N=https://n8n.example.com/webhook-test/madeup', `N=https://n8n.example.com/webhook-test/${HIDDEN}`],
    ['N=https://n8n.example.com/webhook-waiting/madeup', `N=https://n8n.example.com/webhook-waiting/${HIDDEN}`],
    ['CFG=password = madeup', `CFG=password = ${HIDDEN}`],
    ['CFG=password = madeup & madeup', `CFG=password = ${HIDDEN}`],
    ['CFG=password= madeup', `CFG=password= ${HIDDEN}`],
    ['CFG=user = bob; password = "made up"; port = 1', `CFG=user = bob; password = ${HIDDEN}; port = 1`],
    ['CFG=user = bob password = madeup', `CFG=user = bob password = ${HIDDEN}`],
    ['CFG=user= password=madeup', `CFG=user= password=${HIDDEN}`],
    ['CFG=[db]\npassword = madeup\nport = 5432', `CFG=[db]\npassword = ${HIDDEN}\nport = 5432`],
    ['NOTIFY=https://discord.com/api/webhooks/1/madeup', `NOTIFY=https://discord.com/api/webhooks/${HIDDEN}`],
    ['TG=https://api.telegram.org/bot12:madeup/send', `TG=https://api.telegram.org/bot${HIDDEN}/send`],
    ['CONFIG={"user":"a","password":"made\\"up","n":1}', `CONFIG={"user":"a","password":"${HIDDEN}","n":1}`],
    ['CONFIG={\\"password\\": \\"madeup\\"}', `CONFIG={\\"password\\": \\"${HIDDEN}\\"}`],
    ['CONFIG={"token":"madeup', `CONFIG={"token":"${HIDDEN}"`],
    ['CONFIG={"api_keys":["madeup","madeup2"],"pin":1234}', `CONFIG={"api_keys":"${HIDDEN}","pin":"${HIDDEN}"}`],
    ['CONFIG={"auth":true,"auths":{"r":{"auth":"madeup"}}}', `CONFIG={"auth":true,"auths":{"r":{"auth":"${HIDDEN}"}}}`],
    ['HEADERS=X-Api-Key: made up', `HEADERS=X-Api-Key: ${HIDDEN}`],
    ['SAS=https://x.example.com/f?sv=1&sig=madeup', `SAS=https://x.example.com/f?sv=1&sig=${HIDDEN}`],
    ['USERS=admin:$apr1$madeup', `USERS=admin:${HIDDEN}`],
    ['USERS=admin:$$2y$$05$$madeup', `USERS=admin:${HIDDEN}`],
  ])('env %s', (entry, shown) => expect(maskEnv(entry)).toBe(shown));

  it.each([
    ['mysql -uroot -pmadeup shop', `mysql -uroot -p${HIDDEN} shop`],
    ['/usr/bin/mysqladmin ping -pmadeup', `/usr/bin/mysqladmin ping -p${HIDDEN}`],
    ['curl -H X-Api-Key:madeup http://web', `curl -H X-Api-Key:${HIDDEN} http://web`],
    ['curl -su admin:madeup http://web', `curl -su admin:${HIDDEN} http://web`],
    ['curl --user=admin:madeup http://web', `curl --user=admin:${HIDDEN} http://web`],
    ['redis-cli -a madeup ping', `redis-cli -a ${HIDDEN} ping`],
    ['sshpass -p madeup ssh -p 22 host', `sshpass -p ${HIDDEN} ssh -p 22 host`],
  ])('command %s', (command, shown) => {
    expect(maskText(command)).toBe(shown);
    expect(maskArgs(command.split(' ')).join(' ')).not.toContain('madeup');
    expect(maskArgs(['sh', '-c', `sleep 1; ${command}`])[2]).not.toContain('madeup');
    expect(maskText(`sh -c '${command}'`)).not.toContain('madeup');
  });

  it('a URL whose name says webhook, in a label and in a command (VM-3047)', () => {
    const url = 'https://example.com/h/madeup';
    const hidden = `https://example.com/${HIDDEN}`;
    const labels = { 'x.webhook': url, 'x.webhook.port': '9000', 'x.home': 'https://example.com/docs' };
    expect(maskInspect({ Config: { Labels: labels } })).toEqual({
      Config: { Labels: { ...labels, 'x.webhook': hidden } },
    });
    expect(maskArgs(['run', '--webhook-url', url, `--webhook-url=${url}`])).toEqual([
      'run',
      '--webhook-url',
      hidden,
      `--webhook-url=${hidden}`,
    ]);
    expect(maskText(`notify --webhook "${url}" now`)).toBe(`notify --webhook "${hidden}" now`);
  });

  it('a long value without spaces takes no time', () => {
    // Long enough that time growing with the square of the length takes far more than the limit (20 s and more),
    // and time growing with the length a small part of it, also on a busy node.
    const started = performance.now();
    for (const part of ['a', 'a=', 'a =', 'webhook=', '= ', 'a-', '-a', 'https://', 'https://a/'])
      maskText(part.repeat(Math.ceil(200_000 / part.length)));
    maskText(`https://${'hooks.'.repeat(33_000)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('a webhook URL behind or inside another URL (VM-3064)', () => {
    // secret-scan: allow (fake)
    const hidden = `https://b.example.com/webhook/${HIDDEN}`;
    for (const before of ['https://a.example.com/x ', 'https://a.example.com/?to=', 'https://https://'])
      expect(maskText(`${before}https://b.example.com/webhook/madeup?x=1`)).toBe(`${before}${hidden}`);
  });

  it('what only looks like them stays', () => {
    for (const text of [
      'registry.example.com/auth:1.2',
      'node server.js -p 8080 -u node',
      'mysqld --port 3306 -P3306',
      'mysql -uroot -h db; ssh -p22 host',
      'curl -u admin -o out http://web:80/x',
      'cannot read auth: permission denied',
      'https://ci.example.com/webhook',
      'https://docs.example.com/webhook-guide/start',
      'port = 5432',
      'WEBHOOK_URL=https://ci.example.com/',
      'echo $1 $5',
    ])
      expect(maskText(text)).toBe(text);
    expect(maskArgs(['curl', '-H', 'Accept: text/plain'])).toEqual(['curl', '-H', 'Accept: text/plain']);
  });

  it("in Docker's data: labels, and a program kept apart from its arguments", () => {
    const masked = maskInspect({
      Path: 'mysql',
      Args: ['-pmadeup'],
      Config: {
        Entrypoint: ['curl'],
        Cmd: ['-u', 'admin:madeup', 'http://web'],
        Labels: { 'traefik.http.middlewares.a.basicauth.users': 'admin:$apr1$madeup,bob:madeup' },
      },
    });
    expect(masked).toEqual({
      Path: 'mysql',
      Args: [`-p${HIDDEN}`],
      Config: {
        Entrypoint: ['curl'],
        Cmd: ['-u', `admin:${HIDDEN}`, 'http://web'],
        Labels: { 'traefik.http.middlewares.a.basicauth.users': `admin:${HIDDEN},bob:${HIDDEN}` },
      },
    });
  });
});

const INSPECT = {
  Id: 'c'.repeat(64),
  Path: 'docker-entrypoint.sh',
  Args: ['postgres', '-c', 'max_connections=50', '--password', 'madeup-arg'],
  RestartCount: 2,
  State: {
    Status: 'exited',
    Running: false,
    ExitCode: 137,
    OOMKilled: true,
    StartedAt: '2026-12-01T10:00:00Z',
    FinishedAt: '2026-12-01T11:00:00Z',
  },
  Config: {
    Image: 'postgres:16',
    Env: ['POSTGRES_PASSWORD=madeup-env', 'LANG=en_US.utf8'], // secret-scan: allow (fake)
    Labels: { 'vibem.managed': 'true', 'proxy.auth.token': 'madeup-label' },
    Healthcheck: { Test: ['CMD-SHELL', 'PGPASSWORD=madeup-check pg_isready'] }, // secret-scan: allow (fake)
  },
  HostConfig: {
    Memory: 536870912,
    MemorySwap: 1073741824,
    NanoCpus: 1500000000,
    PidsLimit: 256,
    RestartPolicy: { Name: 'no' },
  },
  Mounts: [
    { Type: 'volume', Name: 'pgdata', Source: '/var/lib/docker/volumes/pgdata/_data', Destination: '/data', RW: true },
    { Type: 'bind', Source: '/srv/conf', Destination: '/conf', RW: false },
  ],
  NetworkSettings: { Networks: { 'vibem-shop': { IPAddress: '172.20.0.3' } } },
};

describe('containerDetails', () => {
  const masked = maskInspect(INSPECT);
  const d = containerDetails(masked);

  it('no made-up secret is left in the raw data', () => {
    expect(JSON.stringify(masked)).not.toContain('madeup');
    expect(JSON.stringify(masked)).toContain('c'.repeat(64));
  });

  it('reads how it was started', () => {
    expect(d.image).toBe('postgres:16');
    expect(d.command).toBe(`docker-entrypoint.sh postgres -c max_connections=50 --password ${HIDDEN}`);
    expect(d.state).toBe('exited with code 137 · killed: out of memory');
    expect(d.finishedAt).toBe('2026-12-01T11:00:00Z');
    expect(d.restarts).toBe('never restarts by itself · restarted 2×');
    expect(d.limits).toEqual([
      ['Memory', '512 MB'],
      ['Swap', '512 MB'],
      ['CPUs', '1.5'],
      ['Processes', '256'],
    ]);
    expect(d.mounts).toEqual([
      { target: '/data', source: 'volume pgdata', readOnly: false },
      { target: '/conf', source: '/srv/conf', readOnly: true },
    ]);
    expect(d.networks).toEqual([{ name: 'vibem-shop', address: '172.20.0.3' }]);
    expect(d.env).toEqual([
      ['POSTGRES_PASSWORD', HIDDEN],
      ['LANG', 'en_US.utf8'],
    ]);
  });

  it('data without anything reads as no limits and nothing mounted', () => {
    const none = containerDetails(maskInspect({}));
    expect(none.limits).toEqual([
      ['Memory', 'no limit'],
      ['CPUs', 'no limit'],
      ['Processes', 'no limit'],
    ]);
    expect([none.command, none.mounts, none.networks, none.env, none.labels]).toEqual(['', [], [], [], []]);
  });
});
