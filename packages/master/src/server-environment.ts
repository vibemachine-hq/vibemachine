/**
 * `GET /system/environment` (VM-2847): the documented `VIBEM_*` variables with the values in effect. Built once from the
 * process environment at start; secrets are reduced to "set" here, so no raw value is kept or sent.
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { plainMeaning, SERVER_ENV, type ServerEnvironment, type ServerEnvVar, type ServerSetting } from '@vibem/shared';
import type { MasterEnv } from './env.js';

export interface EnvironmentProbe {
  platform: NodeJS.Platform;
  /** The memory limit of the master's own cgroup, bytes; null = none or unknown. */
  memoryLimit: () => number | null;
}

const PROBE: EnvironmentProbe = {
  platform: process.platform,
  memoryLimit: () => {
    try {
      const n = Number(readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  },
};

/** Passwords and tokens in a URL: the user part and every query value. */
export function maskUrlSecrets(value: string): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1***@').replace(/([?&][^=&\s]+=)[^&\s#]+/g, '$1***');
}

/** `NAME=value` lines the compose files hand over about what only Compose reads; null = none handed over. */
function handedOver(raw: string | undefined): Map<string, string> | null {
  if (!raw?.trim()) return null;
  const out = new Map<string, string>();
  for (const line of raw.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return out;
}

const quoted = (path: string) => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

function howToChange(
  install: ServerEnvironment['install'],
  env: NodeJS.ProcessEnv,
  dataDir: string,
): Pick<ServerEnvironment, 'file' | 'command' | 'note'> {
  if (install === 'sources')
    return { file: null, command: null, note: 'Set them in the shell that starts the master.' };
  if (install === 'docker') {
    const dir = env.VIBEM_INSTALL_DIR?.trim();
    if (dir) {
      return {
        file: `${dir}/.env`,
        command: `cd ${quoted(dir)} && docker compose up -d`,
        note: 'Write them below the line “your settings below”: install.sh keeps that part.',
      };
    }
    return {
      file: '.env',
      command: 'docker compose up -d',
      note: 'The .env file is beside docker-compose.yml. Run the command there, with the -p, -f and --profile options the master was started with.',
    };
  }
  const agent = /^(.*\/Library\/VibeMachine-native)\/data(\/|$)/.exec(dataDir);
  const etc = agent && install === 'macos' ? `${agent[1]}/etc` : '/etc/vibemachine';
  const moved = 'An install with --etc has the file in that directory.';
  if (install === 'standalone') {
    return { file: `${etc}/vibemachine.env`, command: 'sudo systemctl restart vibemachine-master', note: moved };
  }
  return {
    file: `${etc}/vibemachine.env`,
    command: agent
      ? 'launchctl kickstart -k gui/$(id -u)/com.vibemachine.master'
      : 'sudo launchctl kickstart -k system/com.vibemachine.master',
    note: agent ? `${moved} Installed over SSH without a login session: user/ instead of gui/.` : moved,
  };
}

export function serverEnvironment(
  env: NodeJS.ProcessEnv,
  master: Pick<MasterEnv, 'dataDir'>,
  probe: EnvironmentProbe = PROBE,
): ServerEnvironment {
  const kind = env.VIBEM_INSTALL_KIND?.trim();
  const install: ServerEnvironment['install'] =
    kind === 'native'
      ? probe.platform === 'darwin'
        ? 'macos'
        : 'standalone'
      : kind || env.VIBEM_IMAGE?.trim()
        ? 'docker'
        : 'sources';
  const docker = install === 'docker';
  const compose = docker ? handedOver(env.VIBEM_COMPOSE_SETTINGS) : null;
  const proxy = docker ? handedOver(env.VIBEM_COMPOSE_PROXY) : null;

  const defaultOf = (v: ServerEnvVar) => (docker ? v.default : (v.standaloneDefault ?? v.default));
  const read = (v: ServerEnvVar): Pick<ServerSetting, 'value' | 'state'> => {
    const fallback =
      defaultOf(v)?.replace('<data dir>', master.dataDir).replace('<host name>', hostname().split('.')[0]!) ?? null;
    const state = (given: string) => (given === '' || given === fallback ? 'default' : 'set');
    // In a container the master listens on a fixed port; VIBEM_PORT is the port of the host.
    if (v.host || (docker && v.name === 'VIBEM_PORT')) {
      const given = (v.host === 'proxy' ? proxy : compose)?.get(v.name);
      if (given !== undefined) return { value: given || fallback, state: state(given) };
      if (v.host === 'proxy' && compose) return { value: null, state: 'unused' };
      const limit = v.name === 'VIBEM_MEM_LIMIT' ? probe.memoryLimit() : null;
      if (limit === null) return { value: null, state: 'unknown' };
      const mb = `${Math.round(limit / 1024 / 1024)}m`;
      return { value: mb, state: state(mb) };
    }
    const raw = env[v.from ?? v.name]?.trim() ?? '';
    // The compose file fills in the default itself: only what it was given tells whether the owner set it.
    return { value: raw || fallback, state: state(compose?.get(v.name) ?? raw) };
  };

  return {
    install,
    ...howToChange(install, env, master.dataDir),
    items: SERVER_ENV.filter((v) => !v.only || (v.only === 'docker') === docker).map((v) => {
      const { value, state } = read(v);
      return {
        name: v.name,
        value: v.secret || value === null ? null : maskUrlSecrets(value),
        default: defaultOf(v),
        state,
        secret: v.secret === true,
        meaning: plainMeaning(v.meaning),
        applies: v.firstStart ? 'first_start' : 'restart',
      };
    }),
  };
}
