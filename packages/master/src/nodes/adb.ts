/**
 * ADB as the master uses it (task VM-3120): once, when the owner has a device learn VibeMachine's key (Android 11+
 * pairing, or the "Allow USB debugging?" question of older ones). Every call has a server, home and key of its own, so
 * neither the host's adb nor another device's key takes part.
 */
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adbSerial, FACTS_SCRIPT } from '@vibem/shared';
import { HttpError } from '../errors.js';

export interface AdbAuthorize {
  host: string;
  port: number;
  /** Private key (PEM). */
  key: string;
  pairing?: { port: number; code: string } | undefined;
}

export interface AdbTool {
  /** Has the device accept the key and returns what `FACTS_SCRIPT` printed on it. */
  authorize(req: AdbAuthorize): Promise<string>;
}

/** A new private key as `adb keygen` writes it; adb derives the public one. */
export const newAdbKey = (): string =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;

const COMMAND_TIMEOUT_MS = 15_000;
/** The owner has this long to tap "Allow" on the device. */
const ANSWER_MS = 30_000;
const POLL_MS = 1_000;

const refused = (message: string, reason: string) => new HttpError(409, 'conflict', message, { reason });

export function hostAdb(bin = 'adb', answerMs = ANSWER_MS): AdbTool {
  return {
    async authorize({ host, port, key, pairing }) {
      const home = await mkdtemp(join(tmpdir(), 'vibem-adb-'));
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        ADB_SERVER_SOCKET: `localfilesystem:${join(home, 's')}`,
        ADB_MDNS_AUTO_CONNECT: '0',
      };
      /** Output of a command, also of a failed one: adb reports most failures as text. */
      const adb = (...args: string[]) =>
        new Promise<{ ok: boolean; out: string }>((resolve, reject) => {
          execFile(bin, args, { env, timeout: COMMAND_TIMEOUT_MS }, (err, stdout, stderr) => {
            if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
              reject(refused('this master has no adb: install the package "adb" on its machine', 'adb_missing'));
            } else resolve({ ok: !err, out: `${stdout}\n${stderr}`.trim() });
          });
        });
      const serial = adbSerial({ type: 'adb_wifi', host, port })!;
      try {
        await mkdir(join(home, '.android'), { mode: 0o700 });
        await writeFile(join(home, '.android', 'adbkey'), `${key.trimEnd()}\n`, { mode: 0o600 });
        await adb('start-server');
        if (pairing) {
          const at = adbSerial({ type: 'adb_wifi', host, port: pairing.port })!;
          const { out } = await adb('pair', at, pairing.code);
          if (!/successfully paired/i.test(out)) {
            throw refused(
              `pairing failed: is the dialog with the code still open on the device? (${lastLine(out)})`,
              'pairing_failed',
            );
          }
        }
        const deadline = Date.now() + answerMs;
        for (;;) {
          const { out } = await adb('connect', serial);
          const state = await adb('-s', serial, 'get-state');
          if (state.ok && /^device$/m.test(state.out)) break;
          if (Date.now() >= deadline) {
            throw refused(
              /unauthorized|authenticate/i.test(`${out} ${state.out}`)
                ? 'the device did not accept the key: tap "Allow" on its screen, or pair it with a code'
                : `the device does not answer adb at ${serial} (${lastLine(out)})`,
              'not_authorized',
            );
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        return (await adb('-s', serial, 'shell', FACTS_SCRIPT)).out;
      } finally {
        await adb('kill-server').catch(() => undefined);
        await rm(home, { recursive: true, force: true });
      }
    },
  };
}

const lastLine = (out: string) => (out.split('\n').filter(Boolean).pop() ?? 'no output').slice(0, 200);
