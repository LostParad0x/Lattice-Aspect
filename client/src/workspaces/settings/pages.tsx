import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Pencil, RotateCcw, Trash2, Upload } from 'lucide-react';
import type { NewToolPlacement } from '@shared/workspaces';
import { SPAWN_STARTER_DEFAULT } from '@shared/types';
import { deleteTemplate, renameTemplate } from '../templates';
import { useApp } from '../../store';
import { useWorkspaces } from '../store';
import { wsApi } from '../api';
import { api } from '../../api';
import { VaultSettings } from '../../vault/VaultSettings';
import { dock } from '../dock';
import { desktop, type LauncherAppView } from '../desktop';
import { setLauncherApps, useLauncherApps } from '../openOutside';
import { autoUiScale, scaleMode } from '../scale';
import { ScaleChoices, TextSizeChoices, usePrefsPatch } from '../ScaleControls';
import { setBeginner, useBeginner } from '../beginner';
import { openImport } from '../../share/store';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from './rows';
import { ThemeSettings } from '../../themes/ThemeSettings';

/**
 * The Settings pages that are the shell's own (2026-11-12, moved here from ShellSettings.tsx when Settings became two
 * panes): Getting started, Appearance, Workspaces, the vault editing on Notes and memory, and Advanced. Every control
 * calls what it called before (the same stores, the same routes, the same toasts); only the layout changed, and each
 * paragraph that was beside a control is now its one line plus "What this does".
 */

/** Getting started: the setup and the tour, the beginner's view, and Tools & Integrations. */
export function GettingStartedPage({ onOpenGuide, onOpenSetup, onClose }: { onOpenGuide: () => void; onOpenSetup?: () => void; onClose: () => void }) {
  return (
    <>
      <SetLabel>Setup and guide</SetLabel>
      <SetGroup>
        {onOpenSetup ? (
          <SetRow id="setup" name="First-start setup" hint="The setup shown on a first start: your notes folder, your AI tools and your first project.">
            <button className="btn sm" onClick={onOpenSetup}>
              Set up again
            </button>
          </SetRow>
        ) : null}
        <SetRow id="guide" name="The guide" hint="A tour of the interface: your agents, projects, workspaces and notes.">
          <button className="btn sm" onClick={onOpenGuide}>
            Open the guide
          </button>
        </SetRow>
        <BeginnerSetting />
      </SetGroup>
      <SetLabel>This PC</SetLabel>
      <SetGroup>
        <SetRow id="integrations" name="Tools & Integrations" hint="What this copy of Lattice Aspect is connected to, and how this PC is doing.">
          <button
            className="btn sm"
            onClick={() => {
              dock.open('integrations');
              onClose();
            }}
          >
            Open Tools &amp; Integrations
          </button>
        </SetRow>
      </SetGroup>
    </>
  );
}

/**
 * The beginner's view (upgrade plan 5.4, shared/beginner.ts), for any setup: a setup made before it, like the owner's, has it
 * off and sees nothing of it until it is turned on here. It changes only what is shown.
 */
function BeginnerSetting() {
  const on = !!useBeginner()?.on;
  return (
    <SetRow
      id="beginner"
      name="Beginner’s view"
      hint="A plain first screen and fewer tools, growing as you use them."
      detail="A plain first screen with four ways to start and a setup guide (a conversation with one of your AI tools that proposes each step for you to confirm), and fewer tools in the navigation and the library, growing as you use them. Nothing is removed or switched off: every tool stays a search away, and “Show all tools” lists them all."
    >
      <Toggle label="Beginner’s view" checked={on} onChange={(next) => next !== on && setBeginner(next)} />
    </SetRow>
  );
}

