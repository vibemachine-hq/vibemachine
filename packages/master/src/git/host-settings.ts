/**
 * What the repo settings of every git host share (VM-3118, VM-3190): reading call by call, so one that is refused leaves
 * the others readable, and sending so that a refused setting never stops the rest and nothing more is tried after an
 * answer that was none.
 */
import type {
  RepoSettingChanges,
  RepoSettingFailure,
  RepoSettingKey,
  RepoSettingState,
  RepoSettingValue,
} from '@vibem/shared';
import { GitProviderError } from './provider.js';

export type HostObject = Record<string, unknown>;

/** A call to the host below the repo's own path; it throws {@link GitProviderError}. */
export type RepoCall = <T = HostObject>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<T | undefined>;

/** The host's words for an error, with what the credential lacks (`need`) when they say so. */
export type Reason = (err: GitProviderError, need: string) => string;
export type Target = Pick<RepoSettingFailure, 'setting' | 'name'>;

/** The host refused the change for a reason found here, not by asking it. */
export class RefusedSetting extends GitProviderError {
  constructor(message: string) {
    super('invalid', message);
  }
}

export const sameValue = (a: RepoSettingValue, b: RepoSettingValue) => JSON.stringify(a) === JSON.stringify(b);
export const keysOf = <K extends RepoSettingKey>(o: Partial<Record<K, unknown>>) => Object.keys(o) as K[];

/** The repo as the host describes it, or null when there is none. */
export async function repoOrNull(call: RepoCall): Promise<HostObject | null> {
  try {
    return (await call('GET', '')) ?? null;
  } catch (err) {
    if (err instanceof GitProviderError && err.status === 404) return null;
    throw err;
  }
}

/** Collects the states of a repo's settings; with `only` the calls for the others are left out. */
export class SettingsReader {
  readonly states: RepoSettingState[] = [];
  constructor(
    private readonly reason: Reason,
    private readonly only?: readonly RepoSettingKey[],
  ) {}

  wants(...settings: RepoSettingKey[]): boolean {
    return !this.only || settings.some((k) => this.only!.includes(k));
  }
  ok(setting: RepoSettingKey, value: RepoSettingValue): void {
    this.states.push({ setting, state: 'ok', value, reason: null });
  }
  without(state: 'unreadable' | 'unsupported', settings: readonly RepoSettingKey[], reason: string): void {
    for (const setting of settings) this.states.push({ setting, state, value: null, reason });
  }
  /**
   * One refused read leaves the others readable; no answer at all is the caller's error. `also`: settings whose own
   * read needs the answer of this one.
   */
  async read(
    settings: readonly RepoSettingKey[],
    need: string,
    fn: () => Promise<void>,
    also: readonly RepoSettingKey[] = [],
  ): Promise<void> {
    if (!this.wants(...settings, ...also)) return;
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof GitProviderError) || err.code === 'unavailable') throw err;
      this.without('unreadable', settings, this.reason(err, need));
    }
  }
}

/** Sends changes one call at a time and collects what was not applied. */
export class SettingsWriter {
  readonly failures: RepoSettingFailure[] = [];
  private down: string | null = null;
  constructor(
    private readonly changes: RepoSettingChanges,
    private readonly reason: Reason,
    private readonly notKeptReason: string,
  ) {}

  /** The host accepted the request and kept the old value. */
  notKept(target: Target): void {
    this.failures.push({ ...target, outcome: 'refused', reason: this.notKeptReason });
  }

  /** The named ones of `settings`; what is switched on first: hosts want at least one merge method at any time. */
  private named<K extends RepoSettingKey>(settings: readonly K[]): K[] {
    return settings
      .filter((k) => this.changes[k] !== undefined)
      .sort((a, b) => Number(this.changes[a] === false) - Number(this.changes[b] === false));
  }

  /** Settings of one call: all in one request, or one by one when the host refuses it. */
  async group<K extends RepoSettingKey>(
    settings: readonly K[],
    need: string,
    send: (settings: K[]) => Promise<void>,
  ): Promise<void> {
    const named = this.named(settings);
    if (!named.length) return;
    if (this.down) return this.skip(named.map((setting) => ({ setting })));
    try {
      await send(named);
    } catch (err) {
      if (named.length === 1 || !(err instanceof GitProviderError) || err.code === 'unavailable') {
        this.fail(
          named.map((setting) => ({ setting })),
          err,
          need,
        );
        return;
      }
      await this.each(
        named.map((setting) => ({ setting })),
        need,
        (t) => send([t.setting as K]),
      );
    }
  }

  /** Targets with a request of their own each. */
  async each(targets: readonly Target[], need: string, send: (t: Target) => Promise<void>): Promise<void> {
    for (const t of targets) {
      if (this.down) this.skip([t]);
      else
        try {
          await send(t);
        } catch (err) {
          this.fail([t], err, need);
        }
    }
  }

