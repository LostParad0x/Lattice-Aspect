import { useEffect, useState } from 'react';

/** Panels report unsaved work here (an editor's changed buffer, a note being typed), shown as a dot on the tab. */
const unsavedPanels = new Map<string, boolean>();
const listeners = new Set<() => void>();

export function setUnsaved(panelId: string, dirty: boolean): void {
  if ((unsavedPanels.get(panelId) ?? false) === dirty) return;
  if (dirty) unsavedPanels.set(panelId, true);
  else unsavedPanels.delete(panelId);
  for (const l of listeners) l();
}

export function isUnsaved(panelId: string): boolean {
  return unsavedPanels.get(panelId) ?? false;
}

export function useUnsaved(panelId: string): boolean {
  const [v, setV] = useState(() => unsavedPanels.get(panelId) ?? false);
  useEffect(() => {
    const l = () => setV(unsavedPanels.get(panelId) ?? false);
    listeners.add(l);
    l();
    return () => void listeners.delete(l);
  }, [panelId]);
  return v;
}
