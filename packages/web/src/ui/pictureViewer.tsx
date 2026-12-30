/**
 * The app's one open picture viewer for pictures inside lists that unmount their rows (task VM-3121): the transcript
 * drops rows far from the view, also while a viewer opened from one of them is up, so the viewer hangs on the app.
 */
import { useSyncExternalStore } from 'react';
import { Lightbox, type LightboxImage } from './Lightbox.js';

interface Open {
  images: readonly LightboxImage[];
  index: number;
}

let open: Open | null = null;
const listeners = new Set<() => void>();
const set = (next: Open | null) => {
  open = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Opens the viewer on `images` at `index`; `from` (the picture clicked) gets the focus back when it closes. */
export function openPictures(images: readonly LightboxImage[], index: number, from?: HTMLElement): void {
  // Safari does not focus a clicked button; the viewer returns the focus to what had it.
  from?.focus({ preventScroll: true });
  set({ images, index });
}

export function PictureViewerHost() {
  const state = useSyncExternalStore(
    subscribe,
    () => open,
    () => null,
  );
  if (!state) return null;
  return (
    <Lightbox
      images={state.images}
      index={state.index}
      onIndex={(index) => set({ ...state, index })}
      onClose={() => set(null)}
    />
  );
}
