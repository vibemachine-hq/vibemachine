// Zod-free (the CLI's light entry exports it).
/**
 * Header of a session's write call (task VM-1767): what the owner reads on the `owner_action` card the master files
 * when the call turns out to be owner-only — `why` (the session's reason), `command` (the CLI command line), `title`.
 * URI-encoded JSON; see {@link encodeCallContext}.
 */
export const CALL_CONTEXT_HEADER = 'x-vibem-call-context';

/** What a session says about a write call, for an owner_action card (VM-1767). */
export interface CallContext {
  why?: string;
  command?: string;
  title?: string;
}

/** Longest text of each {@link CallContext} field (characters). */
const CALL_CONTEXT_MAX = 2000;
/**
 * Longest encoded form of each field (bytes of the header value, VM-2006): a CJK character or an emoji takes up to 12
 * bytes URI-encoded, so 2000 of them alone passed the server's 16 KiB header limit and the write failed with 431.
 * Three fields stay below 8 KiB together.
 */
const CALL_CONTEXT_FIELD_BYTES = 2500;

const encodedSize = (v: string): number => encodeURIComponent(JSON.stringify(v)).length;

/** `v` cut (on code points, with `…`) so its encoded form fits {@link CALL_CONTEXT_FIELD_BYTES}. */
function fitEncoded(v: string): string {
  if (encodedSize(v) <= CALL_CONTEXT_FIELD_BYTES) return v;
  const chars = Array.from(v);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodedSize(`${chars.slice(0, mid).join('')}…`) <= CALL_CONTEXT_FIELD_BYTES) lo = mid;
    else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join('')}…`;
}

/**
 * The {@link CALL_CONTEXT_HEADER} value, undefined when there is nothing to say. Bounded in bytes, so the header never
 * makes a write fail (VM-2006).
 */
export function encodeCallContext(ctx: CallContext): string | undefined {
  const out: CallContext = {};
  for (const k of ['why', 'command', 'title'] as const) {
    const v = ctx[k]?.trim();
    if (v) out[k] = fitEncoded(v.slice(0, CALL_CONTEXT_MAX));
  }
  return Object.keys(out).length > 0 ? encodeURIComponent(JSON.stringify(out)) : undefined;
}

/** A {@link CALL_CONTEXT_HEADER} value read back; anything malformed counts as nothing said. */
export function decodeCallContext(header: string | string[] | undefined): CallContext {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: CallContext = {};
  for (const k of ['why', 'command', 'title'] as const) {
    const v = (parsed as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, CALL_CONTEXT_MAX);
  }
  return out;
}
