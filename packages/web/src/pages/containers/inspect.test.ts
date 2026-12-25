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
