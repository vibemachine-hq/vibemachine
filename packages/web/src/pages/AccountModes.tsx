/**
 * Which kinds of runs an account may take (VM-2845; SPEC §17.44, `run_modes` of its ai integration, owner-only): the
 * "Use for" boxes of Edit account, the line under a limited account's name in the pool, and the warning about kinds of
 * runs that no account takes. None or all chosen = no limit, stored as null.
 */
import { SESSION_MODES, type Account, type Integration, type SessionMode } from '@vibem/shared';

type Row = Pick<Integration, 'id' | 'run_modes'>;

/** The choice as it is stored: in the order of the session modes, null for no limit. */
export function storedModes(modes: readonly SessionMode[]): SessionMode[] | null {
  const list = SESSION_MODES.filter((m) => modes.includes(m));
  return list.length === 0 || list.length === SESSION_MODES.length ? null : list;
}

/** The modes the account is limited to; null = every kind of run (also without a record of its own). */
export const limitOf = (id: string, rows: readonly Row[] | undefined): SessionMode[] | null =>
  storedModes(rows?.find((r) => r.id === id)?.run_modes ?? []);

/** The kinds of runs that no enabled account may take; none while there is no enabled account at all. */
export function unservedModes(
  accounts: readonly Pick<Account, 'id' | 'enabled'>[],
  rows: readonly Row[] | undefined,
): SessionMode[] {
  const limits = accounts.filter((a) => a.enabled !== false).map((a) => limitOf(a.id, rows));
  if (!limits.length) return [];
  return SESSION_MODES.filter((m) => !limits.some((l) => l === null || l.includes(m)));
}

/** `No enabled account may take test and merge runs: they cannot start until one is allowed.` */
export function unservedText(modes: readonly SessionMode[]): string | null {
  if (!modes.length) return null;
  const list = modes.length === 1 ? modes[0] : `${modes.slice(0, -1).join(', ')} and ${modes.at(-1)}`;
  return `No enabled account may take ${list} runs: they cannot start until one is allowed.`;
}

/**
 * What Edit account says about a choice: kinds of runs that no account takes, else those that no account of this
 * provider takes (they need a model of another provider).
 */
export function choiceWarning(
  account: Pick<Account, 'id' | 'enabled' | 'provider'>,
  others: readonly Pick<Account, 'id' | 'enabled' | 'provider'>[],
  rows: readonly Row[] | undefined,
): string | null {
  const all = unservedText(unservedModes([account, ...others], rows));
  if (all || account.enabled === false) return all;
  const own = unservedModes([account, ...others.filter((o) => o.provider === account.provider)], rows);
  return own.length
    ? `No ${account.provider} account is left for: ${own.join(', ')}. Those runs need a model of another provider.`
    : null;
}

/** Under the name of a limited account in the pool; nothing for one that takes every run. */
export function AccountLimit({ limit }: { limit: readonly SessionMode[] | null }) {
  if (!limit) return null;
  return (
    <div className="text-[11px] text-tx2" title="Set under Use for in Edit. dev includes research and design tasks.">
      {`only ${limit.join(', ')}`}
    </div>
  );
}

/** The "Use for" boxes of Edit account; `refused` = why the reader may not change them. */
export function UseForField({
  value,
  onChange,
  warning,
  refused,
}: {
  value: readonly SessionMode[];
  onChange: (modes: SessionMode[]) => void;
  /** What the choice leaves without an account. */
  warning: string | null;
  refused: string | null;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2" disabled={refused !== null}>
      <legend className="mb-1">Use for</legend>
      <div className="flex flex-wrap gap-1.5">
        {SESSION_MODES.map((m) => {
          const checked = value.includes(m);
          return (
            <label
              key={m}
              className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] max-md:h-11 ${
                checked ? 'border-ac bg-s2 text-tx' : 'border-bd bg-s1 text-tx2'
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) =>
                  onChange(SESSION_MODES.filter((x) => (x === m ? e.target.checked : value.includes(x))))
                }
              />
              {m}
            </label>
          );
        })}
      </div>
      <span className="text-tx3">
        {storedModes(value)
          ? 'Only these kinds of runs use the account. dev includes research and design tasks.'
          : 'None chosen: every kind of run may use the account. dev includes research and design tasks.'}
      </span>
      {refused ? <span>{refused}</span> : null}
      {warning ? <span className="text-yellow">{warning}</span> : null}
    </fieldset>
  );
}