  entries(setting: 'variables' | 'secrets'): Target[] {
    return Object.keys(this.changes[setting] ?? {}).map((name) => ({ setting, name }));
  }

  private fail(targets: Target[], err: unknown, need: string): void {
    if (!(err instanceof GitProviderError)) throw err;
    // No clear answer: the change may have been made, and asking on makes no sense.
    const unclear = err.code === 'unavailable';
    if (unclear) this.down = err.message;
    for (const t of targets)
      this.failures.push({ ...t, outcome: unclear ? 'failed' : 'refused', reason: this.reason(err, need) });
  }
  private skip(targets: Target[]): void {
    for (const t of targets) this.failures.push({ ...t, outcome: 'failed', reason: `not tried: ${this.down}` });
  }
}

/** A setting in the host's description of the repo. */
export interface HostField {
  /** undefined = the host does not show it. */
  read: (repo: HostObject) => RepoSettingValue | undefined;
  /** The fields to send; it throws {@link RefusedSetting} for a value the host does not have. */
  write: (value: RepoSettingValue) => HostObject;
}
export type HostFields = Partial<Record<RepoSettingKey, HostField>>;

/** A field that holds the value as the model has it; a missing text is empty. */
export const plainField = (name: string, kind: 'text' | 'switch'): HostField => ({
  read: (repo) => {
    const v = repo[name];
    if (kind === 'text') return v === null ? '' : typeof v === 'string' ? v : undefined;
    return typeof v === 'boolean' ? v : undefined;
  },
  write: (value) => ({ [name]: value }),
});

export function readFields(reader: SettingsReader, repo: HostObject, fields: HostFields, hidden: string): void {
  for (const setting of keysOf(fields)) {
    const value = fields[setting]!.read(repo);
    if (value === undefined) reader.without('unreadable', [setting], hidden);
    else reader.ok(setting, value);
  }
}

/** Sends the named ones of `fields`; `send` answers the repo after the change. */
export function writeFields(
  writer: SettingsWriter,
  changes: RepoSettingChanges,
  fields: HostFields,
  need: string,
  send: (body: HostObject) => Promise<HostObject | undefined>,
): Promise<void> {
  return writer.group(keysOf(fields), need, async (settings) => {
    const valueOf = (k: RepoSettingKey) => changes[k] as RepoSettingValue;
    const body = Object.assign({}, ...settings.map((k) => fields[k]!.write(valueOf(k)))) as HostObject;
    const repo = (await send(body)) ?? {};
    for (const setting of settings) {
      const now = fields[setting]!.read(repo);
      if (now !== undefined && !sameValue(now, valueOf(setting))) writer.notKept({ setting });
    }
  });
}

/** A CI variable of a host that keeps variables and secrets in one list. */
export interface ListedVariable {
  name: string;
  secret: boolean;
  /** Left out for a secret, even where the host shows it. */
  value?: string;
  /** How the host addresses it. */
  id: string;
}
export interface VariableList {
  list(): Promise<ListedVariable[]>;
  create(name: string, value: string, secret: boolean): Promise<string>;
  update(v: ListedVariable, value: string): Promise<void>;
  remove(v: ListedVariable): Promise<void>;
}

export function readVariableList(reader: SettingsReader, need: string, vars: VariableList): Promise<void> {
  return reader.read(['variables', 'secrets'], need, async () => {
    const all = await vars.list();
    const plain = all.filter((v) => !v.secret);
    reader.ok('variables', Object.fromEntries(plain.map((v) => [v.name, v.value ?? ''])));
    reader.ok(
      'secrets',
      all
        .filter((v) => v.secret)
        .map((v) => v.name)
        .sort(),
    );
  });
}

export async function writeVariableList(
  writer: SettingsWriter,
  changes: RepoSettingChanges,
  need: string,
  vars: VariableList,
): Promise<void> {
  let known: Map<string, ListedVariable> | undefined;
  await writer.each([...writer.entries('variables'), ...writer.entries('secrets')], need, async (t) => {
    const secret = t.setting === 'secrets';
    const name = t.name!;
    const value = (secret ? changes.secrets : changes.variables)![name] ?? null;
    known ??= new Map((await vars.list()).map((v) => [v.name, v]));
    const now = known.get(name);
    // One list at the host: a secret is never turned into a readable variable, nor the other way round.
    if (now && now.secret !== secret)
      throw new RefusedSetting(
        `the host has a CI ${now.secret ? 'secret' : 'variable'} of this name already: remove that first`,
      );
    if (value === null) {
      if (now) await vars.remove(now);
      known.delete(name);
    } else if (now) await vars.update(now, value);
    else known.set(name, { name, secret, id: await vars.create(name, value, secret) });
  });
}
