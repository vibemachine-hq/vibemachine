/**
 * Moving the vault to another master (task VM-1481, API.md `POST /secrets/export|import`): every vault secret — name,
 * value and project scopes (by id and slug) — goes into one JSON file whose payload is encrypted with AES-256-GCM under
 * a key derived from the owner's passphrase with scrypt. The readable header (format, KDF parameters, salt, cipher) is
 * the AEAD's additional data, so a changed parameter fails like a wrong passphrase. Nothing here logs or stores the
 * passphrase or a value; the routes are owner-only and never opened to controllers (`danger.ts`).
 *
 * Import matches projects by slug, then by id (a fresh master has new ids); projects not found are reported and the
 * secret is stored without them. A project's SSH deploy key is named after the project's id: it is stored under the id
 * the project has here, and left out while the project is missing (VM-2458). `created_for` goes along, so an
 * auto-created secret still rotates and is cleaned up. Existing names are skipped unless `replace`; the master's own generated keys (answer
 * buttons, Web Push) are never exported or imported — a new master makes its own.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt, type ScryptOptions } from 'node:crypto';
import type {
  SecretsExportResult,
  SecretsFile,
  SecretsImportItem,
  SecretsImportRequest,
  SecretsImportResult,
} from '@vibem/shared';
import { SECRET_NAME_PATTERN, SECRET_VALUE_MAX, SECRETS_PASSPHRASE_MIN } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { HttpError } from '../errors.js';
import { deployKeyProject, deployKeySecret } from '../git/ssh.js';
import { ANSWER_KEY_SECRET } from '../push/ntfy.js';
import { VAPID_SECRET } from '../push/service.js';
import type { SecretVault, SecretWrite } from './vault.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** scrypt cost of new files: 64 MiB, ~0.3 s on the reference board (OWASP: N=2^16, r=8, p=2). */
export const DEFAULT_SECRETS_KDF = { n: 2 ** 16, r: 8, p: 2 } as const;
/** Upper bounds accepted on import, so a crafted file cannot make the master spend unbounded memory or CPU. */
const MAX_N = 2 ** 20;
const MAX_R = 32;
const MAX_P = 16;
const MAX_KDF_MEMORY = 256 * 1024 * 1024;

/** Keys the master generates itself: a new master makes its own (VM-1248). */
const SYSTEM_SECRETS = new Set([ANSWER_KEY_SECRET, VAPID_SECRET]);

interface ProjectRef {
  id: string;
  slug: string | null;
}

interface PayloadSecret {
  name: string;
  value: string;
  projects: ProjectRef[];
  /** The project whose SSH deploy key this is (VM-2458; files from before it have only the id in the name). */
  deploy_key_of?: ProjectRef;
  /** `<kind>:<id>` of the user a pasted value created it for (VM-2458; absent = by hand or an older file). */
  created_for?: string;
}

interface Payload {
  v: 1;
  secrets: PayloadSecret[];
}

const isProjectRef = (p: ProjectRef | null | undefined): boolean =>
  typeof p?.id === 'string' && (p.slug === null || typeof p.slug === 'string');

export interface SecretTransferDeps {
  vault: Pick<SecretVault, 'list' | 'get' | 'put' | 'reveal'>;
  repos: Pick<Repositories, 'projects'>;
  events?: Pick<EventBus, 'publish' | 'atomic'>;
  /** scrypt cost of exports (tests use a cheap one). */
  kdf?: { n: number; r: number; p: number };
  now?: () => Date;
}

