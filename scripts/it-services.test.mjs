// Self-hosted services catalog for integration tests (task VM-822): every wired service is memory- and pids-capped,
// has a free test port of its own in 3101–3119, and the refusals (heavy, privileged in runs, not wired) say why.
import { describe, expect, it } from 'vitest';
import { IN_RUN, SERVICES, containerName, refusal } from './it-services.mjs';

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
