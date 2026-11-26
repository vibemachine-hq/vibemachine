/** Word mark: an orange signal square + the product name (no external assets). */
export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 select-none" aria-label="VibeMachine">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <rect x="1" y="1" width="20" height="20" rx="5" fill="var(--s3)" stroke="var(--bd)" />
        <path
          d="M6 7l5 8 5-8"
          fill="none"
          stroke="var(--ac)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {!compact && <span className="text-[15px] font-[650] tracking-tight text-tx">VibeMachine</span>}
    </span>
  );
}
