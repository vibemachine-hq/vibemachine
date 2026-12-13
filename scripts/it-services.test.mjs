// Self-hosted services catalog for integration tests (task VM-822): every wired service is memory- and pids-capped,
// has a free test port of its own in 3101–3119, and the refusals (heavy, privileged in runs, not wired) say why.
import { describe, expect, it } from 'vitest';
import {
  HARBOR_COMPONENTS,
  IN_RUN,
  SERVICES,
  harborComponentArgs,
  harborConfig,
  inRun,
  parseEnvFile,
  budgetRefusal,
  containerName,
  down,
  gitlabRegistryUrl,
  memoryMb,
  pidsProblem,
  refusal,
  runBudget,
} from './it-services.mjs';

describe('it-services catalog (VM-822)', () => {
  const wired = Object.entries(SERVICES).filter(([, d]) => !d.unwired);

  it('lists the services of SPEC §17.44.9, Gitea and registry:2 first-class', () => {
    for (const s of [
      'gitea',
      'forgejo',
      'registry',
      'ntfy',
      'conduit',
      'mailpit',
      'vault',
      'portainer',
      'sshd',
      'dind',
      'kind',
      'gitlab',
      'harbor',
      'plane',
    ])
      expect(SERVICES, s).toHaveProperty(s);
    expect(refusal('gitea', SERVICES.gitea, { heavy: false })).toBeNull();
    expect(refusal('registry', SERVICES.registry, { heavy: false })).toBeNull();
  });

  it('caps memory and pids and gives each a distinct test port in 3101-3119', () => {
    const ports = new Set();
    for (const [svc, d] of wired) {
      expect(d.memory, svc).toMatch(/^\d+[mg]$/);
      expect(d.pids, svc).toBeGreaterThan(0);
      expect(d.testPort, svc).toBeGreaterThanOrEqual(3101);
      expect(d.testPort, svc).toBeLessThanOrEqual(3119);
      expect(ports.has(d.testPort), `${svc} port ${d.testPort} taken twice`).toBe(false);
      ports.add(d.testPort);
      expect(d.image, svc).toBeTruthy();
      expect(d.ready, svc).toBeTruthy();
    }
  });

  it('refuses heavy services without --heavy, unwired ones and unknown names with a reason', () => {
    expect(refusal('gitlab', SERVICES.gitlab, { heavy: false })).toMatch(/heavy .*on demand.*--heavy/);
    expect(refusal('gitlab', SERVICES.gitlab, { heavy: true })).toBeNull();
    expect(refusal('harbor', SERVICES.harbor, { heavy: true })).toBeNull();
    expect(refusal('harbor', SERVICES.harbor, { heavy: false })).toMatch(/heavy/);
    expect(refusal('plane', SERVICES.plane, { heavy: true })).toMatch(/not wired yet/);
    expect(refusal('nope', undefined, { heavy: false })).toMatch(/unknown service nope/);
    const dind = refusal('dind', SERVICES.dind, { heavy: false });
    if (IN_RUN) expect(dind).toMatch(/test machine/);
    else expect(dind).toBeNull();
  });

  it('names containers with the vibem-test- prefix', () => {
    expect(containerName('gitea')).toMatch(/^vibem-test-gitea(-[0-9a-z]{8})?$/);
  });
});

describe('heavy services and the run budget (VM-860)', () => {
  it('heavy ones say where they run: a reserving runbook, not the gate', () => {
    expect(refusal('gitlab', SERVICES.gitlab, { heavy: false })).toMatch(/runbook that reserves it.*not in the gate/);
    const light = Object.entries(SERVICES).filter(([, d]) => !d.heavy && !d.unwired && !d.privileged);
    for (const [svc, d] of light) expect(memoryMb(d.memory), svc).toBeLessThanOrEqual(512);
  });

  it('reads the budget the node sets; none outside runs', () => {
    expect(runBudget({})).toBeNull();
    expect(runBudget({ VIBEM_DOCKER_MEM_MB: '2048', VIBEM_DOCKER_MAX_PIDS: '1024' })).toEqual({
      memMb: 2048,
      maxPids: 1024,
    });
    expect(memoryMb('4g')).toBe(4096);
    expect(memoryMb('64m')).toBe(64);
  });

  it('refuses services above the memory budget or the per-container pids cap, with what to do', () => {
    const small = { memMb: 2048, maxPids: 1024 };
    expect(budgetRefusal(['gitea', 'ntfy'], small)).toBeNull();
    expect(budgetRefusal(['gitlab'], small)).toMatch(
      /gitlab needs 4096 MB, more than .* 2048 MB: .*requires\.resources/,
    );
    expect(budgetRefusal(['gitlab'], { memMb: 8192, maxPids: 1024 })).toMatch(
      /gitlab needs 4096 pids, above .* cap of 1024: it would abort at the pids limit \(exit 134\)/,
    );
    expect(budgetRefusal(['gitlab', 'gitea'], { memMb: 4608, maxPids: 4096 })).toBeNull();
    expect(budgetRefusal(['gitlab', 'gitea'], { memMb: 4096, maxPids: 4096 })).toMatch(/gitlab \+ gitea need 4608 MB/);
    expect(budgetRefusal(['gitlab'], null)).toBeNull();
  });

  it('names a pids limit hit instead of a bare exit 134', () => {
    expect(pidsProblem('gitlab', { events: 'max 12\n', exitCode: null, limit: 4096 })).toMatch(
      /gitlab hit its pids limit \(4096\) 12 time/,
    );
    expect(pidsProblem('gitlab', { events: '', exitCode: 134, limit: 4096 })).toMatch(/exited 134 \(SIGABRT\)/);
    expect(pidsProblem('gitlab', { events: 'max 0\n', exitCode: 0, limit: 4096 })).toBeNull();
  });
});

