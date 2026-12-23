import { describe, expect, it } from 'vitest';
import {
  bindAllowed,
  checkBuildQuery,
  checkContainerCreate,
  checkImageRemove,
  checkImageTag,
  imageTagAllowed,
  inRegistryPrefix,
  checkNetworkCreate,
  checkVolumeCreate,
  classifyDeploy,
  COMPOSE_PROJECT_LABEL as P,
  deployFilters,
  ownContainer,
  ownNetwork,
  ownVolume,
} from './deploy-policy.js';
import type { DeployTarget } from './deploy-targets.js';

const t: DeployTarget = {
  name: 'dev',
  composeProject: 'vibem-dev',
  ports: [3100],
  binds: ['/var/run/docker.sock', '/home/user/.local/share/vibemachine/node'],
  volumes: ['vibem-dev-data'],
  imageRepos: ['vibemachine'],
  env: {},
};
const DEV = { [P]: 'vibem-dev' };
const PROD = { [P]: 'vibem-prod' };

/** What `docker compose -p vibem-dev up` of the master service sends (dev overrides). */
const masterCreate = () => ({
  Image: 'vibemachine:deploy-abc',
  Labels: { ...DEV, 'com.docker.compose.service': 'master' },
  HostConfig: {
    Memory: 512 * 1024 * 1024,
    RestartPolicy: { Name: 'unless-stopped' },
    NetworkMode: 'vibem-dev_default',
    PortBindings: { '3100/tcp': [{ HostIp: '0.0.0.0', HostPort: '3100' }] } as Record<
      string,
      { HostIp: string; HostPort: string }[]
    >,
    Mounts: [
      { Type: 'volume', Source: 'vibem-dev-data', Target: '/data' },
      { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' },
      {
        Type: 'bind',
        Source: '/home/user/.local/share/vibemachine/node',
        Target: '/home/user/.local/share/vibemachine/node',
      },
    ],
  },
  NetworkingConfig: { EndpointsConfig: { 'vibem-dev_default': {} } as Record<string, object> },
});
const ctx = {
  volumeLabels: (v: string) => (v === 'vibem-dev-data' ? DEV : v === 'vibem-prod-data' ? PROD : null),
  networkLabels: (n: string) => (n.startsWith('vibem-dev_') ? DEV : n.startsWith('vibem-prod_') ? PROD : null),
};
const create = (patch: (b: ReturnType<typeof masterCreate>) => unknown, name = 'vibem-dev-master-1') => {
  const b = masterCreate();
  patch(b);
  return () => checkContainerCreate(b as unknown as Record<string, unknown>, name, t, ctx);
};

describe('deploy target Docker policy (VM-230)', () => {
  it('lets compose deploy the dev master', () => {
    expect(create(() => undefined)()).toEqual({ volumes: ['vibem-dev-data'] });
  });

  it('refuses containers of another compose project (prod) or without one', () => {
    expect(create((b) => (b.Labels[P] = 'vibem-prod'), 'vibem-prod-master-1')).toThrow(
      /compose project vibem-dev only/,
    );
    expect(create((b) => delete (b.Labels as Record<string, string>)[P])).toThrow(/compose project vibem-dev only/);
    expect(create(() => undefined, 'vibem-prod-master-1')).toThrow(/start with vibem-dev-/);
    expect(create(() => undefined, '')).toThrow(/start with vibem-dev-/);
    // A compose recreate: `<old id>_<name>`, renamed afterwards.
    expect(create(() => undefined, '0123456789ab_vibem-dev-master-1')).not.toThrow();
    expect(create(() => undefined, '0123456789ab_vibem-prod-master-1')).toThrow(/start with vibem-dev-/);
  });

  it('refuses unlisted host ports, random ports and publish-all', () => {
    expect(
      create((b) => (b.HostConfig.PortBindings = { '3100/tcp': [{ HostIp: '0.0.0.0', HostPort: '3200' }] })),
    ).toThrow(/host port 3200/);
    expect(create((b) => (b.HostConfig.PortBindings = { '22/tcp': [{ HostIp: '', HostPort: '' }] }))).toThrow(/random/);
    expect(create((b) => Object.assign(b.HostConfig, { PublishAllPorts: true }))).toThrow(/publish all/);
  });

  it('refuses unlisted bind sources and other projects’ volumes', () => {
    expect(create((b) => b.HostConfig.Mounts.push({ Type: 'bind', Source: '/', Target: '/host' }))).toThrow(
      /bind mount of \//,
    );
    expect(create((b) => b.HostConfig.Mounts.push({ Type: 'bind', Source: '/home/user/.ssh', Target: '/k' }))).toThrow(
      /\.ssh is not in/,
    );
    expect(
      create((b) =>
        b.HostConfig.Mounts.push({
          Type: 'bind',
          Source: '/home/user/.local/share/vibemachine/node/../../..',
          Target: '/x',
        }),
      ),
    ).toThrow(/bind mount/);
    expect(create((b) => Object.assign(b.HostConfig, { Binds: ['/etc:/etc'] }))).toThrow(/bind mount of \/etc/);
    expect(create((b) => Object.assign(b.HostConfig, { Binds: ['vibem-prod-data:/data'] }))).toThrow(/vibem-prod-data/);
    expect(create((b) => Object.assign(b.HostConfig, { Binds: ['random-vol:/data'] }))).toThrow(/random-vol/);
    expect(create((b) => Object.assign(b.HostConfig, { Binds: ['vibem-dev_cache:/c'] }))()).toEqual({
      volumes: ['vibem-dev_cache', 'vibem-dev-data'],
    });
  });

  it('refuses other projects’ networks and the host network', () => {
    expect(create((b) => (b.HostConfig.NetworkMode = 'host'))).toThrow(/network host/);
    expect(create((b) => (b.HostConfig.NetworkMode = 'vibem-prod_default'))).toThrow(/vibem-prod_default/);
    expect(create((b) => (b.NetworkingConfig.EndpointsConfig = { 'vibem-prod_default': {} }))).toThrow(
      /vibem-prod_default/,
    );
  });

  it.each([
    ['privileged', { Privileged: true }, /privileged/],
    ['capabilities', { CapAdd: ['SYS_ADMIN'] }, /CapAdd/],
    ['devices', { Devices: [{ PathOnHost: '/dev/sda' }] }, /Devices/],
    ['host pid', { PidMode: 'host' }, /PidMode=host/],
    ['other container ns', { IpcMode: 'container:vibem-prod-master-1' }, /IpcMode/],
    ['no memory limit', { Memory: 0 }, /memory limit/],
    ['seccomp off', { SecurityOpt: ['seccomp=unconfined'] }, /SecurityOpt/],
  ])('refuses %s', (_why, hc, reason) => {
    expect(create((b) => Object.assign(b.HostConfig, hc))).toThrow(reason);
  });

  it('networks and volumes: only the project’s own', () => {
    expect(() => checkNetworkCreate({ Name: 'vibem-dev_default', Labels: DEV }, t)).not.toThrow();
    expect(() => checkNetworkCreate({ Name: 'vibem-prod_default', Labels: PROD }, t)).toThrow(/vibem-dev_\* networks/);
    expect(() => checkNetworkCreate({ Name: 'vibem-dev_x', Labels: DEV, Driver: 'host' }, t)).toThrow(/bridge only/);
    expect(() => checkVolumeCreate({ Name: 'vibem-dev-data', Labels: DEV }, t)).not.toThrow();
    expect(() => checkVolumeCreate({ Name: 'vibem-prod-data', Labels: PROD }, t)).toThrow(/not deploy target dev/);
    expect(() =>
      checkVolumeCreate(
        { Name: 'vibem-dev_x', Labels: DEV, DriverOpts: { type: 'none', device: '/etc', o: 'bind' } },
        t,
      ),
    ).toThrow(/driver options/);
    expect(ownContainer(DEV, t)).toBe(true);
    expect(ownContainer(PROD, t)).toBe(false);
    expect(ownNetwork('vibem-dev_default', DEV, t)).toBe(true);
    expect(ownNetwork('vibem-prod_default', PROD, t)).toBe(false);
    expect(ownNetwork('bridge', {}, t)).toBe(false);
    expect(ownVolume('vibem-dev-data', DEV, t)).toBe(true);
    // A listed name that belongs to another project is still not the target's.
    expect(ownVolume('vibem-dev-data', PROD, t)).toBe(false);
    expect(ownVolume('vibem-prod-data', PROD, t)).toBe(false);
  });

  it('routes: no exec, attach, prune, network connect; images rmi only for its repos; builds not on the host network', () => {
    expect(() => classifyDeploy('POST', '/containers/x/exec')).toThrow(/exec/);
    expect(() => classifyDeploy('POST', '/exec/x/start')).toThrow(/exec/);
    expect(() => classifyDeploy('POST', '/containers/x/attach')).toThrow(/attach/);
    expect(() => classifyDeploy('POST', '/containers/prune')).toThrow();
    expect(() => classifyDeploy('POST', '/networks/x/connect')).toThrow(/connect/);
    expect(classifyDeploy('DELETE', '/containers/x')).toEqual({ kind: 'container', id: 'x', action: 'remove' });
    expect(classifyDeploy('DELETE', '/images/vibemachine:deploy-1')).toEqual({
      kind: 'image-remove',
      name: 'vibemachine:deploy-1',
    });
    expect(() => checkImageRemove('vibemachine:deploy-1', t)).not.toThrow();
    expect(() => checkImageRemove('vibemachine', t)).toThrow();
    expect(() => checkImageRemove('gitea/gitea:1.22', t)).toThrow(/not a tag/);
    expect(() => checkImageRemove('sha256:abcdef', t)).toThrow(/not a tag/);
    expect(classifyDeploy('POST', '/build')).toEqual({ kind: 'build' });
    expect(() => checkBuildQuery(new URLSearchParams({ networkmode: 'host' }), t)).toThrow(/host/);
    expect(() => checkBuildQuery(new URLSearchParams({ t: 'vibemachine:deploy-1' }), t)).not.toThrow();
  });

  it('image tags: builds, tags and removals stay within image_repos; repo:prefix* keeps dev off prod tags (VM-232)', () => {
    const dev = { ...t, imageRepos: ['vibemachine:deploy-*', 'vibemachine-run:dev-*', 'registry:5000/app'] };
    expect(imageTagAllowed('vibemachine:deploy-abc', dev)).toBe(true);
    expect(imageTagAllowed('vibemachine:prod-abc', dev)).toBe(false);
    // The CLI sends `docker tag` targets in Docker Hub's long form.
    expect(imageTagAllowed('docker.io/library/vibemachine:deploy-abc', dev)).toBe(true);
    expect(imageTagAllowed('docker.io/library/vibemachine:prod-abc', dev)).toBe(false);
    expect(imageTagAllowed('docker.io/other/vibemachine:deploy-abc', dev)).toBe(false);
    expect(imageTagAllowed('vibemachine', dev)).toBe(false); // = vibemachine:latest
    expect(imageTagAllowed('vibemachine-run:dev-1', dev)).toBe(true);
    expect(imageTagAllowed('vibemachine-run:prod-1', dev)).toBe(false);
    expect(imageTagAllowed('registry:5000/app', dev)).toBe(true);
    expect(imageTagAllowed('registry:5000/app:v2', dev)).toBe(true);
    expect(imageTagAllowed('sha256:0123456789abcdef', dev)).toBe(false);
    expect(imageTagAllowed('vibemachine@sha256:00', dev)).toBe(false);
    // Builds: every -t must be the target's; an untagged build is fine.
    expect(() => checkBuildQuery(new URLSearchParams(), dev)).not.toThrow();
    expect(() => checkBuildQuery(new URLSearchParams([['t', 'vibemachine:deploy-1']]), dev)).not.toThrow();
    expect(() =>
      checkBuildQuery(
        new URLSearchParams([
          ['t', 'vibemachine:deploy-1'],
          ['t', 'vibemachine:prod-1'],
        ]),
        dev,
      ),
    ).toThrow(/vibemachine:prod-1/);
    // docker tag <image> vibemachine-run:dev-2 — never onto prod's tag.
    expect(classifyDeploy('POST', '/images/sha256:abc/tag')).toEqual({ kind: 'image-tag', name: 'sha256:abc' });
    expect(() => checkImageTag(new URLSearchParams({ repo: 'vibemachine-run', tag: 'dev-2' }), dev)).not.toThrow();
    expect(() => checkImageTag(new URLSearchParams({ repo: 'vibemachine-run', tag: 'prod-2' }), dev)).toThrow(/prod-2/);
    expect(() => checkImageTag(new URLSearchParams({ repo: 'vibemachine-run' }), dev)).toThrow(/latest/);
    expect(() => checkImageRemove('vibemachine:deploy-1', dev)).not.toThrow();
    expect(() => checkImageRemove('vibemachine:prod-1', dev)).toThrow(/prod-1/);
  });

  it("a Docker Hub project's images match with and without the host (VM-2393)", () => {
    const hub = 'docker.io/team/web-';
    // `docker push docker.io/team/web-api:1` reaches the daemon API as `team/web-api`.
    for (const ref of ['team/web-api', 'docker.io/team/web-api:1']) expect(inRegistryPrefix(ref, hub)).toBe(true);
    for (const ref of ['team/other-api', 'nginx', 'registry.example.com/team/web-api'])
      expect(inRegistryPrefix(ref, hub)).toBe(false);
    // Another registry's prefix never matches a Docker Hub name.
    expect(inRegistryPrefix('docker.io/registry.example.com/team/web-api', 'registry.example.com/team/web-')).toBe(
      false,
    );
  });

  it('listings and events are filtered to the project label', () => {
    expect(JSON.parse(deployFilters('{"label":["a=b"]}', t))).toEqual({ label: ['a=b', `${P}=vibem-dev`] });
    expect(JSON.parse(deployFilters(null, t))).toEqual({ label: [`${P}=vibem-dev`] });
    expect(bindAllowed('/var/run/docker.sock', t)).toBe(true);
    expect(bindAllowed('/var/run', t)).toBe(false);
  });
});
