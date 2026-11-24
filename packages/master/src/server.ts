import { mkdir } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';
import type { MasterEnv } from './env.js';
import { createLogger } from './logger.js';
import { Redactor } from './redact.js';

export interface RunningMaster {
  app: FastifyInstance;
  /** Address the server listens on, e.g. http://127.0.0.1:3100 */
  url: string;
  db: MasterDatabase;
  close: () => Promise<void>;
}

/** Starts the master: data dir, logger, database (migrations applied), HTTP server. */
export async function startMaster(env: MasterEnv, redactor = new Redactor()): Promise<RunningMaster> {
  const logger = createLogger({ level: env.logLevel, redactor });
  await mkdir(env.dataDir, { recursive: true });
  const db = createMasterDatabase({ path: env.dbPath });
  logger.info({ dbPath: env.dbPath }, 'database ready');
  let app: FastifyInstance;
  let url: string;
  try {
    app = await buildApp({ env, logger, db });
    url = await app.listen({ port: env.port, host: env.host });
  } catch (err) {
    db.close();
    throw err;
  }
  logger.info({ role: env.role, dataDir: env.dataDir, url }, 'master started');
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= app.close().finally(() => db.close()));
  return { app, url, db, close };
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