/** Appearance: the interface scale and text size, the navigation's width, the backdrop and its dim, motion. */
export function AppearancePage({ onClose }: { onClose?: () => void } = {}) {
  const prefs = useWorkspaces((s) => s.prefs);
  const ws = useApp((s) => s.ws);
  const savePrefs = useApp((s) => s.savePrefs);
  const patch = usePrefsPatch();
  const auto = scaleMode(prefs) === 'auto';
  const autoPct = Math.round(autoUiScale() * 100);
  const scale = auto ? autoUiScale() : prefs.uiScale;
  return (
    <>
      <SetLabel>Size</SetLabel>
      <SetGroup>
        <SetRow
          id="scale"
          name="Interface scale"
          hint={desktop.available ? `Scales the whole interface. Automatic picks ${autoPct}% for this screen.` : 'In a browser tab, use the browser’s zoom (Ctrl + and Ctrl −). This setting works in the desktop app.'}
          detail={desktop.available ? `Added on top of Windows display scaling. It applies right away and is kept after a restart. Automatic picks ${autoPct}% for this screen, and a scale you choose stays until you change it. Also in the status bar.` : undefined}
        >
          <ScaleChoices />
        </SetRow>
        <SetRow id="scale-fine" name="Fine adjustment" hint="Any interface scale from 80% to 160%, in steps of 5%.">
          <span className="set-range">
            <input type="range" min={0.8} max={1.6} step={0.05} value={scale} aria-label="Interface scale, fine" onChange={(e) => patch({ uiScaleMode: 'fixed', uiScale: Number(e.target.value) })} />
            <span className="mono">{Math.round(scale * 100)}%</span>
          </span>
        </SetRow>
        <SetRow id="text-size" name="Text size" hint="Conversation, editor and terminal text only." detail="Makes the text of conversations, the editor and the terminal larger without enlarging the rest of the interface.">
          <TextSizeChoices />
        </SetRow>
        <NavWidth />
      </SetGroup>
      {/* the theme: which one this window shows, where from, and the way into Theme Studio (themes/ThemeSettings.tsx) */}
      <ThemeSettings onClose={onClose} />
      <SetLabel>Look</SetLabel>
      <SetGroup>
        <SetRow id="backdrop" name="Backdrop" hint="What shows behind the panels.">
          <div className="seg" role="group" aria-label="Backdrop">
            {(['scene', 'abstract', 'plain'] as const).map((k) => (
              <button key={k} aria-pressed={prefs.backdrop.kind === k} onClick={() => patch({ backdrop: { kind: k } })}>
                {k === 'scene' ? 'Scene' : k === 'abstract' ? 'Abstract' : 'Plain'}
              </button>
            ))}
          </div>
        </SetRow>
        <SetRow id="dim" name="Dim the backdrop" hint="Darker makes panels easier to read.">
          <span className="set-range">
            <input id="sw-dim" type="range" min={0} max={0.9} step={0.05} value={prefs.backdrop.dim} aria-label="Dim the backdrop" onChange={(e) => patch({ backdrop: { dim: Number(e.target.value) } })} />
            <span className="mono">{Math.round(prefs.backdrop.dim * 100)}%</span>
          </span>
        </SetRow>
        <SetRow id="motion" name="Motion" hint="Follow Windows, or choose for this app.">
          <div className="seg" role="group" aria-label="Reduce motion">
            {(['system', 'on', 'off'] as const).map((m) => (
              <button key={m} aria-pressed={(ws?.preferences.reducedMotion ?? 'system') === m} onClick={() => void savePrefs({ reducedMotion: m })}>
                {m === 'system' ? 'As Windows' : m === 'on' ? 'Reduce motion' : 'Full motion'}
              </button>
            ))}
          </div>
        </SetRow>
      </SetGroup>
    </>
  );
}

/** The navigation's width (2026-11-03): prefs.library.width, as dragging would set it; a narrow window keeps the icon rail. */
function NavWidth() {
  const library = useWorkspaces((s) => s.prefs.library);
  const [value, setValue] = useState(library.width);
  useEffect(() => setValue(library.width), [library.width]);
  // shown at once while the slider moves, saved once it is let go
  const show = (width: number) => {
    const w = Math.round(Math.min(NAV_WIDTH[1], Math.max(NAV_WIDTH[0], width)));
    setValue(w);
    useWorkspaces.getState().setPrefs({ library: { ...useWorkspaces.getState().prefs.library, width: w } });
    return w;
  };
  const save = (width: number) => {
    const w = show(width);
    void wsApi.prefs({ library: { width: w } }).catch((e: Error) => useApp.getState().toast(`Not saved: ${e.message}`, 'warn'));
  };
  return (
    <SetRow
      id="nav-width"
      name="Navigation width"
      hint={library.open ? 'The column of places on the left.' : 'The navigation is hidden. Press Ctrl+B to show it.'}
      detail={`${library.open ? 'Ctrl+B hides or shows the navigation.' : 'The navigation is hidden. Press Ctrl+B to show it.'} In a window narrower than 1400 points it stays a column of icons.`}
    >
      <span className="set-range">
        <input id="sw-nav-width" type="range" min={NAV_WIDTH[0]} max={NAV_WIDTH[1]} step={4} value={value} aria-label="Navigation width" onChange={(e) => show(Number(e.target.value))} onPointerUp={(e) => save(Number(e.currentTarget.value))} onKeyUp={(e) => save(Number(e.currentTarget.value))} />
        <span className="mono">{value} px</span>
        <button className="btn sm ghost" disabled={value === NAV_DEFAULT} onClick={() => save(NAV_DEFAULT)}>
          Default
        </button>
      </span>
    </SetRow>
  );
}
/** The widths the workspaces file accepts (shared/workspaces.ts prefsPatchSchema), and the default. */
const NAV_WIDTH = [160, 520] as const;
const NAV_DEFAULT = 232;

