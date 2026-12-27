/**
 * Change notices between panels of this app (in the main window and its popout windows, which share this script):
 * a panel that saved a note or a checklist says so, and every panel listing them reloads. Nothing crosses the app.
 */
type Topic = 'notes' | 'tasks';
const listeners = new Map<Topic, Set<(origin?: string) => void>>();

export function announce(topic: Topic, origin?: string): void {
  for (const l of listeners.get(topic) ?? []) l(origin);
}

export function onChange(topic: Topic, l: (origin?: string) => void): () => void {
  let set = listeners.get(topic);
  if (!set) listeners.set(topic, (set = new Set()));
  set.add(l);
  return () => void set!.delete(l);
}
