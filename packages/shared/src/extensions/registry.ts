/**
 * Extension registry (SPEC §17.4). Core code depends on the interfaces in this folder only; implementations
 * (built-ins at startup, fakes in tests, later plugins) are registered by kind + name and looked up by name or by
 * capability. See docs/EXTENDING.md.
 */
import type { ArtifactStore } from './artifacts.js';
import type { ContextProvider } from './context.js';
import type { GitProvider } from './git.js';
import type { IntegrationStrategy } from './integration.js';
import type { IntegrationAdapter } from './integration-adapter.js';
import type { NotificationChannel } from './notification.js';
import type { ProviderAdapter } from './provider-adapter.js';
import type { Runtime } from './runtime.js';
import type { TriggerSource } from './trigger.js';

/** Capability flags of an implementation: booleans, limits, or lists of supported values. */
export type Capabilities = Readonly<Record<string, boolean | number | string | readonly string[]>>;

/** What every extension has: a registry name unique within its kind and its capability flags. */
export interface Extension<C extends object = Capabilities> {
  readonly name: string;
  readonly capabilities: Readonly<C>;
}

/** Extension kind → interface. */
export interface ExtensionTypes {
  provider: ProviderAdapter;
  runtime: Runtime;
  git: GitProvider;
  notification: NotificationChannel;
  trigger: TriggerSource;
  artifacts: ArtifactStore;
  context: ContextProvider;
  integration: IntegrationStrategy;
  /** Integration adapters by provider (SPEC §17.44.3, VM-817). */
  adapter: IntegrationAdapter;
}
export type ExtensionKind = keyof ExtensionTypes;
export const EXTENSION_KINDS: readonly ExtensionKind[] = [
  'provider',
  'runtime',
  'git',
  'notification',
  'trigger',
  'artifacts',
  'context',
  'integration',
  'adapter',
];

const NAME = /^[a-z][a-z0-9-]{0,31}$/;

export interface RegisterOptions {
  /** Replace an implementation registered under the same name (tests, plugins overriding a built-in). */
  replace?: boolean;
  /** Built-in implementations: `registerBuiltin` skips names that are already taken. */
  builtin?: boolean;
}

export interface RegistryEntry<K extends ExtensionKind = ExtensionKind> {
  kind: K;
  name: string;
  builtin: boolean;
  impl: ExtensionTypes[K];
}

export class ExtensionRegistry {
  private readonly entries = new Map<ExtensionKind, Map<string, RegistryEntry>>();

  /** Registers `impl` under `impl.name`; a taken name throws unless `replace`. Returns the registry (chaining). */
  register<K extends ExtensionKind>(kind: K, impl: ExtensionTypes[K], opts: RegisterOptions = {}): this {
    if (!(EXTENSION_KINDS as readonly string[]).includes(kind)) throw new Error(`unknown extension kind ${kind}`);
    if (!NAME.test(impl.name)) throw new Error(`invalid ${kind} name "${impl.name}" (lowercase, digits, dashes)`);
    let byName = this.entries.get(kind);
    if (!byName) this.entries.set(kind, (byName = new Map()));
    if (byName.has(impl.name) && !opts.replace) {
      throw new Error(`${kind} "${impl.name}" is already registered`);
    }
    byName.set(impl.name, { kind, name: impl.name, builtin: opts.builtin ?? false, impl });
    return this;
  }

  /** Registers a built-in unless something (a test or plugin implementation) already uses the name. */
  registerBuiltin<K extends ExtensionKind>(kind: K, impl: ExtensionTypes[K]): this {
    if (this.has(kind, impl.name)) return this;
    return this.register(kind, impl, { builtin: true });
  }

  has(kind: ExtensionKind, name: string): boolean {
    return this.entries.get(kind)?.has(name) ?? false;
  }

  get<K extends ExtensionKind>(kind: K, name: string): ExtensionTypes[K] | undefined {
    return this.entries.get(kind)?.get(name)?.impl as ExtensionTypes[K] | undefined;
  }

  /** Like `get`, but an unknown name throws with the registered names (configuration errors at startup). */
  require<K extends ExtensionKind>(kind: K, name: string): ExtensionTypes[K] {
    const impl = this.get(kind, name);
    if (!impl) {
      const known = this.names(kind);
      throw new Error(`unknown ${kind} "${name}" (registered: ${known.length > 0 ? known.join(', ') : 'none'})`);
    }
    return impl;
  }

  /** Implementations of a kind in registration order. */
  list<K extends ExtensionKind>(kind: K): ExtensionTypes[K][] {
    return [...(this.entries.get(kind)?.values() ?? [])].map((e) => e.impl as ExtensionTypes[K]);
  }

  names(kind: ExtensionKind): string[] {
    return [...(this.entries.get(kind)?.keys() ?? [])];
  }

  /** Entries with metadata (name, builtin) for status pages. */
  describe(kind?: ExtensionKind): { kind: ExtensionKind; name: string; builtin: boolean; capabilities: object }[] {
    const kinds = kind ? [kind] : EXTENSION_KINDS;
    return kinds.flatMap((k) =>
      [...(this.entries.get(k)?.values() ?? [])].map((e) => ({
        kind: k,
        name: e.name,
        builtin: e.builtin,
        capabilities: e.impl.capabilities,
      })),
    );
  }

  /**
   * Implementations whose capabilities include all of `required`: `true` flags must be true, numbers are minimums,
   * strings must be equal or contained in a list capability.
   */
  find<K extends ExtensionKind>(
    kind: K,
    required: Partial<Record<string, boolean | number | string>>,
  ): ExtensionTypes[K][] {
    return this.list(kind).filter((impl) => satisfies(impl.capabilities as Capabilities, required));
  }
}

export function satisfies(caps: Capabilities, required: Partial<Record<string, boolean | number | string>>): boolean {
  return Object.entries(required).every(([key, want]) => {
    if (want === undefined) return true;
    const have = caps[key];
    if (typeof want === 'boolean') return have === want;
    if (typeof want === 'number') return typeof have === 'number' && have >= want;
    if (Array.isArray(have)) return have.includes(want);
    return have === want;
  });
}