/** Workspaces: where new tools open, the saved templates, removed workspaces, shared setups and the launcher's apps. */
export function WorkspacesPage({ onClose }: { onClose: () => void }) {
  const removed = useWorkspaces((s) => s.removed);
  return (
    <>
      <SetLabel>New tools</SetLabel>
      <SetGroup>
        <NewToolsChoice />
      </SetGroup>
      <SavedTemplates />
      <SetLabel setting="removed">Removed workspaces</SetLabel>
      <SetGroup label="Removed workspaces you can restore">
        {removed.length ? (
          removed.map((w) => (
            <SetRow key={w.id} name={w.name} hint="Removed. It can be restored.">
              <button className="btn sm ghost" aria-label={`Restore ${w.name}`} onClick={() => void dock.restoreRemoved(w.id)}>
                <RotateCcw size={12} /> Restore
              </button>
            </SetRow>
          ))
        ) : (
          <SetNote>None to restore.</SetNote>
        )}
      </SetGroup>
      <SetLabel>Sharing</SetLabel>
      <SetGroup>
        <SetRow
          id="shared-setups"
          name="Shared setups"
          hint="A team, a workspace or a set of skills someone exported from Lattice Aspect, as one file."
          detail="It is checked and says what it will make before anything is made; nothing in it runs. To share one of yours, use Export to share where it is: a team’s actions, a workspace’s menu, or Skills in Connections."
        >
          <button
            className="btn sm"
            onClick={() => {
              onClose();
              openImport();
            }}
          >
            <Upload size={12} /> Import a shared setup…
          </button>
        </SetRow>
      </SetGroup>
      <LauncherApps />
    </>
  );
}

/** Where a tool opened from the navigation, the palette or "Add a tool" goes (2026-11-03; dock.ts reads it). */
function NewToolsChoice() {
  const current = useWorkspaces((s) => s.prefs.newTools) ?? 'beside';
  const set = (newTools: NewToolPlacement) => {
    useWorkspaces.getState().setPrefs({ newTools });
    void wsApi.prefs({ newTools }).catch((e: Error) => useApp.getState().toast(`Not saved: ${e.message}`, 'warn'));
  };
  return (
    <SetRow id="new-tools" name="New tools open" hint="Beside the focused panel, as a tab with it, or floating over the workspace.">
      <div className="seg" role="group" aria-label="New tools open">
        {(['beside', 'tab', 'floating'] as const).map((k) => (
          <button key={k} aria-pressed={current === k} onClick={() => set(k)} title={k === 'beside' ? 'Beside the focused panel, below it in a tall area' : k === 'tab' ? 'As a tab with the focused panel' : 'Floating over the workspace'}>
            {k === 'beside' ? 'Beside' : k === 'tab' ? 'As a tab' : 'Floating'}
          </button>
        ))}
      </div>
    </SetRow>
  );
}

