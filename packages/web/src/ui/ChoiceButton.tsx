/** One choice of a dialog's first step ("How does this account sign in?", "What do you want to add?"): title and hint. */
export function ChoiceButton({ title, hint, onClick }: { title: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex size-full min-h-[72px] flex-col items-start gap-1 rounded-md border border-bd bg-s2 px-3 py-2.5 text-start hover:border-ac hover:bg-s3"
    >
      <span className="text-[13px] font-[650] text-tx">{title}</span>
      <span className="text-[12px] text-tx3">{hint}</span>
    </button>
  );
}
