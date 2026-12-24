import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { parseExternalSecretRef, type Secret } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { Redactor } from '../redact.js';
import type { ExternalSecrets } from './external.js';
import { MASTER_KEY_BYTES } from './key.js';

/** Format tag of stored values: `v1.<base64url(iv | tag | ciphertext)>`. */
const FORMAT = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface SecretVaultOptions {
  repos: Pick<Repositories, 'secrets' | 'projects'>;
  key: Buffer;
  /** Every stored value is registered here, so logs, events and transcripts redact it. */
  redactor?: Redactor;
}

export interface SecretWrite {
  name: string;
  value: string;
  /** Project ULIDs; kept on replace when undefined. */
  project_ids?: string[];
  /** `<kind>:<id>` of the user a pasted value was stored for; kept on replace when undefined. */
  created_for?: string;
}

/**
 * Secrets vault (SPEC §12): AES-256-GCM with the master key; the secret name is bound as additional authenticated
 * data, so a value copied to another row does not decrypt. Values are write-only through the API; `reveal` and
 * `valuesForProject` are for the runtime (env injection), which checks project scoping.
 */
export class SecretVault {
  readonly redactor: Redactor;
  private readonly repos: SecretVaultOptions['repos'];
  private readonly cipher: ValueCipher;
  readonly runGit: RunGitCipher;
  readonly pipelineReplaced: PipelineReplacedCipher;
  /** Plain values currently registered with the redactor, by secret name. */
  private readonly registered = new Map<string, string>();
  /** Resolver of external refs `<integration>:<mount>/<path>#<key>` (task VM-852), attached once integrations exist. */
  private external: Pick<ExternalSecrets, 'peek' | 'resolve' | 'problem'> | undefined;

  constructor(opts: SecretVaultOptions) {
    if (opts.key.length !== MASTER_KEY_BYTES) throw new Error(`master key must be ${MASTER_KEY_BYTES} bytes`);
    this.repos = opts.repos;
    const key = Buffer.from(opts.key);
    this.cipher = new ValueCipher(key);
    this.runGit = new RunGitCipher(key);
    this.pipelineReplaced = new PipelineReplacedCipher(key);
    this.redactor = opts.redactor ?? new Redactor();
  }

  /**
   * Registers every stored value with the redactor (call once at startup). Returns the names that cannot be
   * decrypted with this key (wrong master key or corrupted rows); they stay stored and unusable, nothing crashes.
   */
  loadRedactions(): { loaded: number; unreadable: string[] } {
    const unreadable: string[] = [];
    let loaded = 0;
    for (const s of this.repos.secrets.list()) {
      const value = this.tryDecrypt(s.name);
      if (value === undefined) unreadable.push(s.name);
      else {
        this.register(s.name, value);
        loaded++;
      }
    }
    return { loaded, unreadable };
  }

  /** Attaches the resolver of external secret refs (VM-852). */
  attachExternal(external: Pick<ExternalSecrets, 'peek' | 'resolve' | 'problem'>): void {
    this.external = external;
  }

  /**
   * Plain value of a vault secret or an external ref, waiting for the backend when the cached value is stale (VM-852).
   * Same errors as {@link reveal}; an external ref adds 503 when its backend is down.
   */
  async resolve(name: string, opts: { projectId?: string | null } = {}): Promise<string> {
    if (parseExternalSecretRef(name)) return this.externalOf(name).resolve(name, opts);
    return this.reveal(
      name,
      opts.projectId === null ? {} : { ...(opts.projectId ? { projectId: opts.projectId } : {}) },
    );
  }

  /**
   * Why `name` cannot be referenced by a stored setting (write-time check, VM-1217): a vault secret must exist; an
   * external ref needs an existing `secrets` integration. null = fine.
   */
  refProblem(name: string): string | null {
    if (!parseExternalSecretRef(name)) return this.get(name) ? null : `secret ${name} is not in the vault`;
    if (!this.external) return `secret ${name}: no secrets integrations on this master`;
    return this.external.problem(name);
  }

  private externalOf(name: string): Pick<ExternalSecrets, 'peek' | 'resolve' | 'problem'> {
    if (!this.external) throw HttpError.notFound(`secret ${name}: no secrets integrations on this master`);
    return this.external;
  }

  list(): Secret[] {
    return this.repos.secrets.list();
  }

  /** Metadata of one secret (never the value). */
  get(name: string): Secret | undefined {
    return this.repos.secrets.get(name);
  }

  put(input: SecretWrite): Secret {
    const meta = this.repos.secrets.put({
      name: input.name,
      value_enc: this.encrypt(input.name, input.value),
      ...(input.project_ids ? { project_ids: [...new Set(input.project_ids)] } : {}),
      ...(input.created_for ? { created_for: input.created_for } : {}),
    });
    this.register(input.name, input.value);
    return meta;
  }

