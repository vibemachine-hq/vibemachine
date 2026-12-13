// Did-you-mean suggestions for unknown commands, subcommands and options (task VM-807); the matching lives in
// @vibem/shared (VM-1768).
export { closest, editDistance, suggestNames } from '@vibem/shared/light';

/** ` — did you mean a, b?` or nothing. */
export function didYouMean(options: string[]): string {
  return options.length > 0 ? ` — did you mean ${options.join(', ')}?` : '';
}
