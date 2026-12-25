/**
 * The one look of inputs, selects and textareas (VM-2741, DESIGN §2): white (`--s1`), 36 px high in forms and 32 px in
 * toolbars and table rows, 44 px on phones; grey (`--s2`) means disabled and nothing else. Every form takes its classes
 * from here (`fields.test.ts` refuses a new grey one). `aria-invalid` draws the red border.
 */
const LOOK =
  'min-w-0 rounded-md border border-bd bg-s1 text-tx placeholder:text-tx3 hover:border-tx3 aria-[invalid=true]:border-red disabled:cursor-not-allowed disabled:border-bd disabled:bg-s2 disabled:text-tx3';

/** A form field without a width of its own (`w-20`, `flex-1`). */
export const INPUT_FIT = `h-9 px-2.5 text-[13px] max-md:h-11 ${LOOK}`;
/** A form field as wide as its form. */
export const INPUT = `w-full ${INPUT_FIT}`;
/** A field in a toolbar or a table row, without a width of its own. */
export const BAR_INPUT = `h-8 px-2.5 text-[13px] max-md:h-11 ${LOOK}`;
/** A textarea; `rows` sets its height. */
export const AREA = `min-h-[56px] w-full resize-y px-2.5 py-2 text-[13px] ${LOOK}`;
/** A textarea for code, paths and `KEY=value` lines. */
export const MONO_AREA = `min-h-[56px] w-full resize-y px-2.5 py-2 font-mono text-[12px] ${LOOK}`;
