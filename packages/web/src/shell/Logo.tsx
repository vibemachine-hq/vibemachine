/** Word mark: an orange signal square + the product name (no external assets). */
export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 select-none" aria-label="VibeMachine">
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="5" fill="var(--ac)" />
        <path
          d="M7 8l3 8 2-5 2 5 3-8"
          fill="none"
          stroke="var(--acTx)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {!compact && <span className="text-[15px] font-[650] tracking-tight text-tx">VibeMachine</span>}
    </span>
  );
}
