/**
 * The permission check of an integration test (task VM-1420): a GitHub App's permissions — each granted, missing or
 * at a lower level than VibeMachine needs, with the feature that uses it — and its event subscriptions; a personal
 * token's scopes in one line. Collapsed unless something is missing.
 */
import type { IntegrationTestResult } from '@vibem/shared';
import { Pill } from '../../ui/kit.js';

type Check = Pick<IntegrationTestResult, 'permissions' | 'app_events' | 'permissions_note'>;

/** `2 missing, 1 too low` / `all 10 granted`. */
export function permissionsSummary(perms: NonNullable<Check['permissions']>): string {
  const missing = perms.filter((p) => !p.ok && !p.granted).length;
  const low = perms.filter((p) => !p.ok && p.granted).length;
  if (!missing && !low) return `all ${perms.length} granted`;
  return [missing ? `${missing} missing` : '', low ? `${low} too low` : ''].filter(Boolean).join(', ');
}

export function PermissionsList({ check }: { check: Check | null | undefined }) {
  if (!check) return null;
  const perms = check.permissions ?? [];
  const events = check.app_events ?? [];
  if (perms.length === 0) {
    return check.permissions_note ? (
      <p className="text-[12px] [overflow-wrap:anywhere] text-tx2">{`Permissions: ${check.permissions_note}`}</p>
    ) : null;
  }
  const bad = perms.some((p) => !p.ok);
  const off = events.filter((e) => !e.subscribed);
  return (
    <details open={bad} className="group min-w-0 rounded-md border border-bd bg-s1 text-[12px]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 max-md:min-h-11">
        <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
          ▸
        </span>
        <span className="font-semibold">App permissions</span>
        <span className={`min-w-0 flex-1 truncate ${bad ? 'text-yellow' : 'text-tx2'}`}>
          {permissionsSummary(perms)}
        </span>
      </summary>
      <ul className="flex flex-col gap-1.5 border-t border-bd px-3 py-2" aria-label="App permissions">
        {perms.map((p) => (
          <li key={p.name} className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Pill tone={p.ok ? 'green' : p.granted ? 'yellow' : 'red'}>
                {p.ok ? 'ok' : p.granted ? 'too low' : 'missing'}
              </Pill>
              <span className="font-mono">{p.name}</span>
              <span className="font-mono text-tx3">{`${p.granted ?? 'none'} / ${p.required}`}</span>
            </div>
            <span className="text-tx2 [overflow-wrap:anywhere]">{p.feature}</span>
          </li>
        ))}
      </ul>
      {events.length ? (
        <p className="border-t border-bd px-3 py-2 text-tx2 [overflow-wrap:anywhere]">
          {`App events: ${
            events
              .filter((e) => e.subscribed)
              .map((e) => e.name)
              .join(', ') || 'none subscribed'
          }${off.length ? ` · not subscribed: ${off.map((e) => e.name).join(', ')} (repo webhooks still deliver them)` : ''}`}
        </p>
      ) : null}
    </details>
  );
}
