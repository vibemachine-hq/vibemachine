/**
 * How the built-in channels read the credentials their integration rows name (VM-2879): a stored vault secret, or an
 * external ref `<integration>:<mount>/<path>#<key>` (VM-852). An external ref is read from its backend when a
 * notification is sent, so a backend that is down is a failed delivery; whether a channel is set up never depends on
 * the backend answering.
 */
import { parseExternalSecretRef } from '@vibem/shared';

/** What the channels need of the vault; `resolve` reads external refs (without it only `reveal`'s value is used). */
export interface ChannelVault {
  get(name: string): unknown;
  reveal(name: string): string;
  resolve?(name: string): Promise<string>;
}

/**
 * Reads one secret by the name a row holds; null = none or unreadable. `optional`: the channel sends without it, so
 * a failed read does not fail the delivery.
 */
export type SecretReader = (name: string | null, opts?: { optional?: boolean }) => string | null;

const isExternal = (name: string): boolean => parseExternalSecretRef(name) !== null;

export class ChannelSecrets {
  constructor(private readonly vault: ChannelVault | undefined) {}

  /** The value now: an external ref answers its cached value, null while it has none. */
  readonly value: SecretReader = (name) => {
    if (!name || !this.vault) return null;
    if (!isExternal(name) && !this.vault.get(name)) return null;
    try {
      return this.vault.reveal(name);
    } catch {
      return null;
    }
  };

  /** Like {@link value}, but an external ref counts as there without reading it: only for "is it set up?". */
  readonly present: SecretReader = (name) => (name && this.vault && isExternal(name) ? 'external' : this.value(name));

  /**
   * What `build` makes of the secrets, its external refs read from their backends first; rejects with the backend's
   * error when a needed one cannot be read. Answers synchronously when there is nothing to wait for.
   */
  load<T>(build: (read: SecretReader) => T | null): T | null | Promise<T | null> {
    const refs = new Map<string, boolean>();
    const probe = build((name, opts) => {
      if (name && this.vault && isExternal(name)) refs.set(name, (refs.get(name) ?? true) && opts?.optional === true);
      return this.present(name);
    });
    if (!probe || refs.size === 0) return probe;
    return this.read(refs).then((values) =>
      build((name) => (name && values.has(name) ? values.get(name)! : this.value(name))),
    );
  }

  private async read(refs: ReadonlyMap<string, boolean>): Promise<Map<string, string | null>> {
    const vault = this.vault!;
    const values = new Map<string, string | null>();
    await Promise.all(
      [...refs].map(async ([ref, optional]) => {
        try {
          values.set(ref, vault.resolve ? await vault.resolve(ref) : vault.reveal(ref));
        } catch (err) {
          if (!optional) throw err;
          values.set(ref, null);
        }
      }),
    );
    return values;
  }
}
