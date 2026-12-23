import { useEffect } from 'react';
import { useStore } from './store';

/** Keep saving while a running canvas is behind the home route. A completion
 * callback never clears a newer edit: only the store's acknowledged document
 * signature determines whether there is work left to flush. */
export function subscribeCanvasAutosave() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (keepalive = false) => {
    clearTimeout(timer);
    const state = useStore.getState();
    if (state.hasUnsavedCanvasChanges()) {
      void state.saveCanvasToBackend(keepalive ? { keepalive: true } : undefined);
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    const state = useStore.getState();
    if (!state.canvasHydrated || !state.activeBackendProjectId) return;
    timer = setTimeout(flush, 2000);
  };
  const unsubscribe = useStore.subscribe((next, prev) => {
    if (next.nodes !== prev.nodes || next.edges !== prev.edges || next.groups !== prev.groups ||
      next.activeBackendProjectId !== prev.activeBackendProjectId || next.canvasHydrated !== prev.canvasHydrated) schedule();
  });
  schedule();
  const onPageHide = () => flush(true);
  const onVisibility = () => { if (document.visibilityState === 'hidden') onPageHide(); };
  window.addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    unsubscribe();
    clearTimeout(timer);
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

export function useCanvasAutosave() { useEffect(subscribeCanvasAutosave, []); }
