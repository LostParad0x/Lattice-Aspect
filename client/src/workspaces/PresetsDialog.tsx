import { useEffect, useState } from 'react';
import { AppWindow, Pencil, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { boxOnDisplay, describeDisplay, displayLabel, matchDisplay, type DisplayInfo, type WindowPlacement } from '@shared/windows';
import { WS_LIMITS, type PresetWindow, type WindowPreset } from '@shared/workspaces';
import { Modal } from '../components/ui';
import { useApp } from '../store';
import { useWorkspaces } from './store';
import { desktop } from './desktop';
import { removePreset, renamePreset, replacePreset, restorePreset, saveCurrentAs, updateFromWindows } from './presets';

/**
 * Window presets (2026-11-03, docs/MULTI-MONITOR.md): save the windows open now under a name ("Mission Control"),
 * restore, rename, update or delete a preset, and edit what each of its windows shows and on which monitor. Every action
 * here moves windows or changes what they show; nothing is sent, started or granted.
 */
export function PresetsDialog({ onClose }: { onClose: () => void }) {
  const presets = useWorkspaces((s) => s.prefs.presets) ?? [];
  const workspaces = useWorkspaces((s) => s.workspaces);
  const ask = useApp((s) => s.ask);
  const confirm = useApp((s) => s.confirm);
  const displays = useDisplays();
  const [editing, setEditing] = useState<WindowPreset | null>(null);
  const [name, setName] = useState('');
  const nameOf = (id?: string) => (id ? (workspaces.find((w) => w.id === id)?.name ?? 'a removed workspace') : 'what it shows then');
  const where = (p?: WindowPlacement) => {
    if (!p) return '';
    const d = displays ? matchDisplay(p, displays) : undefined;
    return d ? ` · ${displayLabel(d, displays!).split(' · ')[0]}${p.maximized ? ', maximized' : ''}` : p.maximized ? ' · maximized' : '';
  };

  if (editing) return <PresetEditor preset={editing} displays={displays} onDone={() => setEditing(null)} />;

  return (
    <Modal title="Window presets" onClose={onClose} size="narrow" footer={<button className="btn" onClick={onClose}>Done</button>}>
      <div className="sw-settings sw-presets">
        <p className="faint small">
          A preset saves your windows: the main window and each workspace window, what each one shows and where it sits.
          Restoring one moves the windows and changes what they show. It doesn’t affect your agents.
        </p>
        <section>
          <h3>Save the windows open now</h3>
          <form
            className="sw-preset-save"
            onSubmit={(e) => {
              e.preventDefault();
              void saveCurrentAs(name).then((p) => p && setName(''));
            }}
          >
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Mission Control" aria-label="Preset name" maxLength={WS_LIMITS.name} />
            <button className="btn sm primary" type="submit" disabled={!name.trim()}>
              <Plus size={12} /> Save
            </button>
          </form>
        </section>
        <section>
          <h3>Presets</h3>
          {presets.length ? null : <p className="faint small">None yet.</p>}
          <ul className="sw-preset-list">
            {presets.map((p) => (
              <li key={p.id} className="sw-preset">
                <div className="sw-preset-head">
                  <b>{p.name}</b>
                  <span className="faint tiny">
                    {1 + p.windows.length} window{p.windows.length ? 's' : ''}
                  </span>
                </div>
                <ol className="sw-preset-wins">
                  <li>
                    <AppWindow size={11} aria-hidden /> Main window: {nameOf(p.main.workspaceId)}
                    <span className="faint">{where(p.main.placement)}</span>
                  </li>
                  {p.windows.map((w, i) => (
                    <li key={`${w.workspaceId}-${i}`}>
                      <AppWindow size={11} aria-hidden /> {nameOf(w.workspaceId)}
                      <span className="faint">{where(w.placement)}</span>
                    </li>
                  ))}
                </ol>
                <div className="sw-preset-actions">
                  <button className="btn sm primary" onClick={() => void restorePreset(p.id)}>
                    <Play size={12} /> Restore
                  </button>
                  <button className="btn sm ghost" onClick={() => setEditing(p)}>
                    <Pencil size={12} /> Edit
                  </button>
                  <button className="btn sm ghost" onClick={() => void updateFromWindows(p.id).then(() => useApp.getState().toast(`“${p.name}” now holds the windows open now.`, 'ok'))} title="Replace this preset’s windows with the ones open now">
                    <RefreshCw size={12} /> Update from these windows
                  </button>
                  <button
                    className="btn sm ghost"
                    onClick={async () => {
                      const r = await ask({ title: 'Rename window preset', input: { label: 'Name', initial: p.name, required: true }, confirmLabel: 'Rename' });
                      if (r.ok && r.value) await renamePreset(p.id, r.value);
                    }}
                  >
                    Rename…
                  </button>
                  <button
                    className="btn sm ghost danger"
                    onClick={async () => {
                      if (await confirm(`Delete the preset “${p.name}”?`, 'Only the preset goes. Its workspaces and the windows open now are not touched.', true)) await removePreset(p.id);
                    }}
                    aria-label={`Delete ${p.name}`}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

/** The monitors connected now (desktop app only; a browser tab has none to choose). */
function useDisplays(): DisplayInfo[] | undefined {
  const [list, setList] = useState<DisplayInfo[] | undefined>();
  useEffect(() => {
    let alive = true;
    void desktop.bridge?.windows?.displays?.().then((d) => alive && d && setList(d)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return list;
}

/**
 * A window's place on another monitor: the same share of the area, at the same spot (or a centred box if it had none).
 * Since 2026-11-06 it carries the chosen monitor's descriptor, so the preset finds that monitor again after Windows gives
 * it another id; the monitor it came from is found by its id, else by its own descriptor.
 */
export function placeOn(p: WindowPlacement | undefined, to: DisplayInfo, displays: DisplayInfo[]): WindowPlacement {
  const from = (p ? matchDisplay(p, displays) : undefined) ?? displays.find((d) => d.primary) ?? to;
  const box = p?.bounds ?? { x: to.workArea.x + to.workArea.width * 0.15, y: to.workArea.y + to.workArea.height * 0.1, width: to.workArea.width * 0.7, height: to.workArea.height * 0.8 };
  return { bounds: p?.bounds ? boxOnDisplay(box, from.workArea, to.workArea) : boxOnDisplay(box, to.workArea, to.workArea), displayId: to.id, ...(p?.maximized ? { maximized: true } : {}), monitor: describeDisplay(to, displays) };
}

function PresetEditor({ preset, displays, onDone }: { preset: WindowPreset; displays?: DisplayInfo[]; onDone: () => void }) {
  const workspaces = useWorkspaces((s) => s.workspaces);
  const [draft, setDraft] = useState<WindowPreset>(preset);
  const used = new Set([draft.main.workspaceId, ...draft.windows.map((w) => w.workspaceId)].filter(Boolean) as string[]);
  const setWin = (i: number, w: PresetWindow) => setDraft((d) => ({ ...d, windows: d.windows.map((x, j) => (j === i ? w : x)) }));
  /**
   * What a row (the main window, -1, or window i) shows. A workspace is in one window of a preset at a time, so choosing
   * one another row shows swaps the two; a window left with nothing to show leaves the preset.
   */
  const assign = (row: number, id: string | undefined) =>
    setDraft((d) => {
      const old = row < 0 ? d.main.workspaceId : d.windows[row]?.workspaceId;
      const other = id ? (d.main.workspaceId === id ? -1 : d.windows.findIndex((w) => w.workspaceId === id)) : -2;
      const windows = d.windows.map((w, j) => (j === row && id ? { ...w, workspaceId: id } : j === other ? { ...w, workspaceId: old ?? '' } : w)).filter((w) => w.workspaceId);
      const main = row < 0 ? { ...d.main, workspaceId: id } : other === -1 ? { ...d.main, workspaceId: old } : d.main;
      return { ...d, main, windows };
    });
  const free = workspaces.find((w) => !used.has(w.id));

  const monitor = (p: WindowPlacement | undefined, set: (p: WindowPlacement | undefined) => void, label: string) =>
    displays?.length ? (
      <select
        className="input sm"
        aria-label={`${label}: monitor`}
        value={p?.displayId ?? ''}
        onChange={(e) => {
          const to = displays.find((d) => String(d.id) === e.target.value);
          set(to ? placeOn(p, to, displays) : p);
        }}
      >
        {p?.displayId === undefined || !displays.some((d) => d.id === p.displayId) ? <option value="">{p ? 'A monitor not connected now' : 'Where it opens'}</option> : null}
        {displays.map((d) => (
          <option key={d.id} value={d.id}>
            {displayLabel(d, displays)}
          </option>
        ))}
      </select>
    ) : null;
  const maximized = (p: WindowPlacement | undefined, set: (p: WindowPlacement | undefined) => void, label: string) =>
    p ? (
      <label className="sw-preset-check">
        <input type="checkbox" checked={!!p.maximized} onChange={(e) => set({ ...p, maximized: e.target.checked })} aria-label={`${label}: maximized`} /> Maximized
      </label>
    ) : null;
  const pick = (value: string | undefined, onPick: (id: string) => void, label: string, allowNone?: boolean) => (
    <select className="input sm" aria-label={`${label}: workspace`} value={value ?? ''} onChange={(e) => onPick(e.target.value)}>
      {allowNone ? <option value="">Keep what it shows</option> : null}
      {value && !workspaces.some((w) => w.id === value) ? <option value={value}>A removed workspace</option> : null}
      {workspaces.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
          {w.id !== value && used.has(w.id) ? ' (swaps)' : ''}
        </option>
      ))}
    </select>
  );

  const save = async () => {
    await replacePreset({ ...draft, name: draft.name.trim() || preset.name });
    useApp.getState().toast(`Saved “${draft.name.trim() || preset.name}”.`, 'ok');
    onDone();
  };

  return (
    <Modal
      title={`Edit “${preset.name}”`}
      onClose={onDone}
      footer={
        <>
          <button className="btn ghost" onClick={onDone}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void save()}>
            Save preset
          </button>
        </>
      }
    >
      <div className="sw-settings sw-presets">
        <label className="sw-preset-name">
          <span className="faint small">Name</span>
          <input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={WS_LIMITS.name} aria-label="Preset name" />
        </label>
        {displays ? null : <p className="faint small">Monitors can be chosen in the desktop app.</p>}
        <ul className="sw-preset-edit">
          <li>
            <b>Main window</b>
            {pick(draft.main.workspaceId, (id) => assign(-1, id || undefined), 'Main window', true)}
            {monitor(draft.main.placement, (p) => setDraft((d) => ({ ...d, main: { ...d.main, placement: p } })), 'Main window')}
            {maximized(draft.main.placement, (p) => setDraft((d) => ({ ...d, main: { ...d.main, placement: p } })), 'Main window')}
          </li>
          {draft.windows.map((w, i) => (
            <li key={i}>
              <b>Window {i + 1}</b>
              {pick(w.workspaceId, (id) => assign(i, id), `Window ${i + 1}`)}
              {monitor(w.placement, (p) => setWin(i, { workspaceId: w.workspaceId, ...(p ? { placement: p } : {}) }), `Window ${i + 1}`)}
              {maximized(w.placement, (p) => setWin(i, { workspaceId: w.workspaceId, ...(p ? { placement: p } : {}) }), `Window ${i + 1}`)}
              <button className="sw-icon-btn" onClick={() => setDraft((d) => ({ ...d, windows: d.windows.filter((_, j) => j !== i) }))} aria-label={`Remove window ${i + 1} from the preset`} title="Remove this window from the preset">
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
        <button className="btn sm ghost" disabled={!free || draft.windows.length >= WS_LIMITS.windows} onClick={() => free && setDraft((d) => ({ ...d, windows: [...d.windows, { workspaceId: free.id }] }))}>
          <Plus size={12} /> Add a window
        </button>
      </div>
    </Modal>
  );
}
