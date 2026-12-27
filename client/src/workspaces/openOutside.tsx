import { useEffect, useState } from 'react';
import { AppWindow, ExternalLink, FolderSearch } from 'lucide-react';
import { desktop, type LauncherAppView, type OpenResult } from './desktop';
import type { MenuEntry } from './Menu';

/**
 * Opening outside Agentic OS (2026-10-22): Show in File Explorer, Open with the default app and Open in an app the owner added
 * in Settings. Only the desktop window can (the shell's bridge; a browser tab and the remote door have none), only on a
 * click, and only for files and folders the Explorer may show. The shell checks every request again and records it.
 */
type Toast = (text: string, tone?: 'ok' | 'warn' | 'danger') => void;

let cached: LauncherAppView[] | undefined;
const listeners = new Set<(apps: LauncherAppView[]) => void>();
/** The launcher's apps (shared, refreshed when Settings changes them). */
export function setLauncherApps(apps: LauncherAppView[]): void {
  cached = apps;
  for (const l of listeners) l(apps);
}
export function useLauncherApps(): LauncherAppView[] {
  const [apps, setApps] = useState<LauncherAppView[]>(cached ?? []);
  useEffect(() => {
    listeners.add(setApps);
    if (!cached && desktop.bridge?.apps) void desktop.bridge.apps.list().then(setLauncherApps).catch(() => undefined);
    return () => void listeners.delete(setApps);
  }, []);
  return apps;
}

function report(r: OpenResult, toast: Toast, done?: string): void {
  if (r.ok) { if (done) toast(done, 'ok'); }
  else if (!r.cancelled) toast(r.reason, 'warn');
}

/**
 * Menu entries for a file or folder of a root: empty outside the desktop app. path '' is the root itself (a project's
 * folder). A folder offers Show and the apps; a file also offers its default app.
 */
export function outsideEntries(root: string | undefined, path: string, kind: 'file' | 'dir', apps: LauncherAppView[], toast: Toast): MenuEntry[] {
  const b = desktop.bridge;
  if (!root || !b?.files) return [];
  const name = path.split('/').pop() || 'this folder';
  const entries: MenuEntry[] = [
    { id: 'os-reveal', label: 'Show in File Explorer', icon: <FolderSearch size={13} />, onSelect: () => void b.files!.reveal(root, path).then((r) => report(r, toast)) },
  ];
  if (kind === 'file') entries.push({ id: 'os-open', label: 'Open with default app', icon: <ExternalLink size={13} />, onSelect: () => void b.files!.open(root, path).then((r) => report(r, toast)) });
  if (apps.length && b.apps) {
    const launch = (a: LauncherAppView) => void b.apps!.launch(a.id, root, path).then((r) => report(r, toast, `Opened ${name} in ${a.name}.`));
    entries.push(apps.length === 1
      ? { id: `os-app-${apps[0]!.id}`, label: `Open in ${apps[0]!.name}`, icon: <AppWindow size={13} />, onSelect: () => launch(apps[0]!) }
      : { id: 'os-apps', label: 'Open in', icon: <AppWindow size={13} />, items: apps.map((a) => ({ id: `os-app-${a.id}`, label: a.name, hint: a.confirmed ? undefined : 'asks first', onSelect: () => launch(a) })) });
  }
  return entries;
}