describe('harbor (VM-1177)', () => {
  it("memory is the components' caps together; pids the largest cap; it fits a 2 GB run budget", () => {
    const caps = Object.values(HARBOR_COMPONENTS);
    expect(memoryMb(SERVICES.harbor.memory)).toBe(caps.reduce((n, [, m]) => n + memoryMb(m), 0));
    expect(SERVICES.harbor.pids).toBe(Math.max(...caps.map(([, , p]) => p)));
    expect(budgetRefusal(['harbor'], { memMb: 2048, maxPids: 1024 })).toBeNull();
    expect(budgetRefusal(['harbor'], { memMb: 1024, maxPids: 1024 })).toMatch(/needs 1152 MB/);
  });

  it('harbor.yml: plain http on the given host and port, quoted passwords (a leading - is no YAML list)', () => {
    const yml = harborConfig({ host: 'vibem-test-harbor-x', port: 8080, adminPassword: '-a"b', dbPassword: '_c' });
    expect(yml).toContain('hostname: vibem-test-harbor-x\nhttp:\n  port: 8080\n');
    expect(yml).toContain('harbor_admin_password: "-a\\"b"');
    expect(yml).toContain('  password: "_c"');
    expect(yml).toMatch(/^_version: 2\.11\.0$/m);
    expect(yml).not.toMatch(/^https:/m);
  });

  it('components mount from the two volumes (no bind mounts), capped, aliased as the configs expect', () => {
    for (const c of Object.keys(HARBOR_COMPONENTS)) {
      const args = harborComponentArgs(c);
      const [alias, memory] = HARBOR_COMPONENTS[c];
      expect(args.slice(0, 3)).toEqual([
        'create',
        '--name',
        c === 'proxy' ? containerName('harbor') : expect.stringMatching(/^vibem-test-harbor-/),
      ]);
      expect(args).toEqual(
        expect.arrayContaining(['--network-alias', alias, '--memory', memory, '--memory-swap', memory]),
      );
      expect(args.filter((a) => a === '-v')).toEqual([]);
      for (const m of args.filter((a, i) => args[i - 1] === '--mount'))
        expect(m).toMatch(/^type=volume,src=vibem-test-harbor-(cfg|data)/);
    }
    expect(harborComponentArgs('core')).toEqual(
      expect.arrayContaining([expect.stringMatching(/volume-subpath=core\/app\.conf$/)]),
    );
    // The portal's nginx.conf comes in as its directory (a file subpath onto an image file fails) with -c.
    expect(harborComponentArgs('portal').slice(-5)).toEqual([
      'nginx',
      '-c',
      '/etc/harbor-portal/nginx.conf',
      '-g',
      'daemon off;',
    ]);
    expect(harborComponentArgs('proxy', { publish: '127.0.0.1:3115:3115' })).toEqual(
      expect.arrayContaining(['-p', '127.0.0.1:3115:3115']),
    );
    expect(harborComponentArgs('db', { env: { POSTGRES_PASSWORD: 'x' } })).toEqual(
      expect.arrayContaining(['-e', 'POSTGRES_PASSWORD=x', '--shm-size', '128m']),
    );
  });

  it('env files: KEY=value lines, values with = kept, blanks and comments skipped', () => {
    expect(parseEnvFile('A=1\n\n# c\nB=x=y\nlower=no\nC=')).toEqual({ A: '1', B: 'x=y', C: '' });
  });
});