  /**
   * Renames a secret (task VM-105): the value is decrypted and encrypted again under the new name (the name is the
   * AEAD's additional data). 404 for an unknown name, 409 when `to` is taken, 500 when the value cannot be decrypted.
   * Only the vault row moves; the references are the caller's ({@link InlineSecrets.rename}).
   */
  rename(from: string, to: string): Secret {
    if (!this.repos.secrets.get(from)) throw HttpError.notFound('secret not found');
    if (this.repos.secrets.get(to))
      throw HttpError.conflict(`secret ${to} already exists`, { reason: 'exists', field: 'name' });
    const value = this.tryDecrypt(from);
    if (value === undefined) {
      throw new HttpError(500, 'internal', 'secret cannot be decrypted (wrong master key or corrupted); set it again');
    }
    const moved = this.repos.secrets.rename(from, to, this.encrypt(to, value))!;
    this.registered.delete(from);
    this.register(to, value);
    return moved;
  }

  delete(name: string): boolean {
    const deleted = this.repos.secrets.delete(name);
    // Keep redacting the old value: it may still sit in a running container's env or in a transcript being written.
    return deleted;
  }

  /**
   * Plain value for the runtime. With `projectId`, the secret must be scoped to that project (403 otherwise).
   * Throws 404 for an unknown name and 500 `internal` when the master key does not match. An external ref (VM-852)
   * answers its cached value or 503 (see {@link ExternalSecrets.peek}); async callers use {@link resolve}.
   */
  reveal(name: string, opts: { projectId?: string } = {}): string {
    // An external ref (VM-852): the cached value, else 503 while it is read (scoping = the integration's projects).
    if (parseExternalSecretRef(name)) return this.externalOf(name).peek(name, opts);
    const meta = this.repos.secrets.get(name);
    if (!meta) throw HttpError.notFound('secret not found');
    if (opts.projectId !== undefined && !meta.project_ids.includes(opts.projectId)) {
      throw new HttpError(403, 'forbidden', 'secret is not available to this project');
    }
    const value = this.tryDecrypt(name);
    if (value === undefined) {
      throw new HttpError(500, 'internal', 'secret cannot be decrypted (wrong master key or corrupted)');
    }
    this.register(name, value);
    return value;
  }

  /** All readable secrets scoped to a project, as `{NAME: value}` (unreadable ones are skipped and reported). */
  valuesForProject(projectId: string): { values: Record<string, string>; unreadable: string[] } {
    const values: Record<string, string> = {};
    const unreadable: string[] = [];
    for (const s of this.repos.secrets.listForProject(projectId)) {
      const value = this.tryDecrypt(s.name);
      if (value === undefined) unreadable.push(s.name);
      else {
        this.register(s.name, value);
        values[s.name] = value;
      }
    }
    return { values, unreadable };
  }

  private register(name: string, value: string): void {
    const previous = this.registered.get(name);
    if (previous === value) return;
    // The previous value stays registered too (it may still appear in output produced before the change).
    this.registered.set(name, value);
    this.redactor.addSecret(value);
  }

  private encrypt(name: string, value: string): string {
    return this.cipher.encrypt(name, value);
  }

  private tryDecrypt(name: string): string | undefined {
    return this.cipher.decrypt(name, this.repos.secrets.getValue(name));
  }
}

/** Encrypted runtime records use the vault key with a separate authenticated context. */
export class RunGitCipher {
  private readonly cipher: ValueCipher;
  constructor(key: Buffer = randomBytes(MASTER_KEY_BYTES)) {
    this.cipher = new ValueCipher(key);
  }
  seal(runId: string, value: string): string {
    return this.cipher.encrypt(`run-git:\0${runId}`, value);
  }
  open(runId: string, stored: string): string | undefined {
    return this.cipher.decrypt(`run-git:\0${runId}`, stored);
  }
}

/** Seals what a pipeline run's deploy steps replaced (VM-2264) with the vault key, in a context of its own. */
export class PipelineReplacedCipher {
  private readonly cipher: ValueCipher;
  constructor(key: Buffer = randomBytes(MASTER_KEY_BYTES)) {
    this.cipher = new ValueCipher(key);
  }
  seal(runId: string, value: string): string {
    return this.cipher.encrypt(`pipeline-replaced:\0${runId}`, value);
  }
  open(runId: string, stored: string): string | undefined {
    return this.cipher.decrypt(`pipeline-replaced:\0${runId}`, stored);
  }
}

class ValueCipher {
  constructor(private readonly key: Buffer) {}
  encrypt(name: string, value: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(name, 'utf8'));
    const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `${FORMAT}.${Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url')}`;
  }

  decrypt(name: string, stored: string | undefined): string | undefined {
    if (stored === undefined || !stored.startsWith(`${FORMAT}.`)) return undefined;
    const raw = Buffer.from(stored.slice(FORMAT.length + 1), 'base64url');
    if (raw.length < IV_BYTES + TAG_BYTES) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(name, 'utf8'));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }
  }
}
