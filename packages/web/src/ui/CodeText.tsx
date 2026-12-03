/**
 * Inline code in plain hint texts (VM-369): `like this` renders as mono code without the backticks (DESIGN §1:
 * JetBrains Mono for commands). Everything else stays plain text; an unpaired backtick stays as it is.
 */
import type { ReactNode } from 'react';

/** Splits `text` into plain parts (strings) and code spans (`{ code }`). */
export function splitInlineCode(text: string): (string | { code: string })[] {
  const out: (string | { code: string })[] = [];
  const re = /`([^`\n]+)`/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ code: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function CodeText({ text }: { text: string }): ReactNode {
  return splitInlineCode(text).map((p, i) =>
    typeof p === 'string' ? (
      p
    ) : (
      <code key={i} className="rounded-sm bg-s2 px-1 font-mono text-[0.92em] [overflow-wrap:anywhere]">
        {p.code}
      </code>
    ),
  );
}