describe('down removes the run network (VM-1085)', () => {
  /** A Docker behind the run proxy: `ps --filter network=` is an invalid filter; containers by label only. */
  function fakeDocker(containers, networks) {
    const calls = [];
    const exec = (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'ps') {
        if (args.some((a) => a.startsWith('network='))) throw new Error('Error response from daemon: invalid filter');
        return [...containers].join('\n') + '\n';
      }
      if (args[0] === 'rm') {
        containers.delete(args.at(-1));
        return '';
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        if (!networks.has(args[2])) throw new Error(`network ${args[2]} not found`);
        return '[]';
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        networks.delete(args[2]);
        return '';
      }
      throw new Error(`unexpected docker ${args.join(' ')}`);
    };
    return { exec, calls };
  }
  const opts = (exec) => ({ exec, network: 'vibem-test-svc-abcd1234', suffix: 'abcd1234', services: {} });

  it('after a failed up (no container left) the network goes too', () => {
    const networks = new Set(['vibem-test-svc-abcd1234']);
    const d = fakeDocker(new Set(), networks);
    expect(down(['gitlab'], opts(d.exec))).toEqual(['vibem-test-gitlab-abcd1234', 'network vibem-test-svc-abcd1234']);
    expect(networks.size).toBe(0);
  });

  it("down --all removes this run's services and then the network; another run's container stays", () => {
    const containers = new Set(['vibem-test-gitea-abcd1234', 'vibem-test-gitea-ffff0000']);
    const networks = new Set(['vibem-test-svc-abcd1234']);
    const d = fakeDocker(containers, networks);
    expect(down([], opts(d.exec))).toEqual(['vibem-test-gitea-abcd1234', 'network vibem-test-svc-abcd1234']);
    expect([...containers]).toEqual(['vibem-test-gitea-ffff0000']);
    expect(networks.size).toBe(0);
    // Nothing left: nothing to do, no error.
    expect(down([], opts(d.exec))).toEqual([]);
  });

  it('keeps the network while another service of this run is still there', () => {
    const containers = new Set(['vibem-test-gitea-abcd1234', 'vibem-test-ntfy-abcd1234']);
    const networks = new Set(['vibem-test-svc-abcd1234']);
    const d = fakeDocker(containers, networks);
    expect(down(['ntfy'], opts(d.exec))).toEqual(['vibem-test-ntfy-abcd1234']);
    expect(networks.has('vibem-test-svc-abcd1234')).toBe(true);
  });
});

describe('GitLab CE container registry (VM-1220)', () => {
  it("external_url is the tests' address, the registry is plain http next to it on its own port", () => {
    const url = IN_RUN ? 'http://vibem-test-gitlab-abcd1234:80' : 'http://127.0.0.1:3104';
    const omnibus = SERVICES.gitlab.env(url).GITLAB_OMNIBUS_CONFIG;
    expect(omnibus).toContain(`external_url '${url}'`);
    expect(omnibus).toContain("nginx['listen_port'] = 80");
    expect(omnibus).toContain(`registry_external_url '${gitlabRegistryUrl(url)}'`);
    expect(omnibus).toContain("registry_nginx['listen_port'] = 5050");
    expect(omnibus).toContain("gitlab_rails['registry_enabled'] = true");
    expect(gitlabRegistryUrl('http://vibem-test-gitlab-x:80')).toMatch(/^http:\/\/vibem-test-gitlab-x:(5050|3103)$/);
    // Its host test port is free of every service's own.
    const ports = Object.values(SERVICES).flatMap((d) => (d.testPort ? [d.testPort] : []));
    expect(ports).not.toContain(3103);
    expect(SERVICES.gitlab.exports).toMatch(/REGISTRY_URL.*REGISTRY_TOKEN.*REGISTRY_PROJECT/);
  });
});

describe('in a run with Docker-in-run (VM-1843)', () => {
  it("the run's proxy socket at its VM-1661 path and at the old one; not on the host", () => {
    expect(inRun({ VIBEM_RUN_ID: '01ABC', DOCKER_HOST: 'unix:///run/vibem-docker/docker.sock' })).toBe(true);
    expect(inRun({ VIBEM_RUN_ID: '01ABC', DOCKER_HOST: 'unix:///var/run/docker.sock' })).toBe(true);
    expect(inRun({ DOCKER_HOST: 'unix:///run/vibem-docker/docker.sock' })).toBe(false);
    expect(inRun({ VIBEM_RUN_ID: '01ABC' })).toBe(false);
    expect(inRun({ VIBEM_RUN_ID: '01ABC', DOCKER_HOST: 'tcp://192.0.2.5:2376' })).toBe(false);
  });
});
