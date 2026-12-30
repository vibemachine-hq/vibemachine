import { mkdirSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { FileTranscriptStore } from './transcripts/index.js';
import { githubReleaseSource } from './updates/release-check.js';
import type { FastifyInstance } from 'fastify';
import { cliBundleSource, NodeDataDir } from '@vibem/node';
import { buildApp } from './app.js';
import { probeService } from './outages/probe.js';
import { fakeIntegrationsEnabled, fakeProviderFetch } from './extensions.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';
import { applyDataMigrations, DATA_MIGRATIONS } from './db/data-migrations.js';
import { BackupService } from './backups/service.js';
import { VERSION, type ConfigOverrides } from '@vibem/shared';
import { localNodeName, loopbackUrl, startLocalNode, type LocalNode } from './nodes/index.js';
import type { MasterEnv } from './env.js';
import { ensurePrivateDir } from './fs-private.js';
import { MasterLock } from './lock.js';
import { createLogger } from './logger.js';
import { MasterLogRing } from './observability/master-log.js';
import { Redactor } from './redact.js';
import { loadMasterKey, SecretVault } from './secrets/index.js';
import { certHosts, NodeTls } from './tls/node-tls.js';
import { findWebRoot } from './web.js';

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
  // The recent lines also stay in memory for `GET /system/logs` (VM-892), redacted again when read.
  const logRing = new MasterLogRing({ redact: (text) => redactor.redactString(text) });
  const logger = createLogger({ level: env.logLevel, redactor, ring: logRing });
  const dataDir = ensurePrivateDir(env.dataDir);
  if (dataDir.fixed) logger.warn({ dataDir: env.dataDir }, 'data directory was group/world-accessible; set it to 0700');
  if (dataDir.warning) logger.warn({ dataDir: env.dataDir }, dataDir.warning);
  const { key, source } = await loadMasterKey({
    ...(env.masterKey ? { key: env.masterKey } : {}),
    ...(env.masterKeyFile ? { keyFile: env.masterKeyFile } : {}),
    ...(env.dbPath === ':memory:' ? {} : { dataDirKeyFile: join(env.dataDir, 'master.key') }),
  });
  const lockWait = Number(processEnv.VIBEM_MASTER_LOCK_WAIT_MS);
  const locks = await acquireMasterLocks(
    env,
    (msg, data) => logger.warn(data ?? {}, msg),
    Number.isFinite(lockWait) && lockWait >= 0 && processEnv.VIBEM_MASTER_LOCK_WAIT_MS ? lockWait : undefined,
  );
  let db: MasterDatabase;
  try {
    db = createMasterDatabase({
      path: env.dbPath,
      // Query timing (task VM-1136): on unless VIBEM_DB_TIMING=0.
      timing: processEnv.VIBEM_DB_TIMING !== '0',
      backupDir: join(env.dataDir, 'backups'),
      onBackup: (file, info) => logger.info({ file, ...info }, 'database backed up before migrations'),
      onMigrated: ({ applied, outOfOrder }) => {
        logger.info({ applied }, 'database migrations applied');
        // Stamped before an already applied migration: drizzle's own migrator would have skipped these (VM-455).
        if (outOfOrder.length > 0) logger.warn({ outOfOrder }, 'out-of-order migrations applied');
      },
    });
    // Data migrations (task VM-858): an infrastructure migration gets a full backup first or does not run.
    const database = db;
    await applyDataMigrations(database, DATA_MIGRATIONS, {
      ephemeral: env.dbPath === ':memory:',
      backup: () =>
        new BackupService({
          dataDir: env.dataDir,
          sqlite: database.sqlite,
          globalConfig: () => database.repos.config.get()?.data as ConfigOverrides | undefined,
          vaultKey: env.masterKey || env.masterKeyFile ? 'external' : 'data_dir',
          version: VERSION,
        }).backupNow('data-migration', (line) => logger.info(line)),
      log: (line) => logger.info(line),
    }).catch((err: unknown) => {
      database.close();
      throw err;
    });
  } catch (err) {
    for (const lock of locks) lock.release();
    throw err;
  }
  logger.info({ dbPath: env.dbPath }, 'database ready');
  let app: FastifyInstance;
  let url: string;
  let built: FastifyInstance | undefined;
  let nodeTls: NodeTls | undefined;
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
    // Internal TLS for nodes (task 260): the CA lives in the data dir; not for in-memory test masters.
    nodeTls =
      env.nodeTls && env.dbPath !== ':memory:'
        ? new NodeTls({
            dir: join(env.dataDir, 'tls'),
            // The LAN address nodes use (a master in Docker does not see it on its interfaces, task VM-81).
            hosts: certHosts(env.publicHosts, process.env.VIBEM_RUN_MASTER_URL),
          })
        : undefined;
    app = await buildApp({
      env,
      logger,
      db,
      vault,
      ...(nodeTls ? { nodeTls } : {}),
      scheduler: true,
      sampleMaster: true,
      logRing,
      webRoot: findWebRoot(),
      ...(transcripts ? { transcripts } : {}),
      // The master update check (task VM-1334): GHCR tags + GitHub release notes, no token. Off for test masters
      // (VIBEM_TESTING=1) and with VIBEM_UPDATE_CHECK=0; VIBEM_UPDATE_IMAGE / _REPO / _API point at a mirror.
      ...(updateCheckOn(process.env)
        ? {
            releaseSource: githubReleaseSource({
              ...(process.env.VIBEM_UPDATE_IMAGE?.trim() ? { image: process.env.VIBEM_UPDATE_IMAGE.trim() } : {}),
              ...(process.env.VIBEM_UPDATE_REPO?.trim() ? { repo: process.env.VIBEM_UPDATE_REPO.trim() } : {}),
              ...(process.env.VIBEM_UPDATE_API?.trim() ? { api: process.env.VIBEM_UPDATE_API.trim() } : {}),
            }),
          }
        : {}),
      // Login checks of Claude/Codex accounts (VM-2208): free provider calls every 6 h. Off for test masters
      // (VIBEM_TESTING=1) unless VIBEM_ACCOUNT_LOGIN_CHECK=1; VIBEM_ACCOUNT_LOGIN_CHECK=0 turns it off.
      accountLoginCheck: accountLoginCheckOn(process.env),
      // Anthropic's model list for the pickers (VM-2218): one free call a day with an API-key account. Off for test
      // masters (VIBEM_TESTING=1) unless VIBEM_MODEL_LIST_CHECK=1; VIBEM_MODEL_LIST_CHECK=0 turns it off.
      modelListCheck: modelListCheckOn(process.env),
      // Outages of git servers and registries (VM-3123): the master asks each git server every minute whether it
      // answers. Off for test masters (VIBEM_TESTING=1) unless VIBEM_SERVICE_CHECK=1; VIBEM_SERVICE_CHECK=0 turns it off.
      ...(serviceCheckOn(process.env) ? { serviceProbe: probeService() } : {}),
      // UI e2e masters (VIBEM_TESTING=1 + VIBEM_TEST_FAKE_INTEGRATIONS=1): API key checks answer from a fake (VM-2216).
      ...(fakeIntegrationsEnabled(process.env) ? { providerFetch: fakeProviderFetch } : {}),
      ...(env.dbPath === ':memory:'
        ? {}
        : {
            releaseStateFile: join(env.dataDir, 'update-check.json'),
            modelListFile: join(env.dataDir, 'provider-models.json'),
          }),
    });
    built = app;
    url = await app.listen({ port: env.port, host: env.host });
  } catch (err) {
    // `listen` runs the ready hooks first: a failed bind (port taken) must stop the services they started (VM-331).
    await built?.close().catch(() => undefined);
    db.close();
    for (const lock of locks) lock.release();
    throw err;
  }
  logger.info({ role: env.role, dataDir: env.dataDir, url }, 'master started');
  if (app.git.capabilities.repos) {
    // Reported only: the provider may come up later (an external Gitea) or its token may be set after startup.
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
      // Node data directory of the in-process node (SPEC §17.30, task 254): `$VIBEM_NODE_DATA`, else inside the
      // master's data dir so it lives in the same volume.
      const nodeData = new NodeDataDir(processEnv.VIBEM_NODE_DATA || join(env.dataDir, 'node'));
      await nodeData.init();
      // Runs get the CLI of this master image, not the run image's build (task 302).
      const cli = await nodeData.installCli(cliBundleSource(processEnv)).catch((err: unknown) => {
        logger.warn({ err }, 'could not install the vibem CLI bundle for sessions');
        return undefined;
      });
      if (cli) logger.info({ cli }, 'vibem CLI bundle for sessions');
      localNode = startLocalNode({
        dataDir: nodeData,
        env: processEnv,
        nodes: app.nodes,
        url: nodeUrl,
        name: localNodeName(processEnv),
        // The local node's Docker is the host's: it trusts the built-in registry with the internal CA (VM-292).
        ...(nodeTls ? { masterCa: nodeTls.ca().pem } : {}),
        spoolDir: processEnv.VIBEM_NODE_SPOOL_DIR || join(env.dataDir, 'spool'),
        reapOrphans: processEnv.VIBEM_NODE_REAP_ORPHANS?.trim() !== '0',
        // Pending OS updates (VM-37) and container platforms (native + QEMU-emulated, VM-509): read-only host inspection.
        hostInspection: true,
        ...(processEnv.VIBEM_NODE_ACCOUNTS_DIR ? { accountsDir: processEnv.VIBEM_NODE_ACCOUNTS_DIR } : {}),
        log: (msg) => logger.info(msg),
        onState: (state) => logger.info({ state }, 'local node state'),
      });
      logger.info({ node: localNode.node.name, nodeId: localNode.node.id, url: nodeUrl }, 'local node started');
      // The id its containers are labelled with, for the native uninstall (VM-2937): a joined node has it in node.json.
      await writeFile(join(nodeData.root, 'node-id'), `${localNode.node.id}\n`).catch((err: unknown) =>
        logger.warn({ err }, 'could not write the node id file'),
      );
      // Danger mode's default host (task VM-473): the master's own node.
      app.runs?.setMasterNode(localNode.node.id);
    }
  }
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= Promise.resolve()
      .then(() => localNode?.stop())
      .then(() => app.close())
      .finally(() => {
        db.close();
        for (const lock of locks) lock.release();
      }));
  return { app, url, db, ...(localNode ? { localNode } : {}), close };
}

