/**
 * The provider's Claude models (VM-2218): once a day the master reads Anthropic's Models API (`GET /v1/models`, free, no
 * tokens) with the key of an API-key account, so a new model shows in the pickers without a VibeMachine release.
 * Subscription logins have no API key: without an API-key account nothing is called and the list is empty, the pickers
 * then show the maintained catalog only. A failed read keeps the previous list and is tried again on the next tick.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseProviderModels, type Account, type ProviderModel, type ProviderModelList } from '@vibem/shared';
import type { AccountService } from '../accounts/service.js';
import { MODEL_LIST_API, type FetchLike } from './ai-accounts.js';

/** A list is read again when it is this old. */
export const MODEL_LIST_MAX_AGE_MS = 24 * 3_600_000;
/** How often the master looks whether a read is due (a failed one, a first API-key account). */
export const MODEL_LIST_TICK_MS = 3_600_000;
/** The first look after the master starts. */
export const MODEL_LIST_FIRST_MS = 60_000;
/** Pages of 1000 models followed at most. */
const MAX_PAGES = 5;

const EMPTY: ProviderModelList = { checked_at: null, models: [] };

export interface ModelListStore {
  read(): ProviderModelList | null;
  write(list: ProviderModelList): void;
}

export function memoryModelListStore(initial: ProviderModelList | null = null): ModelListStore {
  let list = initial;
  return { read: () => list, write: (l) => void (list = l) };
}

/** A JSON file (written atomically); an unreadable one counts as no list yet. */
export function fileModelListStore(file: string): ModelListStore {
  return {
    read() {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { checked_at?: unknown; models?: unknown };
        const models = parseProviderModels({ data: raw.models });
        if (!models || typeof raw.checked_at !== 'string' || Number.isNaN(Date.parse(raw.checked_at))) return null;
        return { checked_at: raw.checked_at, models };
      } catch {
        return null;
      }
    },
    write(list) {
      writeFileSync(`${file}.tmp`, JSON.stringify(list, null, 2), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
  };
}

export interface ProviderModelsOptions {
  accounts: Pick<AccountService, 'list' | 'credentialEnv'>;
  store?: ModelListStore;
  fetch?: FetchLike;
  now?: () => number;
  /** Per call; default 10 s. */
  timeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class ProviderModels {
  private readonly store: ModelListStore;
  private current: ProviderModelList;
  private running: Promise<boolean> | undefined;

  constructor(private readonly opts: ProviderModelsOptions) {
    this.store = opts.store ?? memoryModelListStore();
    this.current = this.store.read() ?? EMPTY;
  }

  /** What the pickers merge; empty while no API-key account exists, also when an older list is stored. */
  list(): ProviderModelList {
    return this.keyAccounts().length ? this.current : EMPTY;
  }

  /** Reads the list when it is due and an API-key account exists; true when a new list was stored. */
  refresh(): Promise<boolean> {
    this.running ??= this.read().finally(() => (this.running = undefined));
    return this.running;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private keyAccounts(): Account[] {
    return this.opts.accounts
      .list()
      .filter(
        (a) =>
          a.provider === 'claude' && a.kind === 'api_key' && a.secret && a.enabled !== false && a.state !== 'invalid',
      );
  }

  private async read(): Promise<boolean> {
    const at = this.current.checked_at;
    if (at && this.now() - Date.parse(at) < MODEL_LIST_MAX_AGE_MS) return false;
    for (const account of this.keyAccounts()) {
      try {
        const key = Object.values(this.opts.accounts.credentialEnv(account))[0];
        if (!key) continue;
        const models = await this.fetchAll(key);
        this.current = { checked_at: new Date(this.now()).toISOString(), models };
        this.store.write(this.current);
        return true;
      } catch (err) {
        this.opts.log?.(`model list of account ${account.name} not read`, {
          account_id: account.id,
          reason: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
      }
    }
    return false;
  }

  private async fetchAll(key: string): Promise<ProviderModel[]> {
    const f = this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const api = MODEL_LIST_API.claude;
    const models: ProviderModel[] = [];
    let after = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await f(`${api.url}?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, {
        method: 'GET',
        headers: api.headers(key),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
      if (!res.ok) throw new Error(`model list answered HTTP ${res.status}`);
      const body = await res.json?.();
      const found = parseProviderModels(body);
      if (!found) throw new Error('model list answered no list');
      models.push(...found);
      const { has_more, last_id } = body as { has_more?: unknown; last_id?: unknown };
      if (has_more !== true || typeof last_id !== 'string' || !last_id) break;
      after = last_id;
    }
    return models;
  }
}
