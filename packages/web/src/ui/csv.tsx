/**
 * CSV export of a table or chart (task VM-1012): RFC 4180 text (CRLF, quoted where needed) downloaded from a Blob.
 * Text cells that a spreadsheet would read as a formula (`=`, `+`, `-`, `@`, tab, CR first) get a leading `'`.
 */
import { Download } from 'lucide-react';
import { useKitMode } from './simple.js';

export type CsvCell = string | number | boolean | null | undefined;

function cell(v: CsvCell): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Rows (the first one the header) as CSV text. */
export function toCsv(rows: readonly (readonly CsvCell[])[]): string {
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** `usage-cost-2026-12-01-2026-12-07.csv`: lower case, safe characters only. */
export function csvName(...parts: string[]): string {
  const base = parts
    .filter(Boolean)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${base || 'export'}.csv`;
}

/** Saves the rows as a CSV file through the browser's download. */
export function downloadCsv(name: string, rows: readonly (readonly CsvCell[])[]): void {
  const blob = new Blob([toCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Small "CSV" button for a card header; disabled until the rows are there. None in simple mode (analyst export, VM-2205). */
export function CsvButton({
  what,
  name,
  rows,
}: {
  /** What is exported, for the accessible name: "Download {what} as CSV". */
  what: string;
  name: string;
  /** Built on click (null = nothing loaded yet). */
  rows: (() => readonly (readonly CsvCell[])[]) | null;
}) {
  if (useKitMode() === 'simple') return null;
  return (
    <button
      type="button"
      disabled={!rows}
      aria-label={`Download ${what} as CSV`}
      title={`Download ${what} as CSV`}
      data-csv={what}
      onClick={() => rows && downloadCsv(name, rows())}
      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-bd px-2 text-[12px] text-tx2 hover:bg-s2 disabled:opacity-50 max-md:h-9"
    >
      <Download size={13} aria-hidden="true" />
      CSV
    </button>
  );
}