/**
 * Single-master locks (SPEC §17.27): `<data>/master.lock` and `<db>.lock` next to the database (always — a second
 * master with another data dir may point `VIBEM_DB_PATH` at this database; task 249). The database directory is
 * resolved through symlinks so two spellings of one file share a lock. In-memory databases need none.
 */
async function acquireMasterLocks(
  env: MasterEnv,
  log: (msg: string, data?: Record<string, unknown>) => void,
  waitMs?: number,
): Promise<MasterLock[]> {
  if (env.dbPath === ':memory:') return [];
  mkdirSync(dirname(env.dbPath), { recursive: true, mode: 0o700 });
  const files = [
    join(env.dataDir, 'master.lock'),
    join(realpathSync(dirname(env.dbPath)), `${basename(env.dbPath)}.lock`),
  ];
  const locks: MasterLock[] = [];
  try {
    for (const file of files) {
      const lock = new MasterLock({ file, log, ...(waitMs !== undefined ? { waitMs } : {}) });
      await lock.acquire();
      locks.push(lock);
    }
  } catch (err) {
    for (const lock of locks) lock.release();
    throw err;
  }
  return locks;
}

/** The end of the shutdown time kept for the close hooks: requests still in flight are cut off before it (VM-2415). */
const SHUTDOWN_HOOKS_MS = 10_000;
/** How often connections are cut off from then on (a request may still arrive until the server closes). */
const SHUTDOWN_CUT_MS = 250;

