/** What `onOwnScrollbar` reads of an element. */
type Box = Pick<HTMLElement, 'offsetWidth' | 'clientWidth' | 'scrollHeight' | 'clientHeight' | 'getBoundingClientRect'>;

/** Width of an overlay scrollbar (macOS, touch laptops): it covers the content, so the layout does not tell it. */
const OVERLAY_PX = 16;

/**
 * Whether a press at `clientX` is on the vertical scrollbar of `el` (VM-2642). The browser reports it as a press on the
 * element itself, so a backdrop that scrolls and closes on a press must tell the two apart.
 */
export function onOwnScrollbar(el: Box, clientX: number): boolean {
  if (el.scrollHeight <= el.clientHeight) return false;
  const bar = el.offsetWidth - el.clientWidth || OVERLAY_PX;
  return clientX >= el.getBoundingClientRect().right - bar;
}
