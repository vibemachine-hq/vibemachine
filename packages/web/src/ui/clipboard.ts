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
  const tmp = document.createElement('textarea');
  tmp.value = text;
  tmp.setAttribute('readonly', '');
  tmp.style.position = 'fixed';
  tmp.style.left = '-9999px';
  document.body.appendChild(tmp);
  tmp.select();
  try {
    return document.execCommand?.('copy') ?? false;
  } finally {
    tmp.remove();
  }
}