/**
 * Closes on SIGTERM/SIGINT; exits non-zero if graceful shutdown takes longer than the timeout. Long answers (a git
 * pack, an MCP call, a long poll) may end until {@link SHUTDOWN_HOOKS_MS} before it (at most half of it), then their
 * connections are closed, so that the close hooks run and the database closes in order.
 */
export function installShutdown(master: RunningMaster, timeoutMs: number, exit = process.exit): void {
  const onSignal = (signal: NodeJS.Signals) => {
    master.app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      master.app.log.error({ timeoutMs }, 'graceful shutdown timed out');
      exit(1);
    }, timeoutMs);
    timer.unref();
    const cut = () => {
      master.app.server.closeAllConnections();
      setTimeout(cut, SHUTDOWN_CUT_MS).unref();
    };
    setTimeout(
      () => {
        master.app.log.warn('shutdown: closing the connections of requests still in flight');
        cut();
      },
      timeoutMs - Math.min(SHUTDOWN_HOOKS_MS, timeoutMs / 2),
    ).unref();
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

/**
 * Logs a promise rejection nobody handled instead of letting Node end the process: one failed request must not stop
 * every run, page and transfer. Uncaught exceptions still end it. Returns a function that removes the handler.
 */
export function installRejectionLog(log: { error(obj: object, msg: string): void }): () => void {
  const onRejection = (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    log.error({ err }, 'unhandled promise rejection');
  };
  process.on('unhandledRejection', onRejection);
  return () => void process.off('unhandledRejection', onRejection);
}

/** The login check of accounts is on unless `VIBEM_ACCOUNT_LOGIN_CHECK=0`; test masters (`VIBEM_TESTING=1`) need `=1`. */
export function accountLoginCheckOn(env: Record<string, string | undefined>): boolean {
  const v = env.VIBEM_ACCOUNT_LOGIN_CHECK?.trim();
  if (v) return !/^(?:0|false|no|off)$/i.test(v);
  return env.VIBEM_TESTING !== '1';
}

/** The daily model list read is on unless `VIBEM_MODEL_LIST_CHECK=0`; test masters (`VIBEM_TESTING=1`) need `=1`. */
export function modelListCheckOn(env: Record<string, string | undefined>): boolean {
  const v = env.VIBEM_MODEL_LIST_CHECK?.trim();
  if (v) return !/^(?:0|false|no|off)$/i.test(v);
  return env.VIBEM_TESTING !== '1';
}

/** Watching outside services is on unless `VIBEM_SERVICE_CHECK=0`; test masters (`VIBEM_TESTING=1`) need `=1`. */
export function serviceCheckOn(env: Record<string, string | undefined>): boolean {
  const v = env.VIBEM_SERVICE_CHECK?.trim();
  if (v) return !/^(?:0|false|no|off)$/i.test(v);
  return env.VIBEM_TESTING !== '1';
}

/** The master update check's source is on unless `VIBEM_UPDATE_CHECK=0`; test masters (`VIBEM_TESTING=1`) need `=1`. */
export function updateCheckOn(env: Record<string, string | undefined>): boolean {
  const v = env.VIBEM_UPDATE_CHECK?.trim();
  if (v) return !/^(?:0|false|no|off)$/i.test(v);
  return env.VIBEM_TESTING !== '1';
}
