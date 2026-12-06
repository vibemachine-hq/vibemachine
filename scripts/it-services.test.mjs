// Self-hosted services catalog for integration tests (task VM-822): every wired service is memory- and pids-capped,
// has a free test port of its own in 3101–3119, and the refusals (heavy, privileged in runs, not wired) say why.
import { describe, expect, it } from 'vitest';
import {
  IN_RUN,
  SERVICES,
  budgetRefusal,
  containerName,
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
    expect(refusal('gitlab', SERVICES.gitlab, { heavy: false })).toMatch(/heavy .*nightly.*--heavy/);
    expect(refusal('gitlab', SERVICES.gitlab, { heavy: true })).toBeNull();
    expect(refusal('harbor', SERVICES.harbor, { heavy: true })).toMatch(/not wired yet/);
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
