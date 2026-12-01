// Evidence for the provisioning agent's claims (task VM-295).
import type { ProvisionStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { commandsSection, imageRefs, unverifiedRefs } from './provision-evidence.js';

/** The Steam Deck report of 2026-12-01: the registry was empty, the join used the owner's local build. */
const REPORT =
  'Pulled 10.0.1.185:8085/agent/vibemachine:0.4.0-amd64 from your registry and tagged it vibemachine:dev. ' +
  'The node joined at 21:04; Docker 26.1.5 runs, gitea.example.com:3000 answers.';
/** What the session's successful commands showed: only the local image. */
const EVIDENCE = [
  'docker image ls --format "{{.Repository}}:{{.Tag}} {{.ID}}"',
  'vibemachine:dev 24f4e04e6af2',
  'curl -s http://10.0.1.185:8085/v2/_catalog',
  '{"repositories":[]}',
].join('\n');

describe('provisioning evidence (VM-295)', () => {
  it('finds image references, not times, ports or URLs', () => {
    expect(imageRefs(REPORT)).toEqual(['10.0.1.185:8085/agent/vibemachine:0.4.0-amd64', 'vibemachine:dev']);
    expect(imageRefs('at 10:30, step s1: done; see http://gitea.example.com:3000/x and docker.io')).toEqual([]);
    expect(imageRefs('ghcr.io/vibemachine-hq/vibemachine@sha256:0123456789abcdef and debian:trixie.')).toEqual([
      'ghcr.io/vibemachine-hq/vibemachine@sha256:0123456789abcdef',
      'debian:trixie',
    ]);
    // A bare name with a numeric tag reads like host:port: not checked (a known gap).
    expect(imageRefs('debian:13')).toEqual([]);
  });

  it('an empty registry fixture: the claimed registry image is unverified, the local one is backed', () => {
    expect(unverifiedRefs(REPORT, EVIDENCE)).toEqual(['10.0.1.185:8085/agent/vibemachine:0.4.0-amd64']);
    expect(unverifiedRefs('Used the local vibemachine:dev.', EVIDENCE)).toEqual([]);
  });

  it('the report ends with what each step ran', () => {
    const step = (over: Partial<ProvisionStep>): ProvisionStep => ({
      id: 's1',
      title: 'Install Docker',
      why: '',
      changes: '',
      danger: [],
      rollback: null,
      status: 'done',
      approved_at: null,
      started_at: null,
      finished_at: null,
      note: null,
      commands: 2,
      ...over,
    });
    expect(
      commandsSection([
        step({ scripts: ['apt-get install -y docker.io\nsystemctl enable --now docker'] }),
        step({ id: 's2', title: 'Node service', status: 'failed', commands: 1, scripts: [] }),
      ]),
    ).toBe(
      '\n\n## What ran (recorded by VibeMachine)\n' +
        '- s1 Install Docker (done, 2 commands):\n    apt-get install -y docker.io\n' +
        '- s2 Node service (failed, 1 command)',
    );
  });
});
