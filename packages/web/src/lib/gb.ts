/** Bytes as GB, for node hardware. */

/**
 * One size format (VM-705): `512 MB`, `7.9 GB` (one decimal under 10 GB), `293 GB`, `3.6 TB` — no mixed precision in a
 * line and TB-sized disks in TB.
 */
export function gb(mb: number): string {
  if (mb < 1024) return `${Math.round(mb)} MB`;
  const g = mb / 1024;
  if (g < 10) return `${g.toFixed(1)} GB`;
  if (g < 1024) return `${Math.round(g)} GB`;
  return `${(g / 1024).toFixed(1)} TB`;
}