/** The starting points saved with "Save as template…": renamed or deleted here; workspaces made from them are kept. */
function SavedTemplates() {
  const templates = useWorkspaces((s) => s.prefs.templates) ?? [];
  const ask = useApp((s) => s.ask);
  const confirm = useApp((s) => s.confirm);
  return (
    <>
      <SetLabel setting="templates">Your templates</SetLabel>
      <SetGroup>
        {!templates.length ? (
          <SetNote>None yet. Use “Save as template…” in the workspace card to keep a layout as a starting point.</SetNote>
        ) : (
          templates.map((t) => (
            <SetRow key={t.id} name={t.name} hint={`${t.panels.length} tool${t.panels.length === 1 ? '' : 's'} · listed first in New workspace`}>
              <button className="btn sm ghost" onClick={async () => { const r = await ask({ title: 'Rename template', input: { label: 'Name', initial: t.name, required: true }, confirmLabel: 'Rename' }); if (r.ok && r.value) await renameTemplate(t.id, r.value); }}>
                <Pencil size={12} /> Rename
              </button>
              <button className="btn sm ghost" onClick={async () => { if (await confirm(`Delete the template “${t.name}”?`, 'Only the template is deleted. Workspaces made from it keep their layouts.', true)) await deleteTemplate(t.id); }}>
                <Trash2 size={12} /> Delete
              </button>
            </SetRow>
          ))
        )}
      </SetGroup>
    </>
  );
}

/**
 * Apps to open projects and files with (2026-10-22): the desktop window only. The owner adds a program by choosing its .exe
 * in Windows' own file dialog; each then shows as "Open in <app>" on files and folders in the Explorer, Editor and Media
 * panels, with the path as its one argument. The first open of each app asks in a native dialog; every open is logged.
 */
