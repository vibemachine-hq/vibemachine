/**
 * `vibem-probe` (SPEC §17.36, task 503): the provisioning probe's entry point, started by `vibem-probe.service` with
 * the env file the bootstrap line wrote: `VIBEM_MASTER` (https://…), `VIBEM_PROVISION_TOKEN` (until registered),
 * `VIBEM_CA_FILE` (the master's pinned CA). State: `VIBEM_PROBE_STATE` (default /etc/vibemachine/probe.state).
 */
import { readFile } from 'node:fs/promises';
import type { ProbeHello } from '@vibem/shared';
import { PROBE_PROTOCOL, VERSION } from '@vibem/shared/node';
import { parseOsRelease, probeArch, realProbeHost, type ProbeHost } from './inventory.js';
import { pinnedRegister, PROBE_EXIT_UNREGISTERED, ProbeClient, runAsProbe } from './client.js';
import { probeWebSocketFactory } from './ws.js';

export async function probeHello(host: ProbeHost): Promise<ProbeHello> {
  const osr = parseOsRelease((await host.readFile('/etc/os-release')) ?? '');
  return {
    proto: PROBE_PROTOCOL,
    version: VERSION,
    hostname: host.hostname().slice(0, 200),
    arch: probeArch(host.arch()),
    os: (osr.PRETTY_NAME ?? osr.NAME ?? 'Linux').slice(0, 200),
  };
}

export async function probeMain(io: {
  env: NodeJS.ProcessEnv;
  err: (line: string) => void;
  stopSignal: Promise<void>;
}): Promise<number> {
  const master = io.env.VIBEM_MASTER?.trim();
  const caFile = io.env.VIBEM_CA_FILE?.trim();
  if (!master || !/^https:\/\//i.test(master) || !caFile) {
    io.err('vibem-probe: VIBEM_MASTER (https://…) and VIBEM_CA_FILE are required');
    return 2;
  }
  const ca = await readFile(caFile, 'utf8').catch(() => null);
  if (!ca) {
    io.err(`vibem-probe: cannot read the master CA ${caFile}`);
    return 2;
  }
  const hello = await probeHello(realProbeHost);
  const client = new ProbeClient({
    master,
    token: io.env.VIBEM_PROVISION_TOKEN?.trim() || undefined,
    statePath: io.env.VIBEM_PROBE_STATE?.trim() || '/etc/vibemachine/probe.state',
    envPath: io.env.VIBEM_PROBE_ENV_FILE?.trim() || '/etc/vibemachine/probe.env',
    hello: () => hello,
    host: realProbeHost,
    connect: probeWebSocketFactory(ca),
    register: pinnedRegister(ca),
    run: runAsProbe,
    log: (m) => io.err(`vibem-probe: ${m}`),
  });
  if (!(await client.ensureRegistered())) return PROBE_EXIT_UNREGISTERED;
  client.start();
  // Stays up until stopped or the client cannot go on (task VM-176): never a silent exit 0 while waiting.
  const keepAlive = setInterval(() => undefined, 60_000);
  const code = await Promise.race([io.stopSignal.then(() => 0), client.exited]);
  clearInterval(keepAlive);
  client.stop();
  return code;
}
