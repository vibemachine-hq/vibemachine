import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Copies text: the Clipboard API where available (secure origins only), else the legacy copy command on the given
 * field (selected first) or on a temporary off-screen textarea — plain-HTTP LAN origins have no `navigator.clipboard`.
 */
export async function copyText(text: string, fieldId?: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  if (typeof document === 'undefined') return false;
  const field = fieldId ? (document.getElementById(fieldId) as HTMLInputElement | HTMLTextAreaElement | null) : null;
  if (field) {
    field.select();
    return document.execCommand?.('copy') ?? false;
  }
  // Selecting it takes the focus: it goes back after, to the menu row or the terminal it came from.
  const before = document.activeElement as HTMLElement | null;
  const tmp = document.createElement('textarea');
  tmp.value = text;
  tmp.setAttribute('readonly', '');
  tmp.style.position = 'fixed';
  tmp.style.left = '-9999px';
  document.body.appendChild(tmp);
  tmp.focus({ preventScroll: true });
  tmp.select();
  try {
    return document.execCommand?.('copy') ?? false;
  } finally {
    tmp.remove();
    before?.focus?.({ preventScroll: true });
  }
}

/**
 * The clipboard's text, or in a sentence why it cannot be had (VM-2999): plain-HTTP origins have no
 * `navigator.clipboard`, the browser or the person may refuse it, and it may hold no text.
 */
export async function readClipboard(): Promise<{ text: string } | { why: string }> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    return { why: 'The browser lets a page read the clipboard only over HTTPS.' };
  }
  try {
    const text = await navigator.clipboard.readText();
    return text ? { text } : { why: 'The clipboard holds no text.' };
  } catch {
    return { why: 'The browser did not let this page read the clipboard.' };
  }
}

/**
 * "Copied" feedback that resets by itself after `ms` (task 347): `[copied, copy, reset]` — `copy(text, fieldId?)`
 * copies and flags success; call `reset()` when the copied content changes (e.g. after a key rotation).
 */
export function useCopied(ms = 2000): [boolean, (text: string, fieldId?: string) => void, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = useCallback(() => {
    clearTimeout(timer.current);
    setCopied(false);
  }, []);
  const copy = useCallback(
    (text: string, fieldId?: string) => {
      void copyText(text, fieldId).then((ok) => {
        clearTimeout(timer.current);
        setCopied(ok);
        if (ok) timer.current = setTimeout(() => setCopied(false), ms);
      });
    },
    [ms],
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  return [copied, copy, reset];
}
