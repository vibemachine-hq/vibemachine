import type { CliIO } from './io.js';

/** Where the CLI talks to and as whom: env first (`VIBEM_API`, `VIBEM_TOKEN`, `VIBEM_PROJECT`), then the config file. */
export interface Settings {
  api: string;
  token: string | undefined;
  /** Default project (run containers set `VIBEM_PROJECT`). */
  project: string | undefined;
  configPath: string;
}

export interface ConfigFile {
  api?: string;
  token?: string;
  project?: string;
}

export const DEFAULT_API = 'http://localhost:3100';

export function configPath(env: CliIO['env']): string {
  if (env.VIBEM_CONFIG) return env.VIBEM_CONFIG;
  const base = env.XDG_CONFIG_HOME || `${env.HOME ?? '.'}/.config`;
  return `${base}/vibem/config.json`;
}

export async function readConfigFile(io: CliIO, path: string): Promise<ConfigFile> {
  try {
    const parsed = JSON.parse(await io.readFile(path)) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as ConfigFile) : {};
  } catch {
    return {};
  }
}

/** The config file holds the token: written 0600. */
export async function writeConfigFile(io: CliIO, path: string, config: ConfigFile): Promise<void> {
  await io.writeFile(path, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

export async function loadSettings(io: CliIO, apiOverride?: string): Promise<Settings> {
  const path = configPath(io.env);
  const file = await readConfigFile(io, path);
  return {
    api: apiOverride ?? io.env.VIBEM_API ?? file.api ?? DEFAULT_API,
    token: io.env.VIBEM_TOKEN ?? file.token,
    project: io.env.VIBEM_PROJECT ?? file.project,
    configPath: path,
  };
}