function LauncherApps() {
  const toast = useApp((s) => s.toast);
  const apps = useLauncherApps();
  const [busy, setBusy] = useState(false);
  const b = desktop.bridge?.apps;
  if (!b) return null;
  const apply = async (work: () => Promise<LauncherAppView[] | { error: string } | { ok: false; reason: string }>) => {
    setBusy(true);
    try {
      const r = await work();
      if (Array.isArray(r)) setLauncherApps(r);
      else toast('error' in r ? r.error : r.reason, 'warn');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SetLabel>Apps</SetLabel>
      <SetGroup>
        <SetRow
          id="apps"
          name="Apps to open with"
          hint="Programs you choose here appear as “Open in …” on files and folders."
          detail="Each receives the file or folder as its one argument. The first open of each asks first; every open is recorded in the activity log. Agents cannot open anything this way."
        >
          <button className="btn sm" disabled={busy} onClick={() => void apply(() => b.add())}>
            Add an app…
          </button>
        </SetRow>
        {apps.map((a) => (
          <SetRow key={a.id} name={<span className="mono" title={a.exe}>{a.exe.split('\\').pop()}</span>} hint={`Shown as “Open in ${a.name}”.`}>
            <input className="set-text" aria-label={`Name of ${a.exe}`} defaultValue={a.name} maxLength={80} onBlur={(e) => { const n = e.target.value.trim(); if (n && n !== a.name) void apply(() => b.rename(a.id, n)); }} />
            <button className="btn sm ghost" disabled={busy} onClick={() => void apply(() => b.remove(a.id))}>
              Remove
            </button>
          </SetRow>
        ))}
      </SetGroup>
    </>
  );
}

/**
 * Vault editing (2026-10-22): the vault stays read-only except the folders chosen here, whose notes can then be edited
 * and created from the Editor and Explorer with the editor's explicit save and conflict check. Never rename, move or
 * delete; never Obsidian's own folders; never for agents. A change applies at once and is accepted only from this page.
 * Without a vault the section says so (2026-11-12; before the two-pane window it was left out).
 */
export function VaultEditing() {
  const toast = useApp((s) => s.toast);
  const confirm = useApp((s) => s.confirm);
  const [state, setState] = useState<{ folders: string[]; writable: string[] } | { missing: true } | { error: string }>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    (async () => {
      const { roots } = await wsApi.roots();
      if (!roots.some((r) => r.kind === 'vault')) return live && setState({ missing: true });
      const [list, w] = await Promise.all([wsApi.list('vault', ''), wsApi.vaultWritable()]);
      if (live) setState({ folders: list.entries.filter((e) => e.kind === 'dir' && !e.hidden && !e.blocked).map((e) => e.name), writable: w.folders });
    })().catch((e) => live && setState({ error: (e as Error).message }));
    return () => { live = false; };
  }, []);
  const about = 'Your notes folder is read-only except for the folders you turn on here. Only notes (.md, .txt) can be edited or created, and only when you save. Nothing is renamed, moved or deleted, and this gives agents no access to your notes.';
  const head = (hint: ReactNode) => <SetRow id="vault-editing" name="Editable folders" hint={hint} detail={about} />;
  if (!state || 'missing' in state || 'error' in state) {
    return (
      <>
        <SetLabel>Note editing</SetLabel>
        <SetGroup>{head(!state ? 'Reading your notes folder…' : 'missing' in state ? 'Your notes folder isn’t set up yet, so there are no folders to choose.' : <span className="err">{state.error}</span>)}</SetGroup>
      </>
    );
  }
  const shown = [...new Set([...state.folders, ...state.writable])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const set = async (folder: string, on: boolean) => {
    if (on && !(await confirm(`Allow editing notes in ${folder}?`, `Notes (.md and .txt) in ${folder} and its subfolders can then be edited and created from the Editor and Explorer, and only when you save. Renaming, moving and deleting stay off, and so do Obsidian’s settings folders. This gives agents no access to your notes.`))) return;
    setBusy(true);
    try {
      const next = on ? [...state.writable, folder] : state.writable.filter((w) => w !== folder);
      const out = await wsApi.setVaultWritable(next);
      setState({ ...state, writable: out.folders });
      toast(out.folders.length ? `Folders you can edit: ${out.folders.join(', ')}.` : 'Your notes are read-only again.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SetLabel>Note editing</SetLabel>
      <SetGroup label="Editable folders">
        {head('Your notes stay read-only except for the folders you turn on below.')}
        {shown.map((f) => (
          <SetRow key={f} name={f}>
            <Toggle label={`Editing notes in ${f}`} checked={state.writable.includes(f)} disabled={busy} onChange={(on) => void set(f, on)} />
          </SetRow>
        ))}
        {!shown.length ? <SetNote>Your notes folder has no folders to choose.</SetNote> : null}
      </SetGroup>
    </>
  );
}

/** Advanced: the workspaces file's export and import, recovering misplaced panels, and whether agents start in the
 * background; the file's recovery details first. */
export function AdvancedPage() {
  const readOnly = useWorkspaces((s) => s.readOnly);
  const recovery = useWorkspaces((s) => s.recovery);
  const toast = useApp((s) => s.toast);
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const importFile = async (file: File) => {
    setBusy(true);
    try {
      const text = await file.text();
      const out = await wsApi.importFile(JSON.parse(text));
      const payload = await wsApi.load();
      useWorkspaces.setState({ workspaces: payload.state.order.map((id) => payload.state.workspaces.find((w) => w.id === id)!).filter(Boolean), order: payload.state.order });
      toast(`Imported ${out.added.length} workspace${out.added.length === 1 ? '' : 's'}${out.skipped.length ? `. Skipped ${out.skipped.length}: ${out.skipped.slice(0, 2).join('; ')}` : ''}. Nothing in them was started.`, out.skipped.length ? 'warn' : 'ok');
    } catch (e) {
      toast(`Import failed: ${(e as Error).message}`, 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {recovery ? (
        <div className="sw-banner warn">
          {recovery.reason}
          {recovery.keptAs ? <span className="mono tiny"> Kept as {recovery.keptAs}</span> : null}
        </div>
      ) : null}
      <SetLabel>Workspaces file</SetLabel>
      <SetGroup>
        <SetRow
          id="export-import"
          name="Export and import"
          hint="Save all your workspaces to a file, or add workspaces from one."
          detail="An export holds arrangements only: no drafts, no sessions’ contents, nothing to run. Importing adds them as new workspaces; their browser pages wait for a click."
        >
          <a className="btn sm" href={wsApi.exportUrl()} download="agentic-os-workspaces.json">
            <Download size={12} /> Export all
          </a>
          <button className="btn sm" disabled={busy || !!readOnly} onClick={() => fileRef.current?.click()}>
            <Upload size={12} /> Import…
          </button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
        </SetRow>
      </SetGroup>
      <ProjectsBackup />
      <SetLabel>Layout</SetLabel>
      <SetGroup>
        <SetRow id="recover-panels" name="Recover misplaced panels" hint="Brings every panel of this workspace back into view and docks its panel windows into the layout. Nothing is closed.">
          <button className="btn sm" onClick={() => dock.recover()}>
            <RotateCcw size={12} /> Recover
          </button>
        </SetRow>
      </SetGroup>
      <SetLabel>Agents</SetLabel>
      <SetGroup>
        <StarterSetting />
      </SetGroup>
    </>
  );
}

/** The projects' own file (from the earlier Settings and integrations dialog, removed 2026-12-23): everything Lattice Aspect
 * holds about your projects, saved to a file or replaced from one. The service copies the data folder before it replaces. */
function ProjectsBackup() {
  const toast = useApp((s) => s.toast);
  const confirm = useApp((s) => s.confirm);
  const refresh = useApp((s) => s.refresh);
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();
  const importFile = async (file: File) => {
    setError(undefined);
    try {
      const bundle: unknown = JSON.parse(await file.text());
      if (!(await confirm('Replace your projects with the ones in this file?', 'Your current data folder is backed up first. You’ll see where the backup is afterwards.'))) return;
      const res = await api.importBundle(bundle);
      await refresh();
      toast(`Imported. Your previous data is backed up in ${res.backupDir}`, 'ok');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };
  return (
    <>
      <SetLabel>Projects</SetLabel>
      <SetGroup>
        <SetRow id="projects-backup" name="Back up your projects" hint="Save your projects to a file, or replace them with the ones in a file."
          detail="The file holds your projects, their summaries, suggested note changes, preferences and the activity log. It doesn’t hold your project folders or your notes."
          extra={error ? <SetNote tone="err">Couldn’t import that file: {error}</SetNote> : undefined}>
          <a className="btn sm" href={api.exportUrl()} download>
            <Download size={12} /> Export
          </a>
          <button className="btn sm" onClick={() => fileRef.current?.click()}>
            <Upload size={12} /> Import…
          </button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
        </SetRow>
      </SetGroup>
    </>
  );
}

/** Notes and memory's first row (2026-12-23): which folder is the notes folder, and its own settings. */
export function NotesFolder() {
  const vault = useApp((s) => s.health?.vault);
  const [open, setOpen] = useState(false);
  const chosen = !!vault?.path && vault.named !== false;
  return (
    <>
      <SetLabel>Notes folder</SetLabel>
      <SetGroup>
        <SetRow id="notes-folder" name="Notes folder" hint={!chosen ? 'None chosen. It’s optional: a folder of plain text notes that you and your agents can read. An Obsidian vault works too.' : vault.available ? <span className="mono">{vault.path}</span> : <span className="err">This folder can’t be read now: {vault.path}</span>}>
          <button className="btn sm" onClick={() => setOpen(true)}>{chosen ? 'Change…' : 'Choose…'}</button>
        </SetRow>
      </SetGroup>
      {open ? <VaultSettings onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Start agents in the background (spawn package, 2026-11-13): the workspace preference `spawnStarter`, the owner's choice
 * stored as given (on or off), the shared default until he has chosen, read by the service at every agent's start, so a
 * change applies to the next one. Switched off on this PC by its environment value, the row says so and cannot be changed. */
function StarterSetting() {
  const chosen = useApp((s) => s.ws?.preferences.spawnStarter);
  const forcedOff = useApp((s) => s.ws?.spawnStarterForcedOff) === true;
  const savePrefs = useApp((s) => s.savePrefs);
  return <StarterSettingView on={chosen ?? SPAWN_STARTER_DEFAULT} forcedOff={forcedOff} onChange={(v) => void savePrefs({ spawnStarter: v })} />;
}
const STARTER_HINT = 'Each agent starts without pausing the app. When this is off, each start can pause the app for up to a second.';
const STARTER_FORCED_HINT = 'This is off on this PC, whatever the switch says, because AGENTIC_OS_SPAWN_STARTER=off is set. Each start can pause the app for up to a second.';
export function StarterSettingView({ on, forcedOff = false, onChange }: { on: boolean; forcedOff?: boolean; onChange: (on: boolean) => void }) {
  return (
    <SetRow id="agent-starter" name="Start agents in the background" hint={forcedOff ? STARTER_FORCED_HINT : STARTER_HINT}>
      <Toggle label="Start agents in the background" checked={on && !forcedOff} disabled={forcedOff} title={forcedOff ? 'Remove AGENTIC_OS_SPAWN_STARTER=off on this PC to use this switch.' : 'Applies from the next agent that starts. Agents already running aren’t affected.'} onChange={onChange} />
    </SetRow>
  );
}
