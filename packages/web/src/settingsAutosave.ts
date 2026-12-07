import { createContext, useEffect, useRef } from "react";

/**
 * Tells the panel whether the page currently shown has unsaved edits.
 *
 * Each section keeps its own `form` and derives `dirty` locally, so the panel
 * has no way to know. `SaveRow` reports it here; closing the panel consults it
 * instead of dropping the edit on the floor.
 */
export const SettingsDirtyContext = createContext<((dirty: boolean) => void) | null>(null);

export function useAutosave(key: string | null, saving: boolean, save: () => void) {
  const latest = useRef(save);
  latest.current = save;
  const attempted = useRef<string | null>(null);
  useEffect(() => {
    if (key === null) { attempted.current = null; return; }
    if (saving || attempted.current === key) return;
    const timer = window.setTimeout(() => {
      attempted.current = key;
      latest.current();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [key, saving]);
}
