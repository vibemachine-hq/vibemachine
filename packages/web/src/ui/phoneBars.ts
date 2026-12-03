/**
 * Phone layout of the shell (below 768 px): the bottom tab bar is fixed over `#main` and is
 * 52 px + 1 px border + the safe-area inset tall; `#main` reserves {@link MAIN_PHONE_PAD_PX} px plus the
 * same inset below its content so the last card clears the tab bar.
 */
export const TAB_BAR_PX = 53;
export const MAIN_PHONE_PAD_PX = 76;

/**
 * Sticky Save bars inside `#main` (task VM-407). A sticky box is kept inside the scroller's padding box,
 * so `bottom-0` alone would leave a gap of {@link MAIN_PHONE_PAD_PX} − {@link TAB_BAR_PX} px above the tab
 * bar; the negative offset lets the bar sit right on the tab bar while scrolling. At the end of the scroll
 * the bar rests in its own place below the content and covers nothing.
 */
export const STICKY_SAVE_BAR = 'sticky bottom-0 z-10 max-md:-bottom-[23px]';
