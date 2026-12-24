/** The parts of a React or DOM key event {@link isImeKey} reads. */
export interface ImeKeyEvent {
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/**
 * Whether a key press belongs to an input method (Japanese, Chinese, …): the Enter that accepts a word, the arrows and
 * Escape of its list. Fields that act on such keys leave these alone (VM-2651). Safari ends the composition before it
 * reports the Enter that confirms it (WebKit bug 165004): `isComposing` is false there and only key code 229 tells.
 */
export function isImeKey(e: ImeKeyEvent): boolean {
  return !!(e.isComposing || e.nativeEvent?.isComposing) || e.keyCode === 229 || e.nativeEvent?.keyCode === 229;
}
