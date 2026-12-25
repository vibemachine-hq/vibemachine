import { constants } from 'node:fs';
import { access, chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** What `vibem-node join` stores (0600): the master URL, the node identity and its node token. */
export interface NodeConfig {
  master: string;
  name: string;
  node_id: string;
  token: string;
  /** The master's internal CA (PEM, task 260): the only CA trusted for an `https://` master. */
  ca?: string;
  /**
   * SHA-256 (hex) of the join token this identity came from (VM-2465): the image's entrypoint and the native installer
   * join again when they are given another token, and go on without a join when it is the same one.
   */
  join_token_sha256?: string;
}

/** `$VIBEM_NODE_CONFIG`, else `~/.config/vibemachine/node.json`. */
export function nodeConfigPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.VIBEM_NODE_CONFIG || join(env.HOME || homedir(), '.config', 'vibemachine', 'node.json');
}

/**
 * Transcript spool of the node (task 39): `$VIBEM_NODE_SPOOL_DIR`, else `~/.local/state/vibemachine/spool`. A uid
 * without a home (HOME `/`, task VM-297: a node container started as a machine's `vibem` uid that has no passwd entry in
 * the image) keeps it next to the node config instead (`/data/spool` in the node container).
 */
export function nodeSpoolDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.VIBEM_NODE_SPOOL_DIR) return env.VIBEM_NODE_SPOOL_DIR;
  const home = env.HOME || homedir();
  if ((!home || home === '/') && env.VIBEM_NODE_CONFIG) return join(dirname(env.VIBEM_NODE_CONFIG), 'spool');
  return join(home || '/', '.local', 'state', 'vibemachine', 'spool');
}

export async function loadNodeConfig(path: string): Promise<NodeConfig | undefined> {
  try {
    const cfg = JSON.parse(await readFile(path, 'utf8')) as Partial<NodeConfig>;
    if (!cfg.master || !cfg.token || !cfg.node_id || !cfg.name) return undefined;
    return cfg as NodeConfig;
  } catch {
    return undefined;
  }
}

export async function saveNodeConfig(path: string, cfg: NodeConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

/**
 * Fails when the config cannot be written (task 90): checked before the join, because the join uses up the single-use
 * join token — a node that cannot store its node token afterwards would need a new one.
 */
export async function assertConfigWritable(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const probe = `${path}.probe-${process.pid}`;
  await writeFile(probe, '', { mode: 0o600 });
  await rm(probe, { force: true });
}

/**
 * Fails when the node could not create or write `dir` (task VM-293): the data dir and the spool are checked before the
 * join for the same reason as the config. Creates nothing: an existing dir gets a probe file written and removed, a
 * missing one needs its nearest existing ancestor to be a writable directory.
 */
export async function assertDirWritable(dir: string): Promise<void> {
  let at = dir;
  for (;;) {
    try {
      if (!(await stat(at)).isDirectory()) throw new Error(`${at} is not a directory`);
      break;
    } catch (err) {
      const up = dirname(at);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || up === at) throw err;
      at = up;
    }
  }
  if (at !== dir) {
    await access(at, constants.W_OK | constants.X_OK);
    return;
  }
  const probe = join(dir, `.probe-${process.pid}`);
  await writeFile(probe, '', { mode: 0o600 });
  await rm(probe, { force: true });
}
