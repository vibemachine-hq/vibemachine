import { join } from 'node:path';
import { FileTranscriptStore } from './transcripts/index.js';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';
import { localNodeName, loopbackUrl, startLocalNode, type LocalNode } from './nodes/index.js';
import type { MasterEnv } from './env.js';
import { ensurePrivateDir } from './fs-private.js';
import { createLogger } from './logger.js';
import { Redactor } from './redact.js';
import { loadMasterKey, SecretVault } from './secrets/index.js';

export interface RunningMaster {
  app: FastifyInstance;
  /** Address the server listens on, e.g. http://127.0.0.1:3100 */
  url: string;
  db: MasterDatabase;
  /** The in-process node of `VIBEM_ROLE=master+node` (task 32). */
  localNode?: LocalNode;
  close: () => Promise<void>;
}

/**
 * Starts the master: data dir, logger, database (migrations applied), HTTP server, and with `master+node` the
 * in-process node (`processEnv` gives `VIBEM_NODE_NAME` / `VIBEM_NODE_ACCOUNTS_DIR`).
 */
export async function startMaster(
  env: MasterEnv,
  redactor = new Redactor(),
  processEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RunningMaster> {
  const logger = createLogger({ level: env.logLevel, redactor });
  const dataDir = ensurePrivateDir(env.dataDir);
  if (dataDir.fixed) logger.warn({ dataDir: env.dataDir }, 'data directory was group/world-accessible; set it to 0700');
  if (dataDir.warning) logger.warn({ dataDir: env.dataDir }, dataDir.warning);
  const { key, source } = await loadMasterKey({
    ...(env.masterKey ? { key: env.masterKey } : {}),
    ...(env.masterKeyFile ? { keyFile: env.masterKeyFile } : {}),
    ...(env.dbPath === ':memory:' ? {} : { dataDirKeyFile: join(env.dataDir, 'master.key') }),
  });
  const db = createMasterDatabase({ path: env.dbPath });
  logger.info({ dbPath: env.dbPath }, 'database ready');
  let app: FastifyInstance;
  let url: string;
  try {
    const vault = new SecretVault({ repos: db.repos, key, redactor });
    const { loaded, unreadable } = vault.loadRedactions();
    logger.info({ keySource: source, secrets: loaded }, 'secrets vault ready');
    if (source === 'generated') logger.warn('generated a new vault master key in the data directory; back it up');
    if (unreadable.length > 0) {
      logger.error({ unreadable }, 'secrets cannot be decrypted with the current master key (wrong key?)');
    }
    const transcripts =
      env.dbPath === ':memory:' ? undefined : new FileTranscriptStore(join(env.dataDir, 'transcripts'));
    app = await buildApp({ env, logger, db, vault, ...(transcripts ? { transcripts } : {}) });
    url = await app.listen({ port: env.port, host: env.host });
  } catch (err) {
    db.close();
    throw err;
  }
  logger.info({ role: env.role, dataDir: env.dataDir, url }, 'master started');
  if (app.git.capabilities.repos) {
    // Reported only: the provider may come up later (bundled Gitea) or its token may be set after startup.
    void app.git.check().then((status) => {
      if (status.ok) logger.info({ git: status }, 'git provider ready');
      else logger.warn({ git: status }, 'git provider not ready');
    });
  }
  let localNode: LocalNode | undefined;
  if (env.role === 'master+node' && app.nodes) {
    const address = app.server.address();
    if (address && typeof address === 'object') {
      const nodeUrl = loopbackUrl(address);
      localNode = startLocalNode({
        nodes: app.nodes,
        url: nodeUrl,
        name: localNodeName(processEnv),
        spoolDir: processEnv.VIBEM_NODE_SPOOL_DIR || join(env.dataDir, 'spool'),
        ...(processEnv.VIBEM_NODE_ACCOUNTS_DIR ? { accountsDir: processEnv.VIBEM_NODE_ACCOUNTS_DIR } : {}),
        log: (msg) => logger.info(msg),
        onState: (state) => logger.info({ state }, 'local node state'),
      });
      logger.info({ node: localNode.node.name, nodeId: localNode.node.id, url: nodeUrl }, 'local node started');
    }
  }
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Promise.resolve()
      .then(() => localNode?.stop())
      .then(() => app.close())
      .finally(() => db.close()));
  return { app, url, db, ...(localNode ? { localNode } : {}), close };
}

/** Closes on SIGTERM/SIGINT; exits non-zero if graceful shutdown takes longer than the timeout. */
export function installShutdown(master: RunningMaster, timeoutMs: number, exit = process.exit): void {
  const onSignal = (signal: NodeJS.Signals) => {
    master.app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      master.app.log.error({ timeoutMs }, 'graceful shutdown timed out');
      exit(1);
    }, timeoutMs);
    timer.unref();
    master.close().then(
      () => exit(0),
      (err: unknown) => {
        master.app.log.error({ err }, 'shutdown failed');
        exit(1);
      },
    );
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}
