import { ErrorLine } from './kit.js';

/**
 * The line above a dialog's buttons: the problem to fix (`useFormProblems`) or why the save was refused. It keeps its
 * height while empty, so a message that appears when a field is left does not move the button being pressed (VM-2768).
 */
export function FormMessage({
  id,
  problem,
  error,
}: {
  id?: string;
  problem: string | null | undefined;
  error: string | null;
}) {
  return (
    <div className="min-h-[18px] text-[12px] leading-[18px]" aria-live="polite">
      {problem ? (
        <p id={id} className="text-yellow">
          {problem}
        </p>
      ) : error ? (
        <ErrorLine id={id}>{error}</ErrorLine>
      ) : null}
    </div>
  );
}
