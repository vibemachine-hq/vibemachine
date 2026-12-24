/**
 * The error to show for several independent actions of one place (VM-2697): that of the action started last. A mutation
 * keeps its error until it runs again, so `a.error ?? b.error` still shows a refusal after another action worked.
 */
export function latestError(...actions: readonly { submittedAt: number; error: unknown }[]): unknown {
  return actions.reduce((last, a) => (a.submittedAt > last.submittedAt ? a : last)).error;
}