function deriveKey(passphrase: string, salt: Buffer, kdf: { n: number; r: number; p: number }): Promise<Buffer> {
  const opts: ScryptOptions = { N: kdf.n, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.n * kdf.r * (kdf.p + 1) + 1024 * 1024 };
  return new Promise((resolve, reject) =>
    scrypt(passphrase.normalize('NFC'), salt, KEY_BYTES, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** The header bound as additional data, in a fixed key order. */
function headerAad(file: Omit<SecretsFile, 'data'>): Buffer {
  const { format, version, created_at, kdf, cipher } = file;
  return Buffer.from(
    JSON.stringify({
      format,
      version,
      created_at,
      kdf: { name: kdf.name, n: kdf.n, r: kdf.r, p: kdf.p, salt: kdf.salt },
      cipher,
    }),
    'utf8',
  );
}

function checkKdf(kdf: SecretsFile['kdf']): void {
  const powerOfTwo = (kdf.n & (kdf.n - 1)) === 0 && kdf.n >= 2;
  if (!powerOfTwo || kdf.n > MAX_N || kdf.r > MAX_R || kdf.p > MAX_P || 128 * kdf.n * kdf.r > MAX_KDF_MEMORY) {
    throw HttpError.badRequest('the secrets file asks for scrypt parameters out of the accepted range');
  }
}

export class SecretTransfer {
  constructor(private readonly deps: SecretTransferDeps) {}

  /** Encrypts every readable vault secret into one file (event `secret.exported`, names only). */
  async export(passphrase: string, actor: string): Promise<SecretsExportResult> {
    if (passphrase.length < SECRETS_PASSPHRASE_MIN) {
      throw HttpError.badRequest(`the passphrase needs at least ${SECRETS_PASSPHRASE_MIN} characters`);
    }
    const payload: Payload = { v: 1, secrets: [] };
    const skipped: string[] = [];
    const unreadable: string[] = [];
    for (const s of this.deps.vault.list()) {
      if (SYSTEM_SECRETS.has(s.name)) {
        skipped.push(s.name);
        continue;
      }
      let value: string;
      try {
        value = this.deps.vault.reveal(s.name);
      } catch {
        unreadable.push(s.name);
        continue;
      }
      const ref = (id: string): ProjectRef => ({ id, slug: this.deps.repos.projects.get(id)?.slug ?? null });
      const keyOf = deployKeyProject(s.name);
      payload.secrets.push({
        name: s.name,
        value,
        projects: s.project_ids.map(ref),
        ...(keyOf !== undefined ? { deploy_key_of: ref(keyOf) } : {}),
        ...(s.created_for ? { created_for: s.created_for } : {}),
      });
    }
    const kdf = this.deps.kdf ?? DEFAULT_SECRETS_KDF;
    const salt = randomBytes(16);
    const head: Omit<SecretsFile, 'data'> = {
      format: 'vibem-secrets',
      version: 1,
      created_at: (this.deps.now?.() ?? new Date()).toISOString(),
      kdf: { name: 'scrypt', n: kdf.n, r: kdf.r, p: kdf.p, salt: salt.toString('base64url') },
      cipher: 'aes-256-gcm',
    };
    const key = await deriveKey(passphrase, salt, kdf);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(headerAad(head));
    const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    key.fill(0);
    const file: SecretsFile = { ...head, data: Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url') };
    const names = payload.secrets.map((s) => s.name);
    this.deps.events?.publish({
      type: 'secret.exported',
      actor,
      summary: `${names.length} secret${names.length === 1 ? '' : 's'} exported to a passphrase-encrypted file`,
      data: { names, count: names.length },
    });
    return { file, count: names.length, skipped, unreadable };
  }

  /** Decrypts a file and plans (or applies) its secrets (event `secret.imported` when applied). */
  async import(req: SecretsImportRequest, actor: string): Promise<SecretsImportResult> {
    const payload = await this.decrypt(req.file, req.passphrase);
    const items: { item: SecretsImportItem; write: SecretWrite }[] = [];
    const find = (ref: ProjectRef) =>
      (ref.slug ? this.deps.repos.projects.getBySlug(ref.slug) : undefined) ?? this.deps.repos.projects.get(ref.id);
    for (const s of payload.secrets) {
      const project_ids: string[] = [];
      const projects: string[] = [];
      const missing: string[] = [];
      for (const ref of s.projects) {
        const found = find(ref);
        if (found) {
          if (!project_ids.includes(found.id)) {
            project_ids.push(found.id);
            projects.push(found.slug);
          }
        } else missing.push(ref.slug ?? ref.id);
      }
      let name = s.name;
      let homeless = false;
      const keyOf = deployKeyProject(s.name);
      if (keyOf !== undefined) {
        // A deploy key is never scoped to its project (it must not enter a run's env); the item only names it.
        const ref = s.deploy_key_of ?? { id: keyOf, slug: null };
        const project = find(ref);
        project_ids.length = projects.length = missing.length = 0;
        if (project) {
          name = deployKeySecret(project.id);
          projects.push(project.slug);
        } else {
          homeless = true;
          missing.push(ref.slug ?? ref.id);
        }
      }
      const verdict: Pick<SecretsImportItem, 'action' | 'reason'> = SYSTEM_SECRETS.has(name)
        ? { action: 'skip', reason: 'system' }
        : homeless
          ? { action: 'skip', reason: 'missing_project' }
          : !this.deps.vault.get(name)
            ? { action: 'create' }
            : req.replace
              ? { action: 'replace' }
              : { action: 'skip', reason: 'exists' };
      items.push({
        item: { name, ...verdict, projects, missing_projects: missing },
        write: {
          name,
          value: s.value,
          project_ids,
          // A replaced secret stays whose it is here.
          ...(s.created_for && verdict.action === 'create' ? { created_for: s.created_for } : {}),
        },
      });
    }
    const dry = req.dry_run === true;
    const named = (a: SecretsImportItem['action']) =>
      items.filter(({ item }) => item.action === a).map(({ item }) => item.name);
    if (!dry) {
      const apply = () => {
        for (const { item, write } of items) if (item.action !== 'skip') this.deps.vault.put(write);
        const created = named('create');
        const replaced = named('replace');
        this.deps.events?.publish({
          type: 'secret.imported',
          actor,
          summary:
            `secrets imported: ${created.length} created, ${replaced.length} replaced, ` +
            `${items.length - created.length - replaced.length} skipped`,
          data: { created, replaced, skipped: named('skip') },
        });
      };
      if (this.deps.events) this.deps.events.atomic(apply);
      else apply();
    }
    return {
      dry_run: dry,
      items: items.map(({ item }) => item),
      created: named('create').length,
      replaced: named('replace').length,
      skipped: named('skip').length,
    };
  }

  private async decrypt(file: SecretsFile, passphrase: string): Promise<Payload> {
    checkKdf(file.kdf);
    const salt = Buffer.from(file.kdf.salt, 'base64url');
    const raw = Buffer.from(file.data, 'base64url');
    const wrong = () => HttpError.badRequest('wrong passphrase or damaged secrets file', { reason: 'decrypt_failed' });
    if (salt.length < 8 || raw.length < IV_BYTES + TAG_BYTES) throw wrong();
    const key = await deriveKey(passphrase, salt, file.kdf);
    let text: string;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(headerAad(file));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      text = Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw wrong();
    } finally {
      key.fill(0);
    }
    const payload = JSON.parse(text) as Payload;
    if (payload?.v !== 1 || !Array.isArray(payload.secrets)) throw wrong();
    for (const s of payload.secrets) {
      const ok =
        typeof s?.name === 'string' &&
        SECRET_NAME_PATTERN.test(s.name) &&
        typeof s.value === 'string' &&
        s.value.length <= SECRET_VALUE_MAX &&
        Array.isArray(s.projects) &&
        s.projects.every(isProjectRef) &&
        (s.deploy_key_of === undefined || isProjectRef(s.deploy_key_of)) &&
        (s.created_for === undefined || typeof s.created_for === 'string');
      if (!ok) throw HttpError.badRequest('the secrets file holds an entry that is not a valid secret');
    }
    return payload;
  }
}
