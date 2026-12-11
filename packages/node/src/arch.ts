/** `uname -m` / Docker spellings → Docker's platform architecture (`amd64`, `arm64`, …). */
export function dockerArch(arch: string): string {
  const a = arch.trim().toLowerCase();
  if (a === 'x86_64' || a === 'x64') return 'amd64';
  if (a === 'aarch64' || a === 'arm64v8') return 'arm64';
  return a;
}
