/**
 * The page column (DESIGN §3 "Wide screens", VM-386): every page's content is one centred column of at most 1240 px.
 * Strips above `<main>` (the top bar, the scheduler banner) put their content in the same column so its edges line up
 * with the page's (VM-1264): `COLUMN_GUTTER` repeats main's horizontal padding and its stable scrollbar gutter (the
 * column of `<main>` is centred in the width left of its scrollbar), `COLUMN` is the column itself.
 */
export const COLUMN_GUTTER = 'overflow-hidden [scrollbar-gutter:stable] px-6 max-md:px-3';
export const COLUMN = 'mx-auto w-full max-w-[1240px]';
