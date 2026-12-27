import { useEffect, useRef, useState } from 'react';
import { Minus, Plus, Settings2, Type } from 'lucide-react';
import { TEXT_SCALE_PRESETS, UI_SCALE_PRESETS, type PrefsPatch, type ShellPrefs } from '@shared/workspaces';
import { LayerPortal } from '../components/ui';
import { useApp } from '../store';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { desktop } from './desktop';
import { autoUiScale, effectiveScale, percent, scaleMode, stepScale, textScaleOf } from './scale';

/**
 * Interface scale and reading text size (2026-10-11, the owner’s "Agent Operations" brief): one click per preset, an
 * Automatic choice, and a separate text size so conversations, the editor and the terminal can read larger without
 * enlarging the whole interface. Each choice is saved at once (the service keeps it across restarts) and applies
 * without a restart; a chosen scale is stored as fixed, so it never falls back to the automatic one.
 */
export function usePrefsPatch() {
  const toast = useApp((s) => s.toast);
  return (p: PrefsPatch) => {
    const prefs = useWorkspaces.getState().prefs;
    const local: Partial<ShellPrefs> = {
      ...(p.uiScale !== undefined ? { uiScale: p.uiScale } : {}),
      ...(p.uiScaleMode !== undefined ? { uiScaleMode: p.uiScaleMode } : {}),
      ...(p.textScale !== undefined ? { textScale: p.textScale } : {}),
      ...(p.backdrop ? { backdrop: { ...prefs.backdrop, ...p.backdrop } } : {}),
      ...(p.gettingStartedSeen !== undefined ? { gettingStartedSeen: p.gettingStartedSeen } : {}),
    };
    useWorkspaces.getState().setPrefs(local);
    void wsApi.prefs(p).catch((e) => toast(`Not saved: ${(e as Error).message}`, 'warn'));
  };
}

/** The interface scale presets plus Automatic, as one segmented control. */
export function ScaleChoices({ compact = false }: { compact?: boolean }) {
  const prefs = useWorkspaces((s) => s.prefs);
  const patch = usePrefsPatch();
  const auto = scaleMode(prefs) === 'auto';
  return (
    <div className={`seg sw-scale-seg${compact ? ' compact' : ''}`} role="group" aria-label="Interface scale">
      <button aria-pressed={auto} title={`Automatic for this screen: ${percent(autoUiScale())} here`} onClick={() => patch({ uiScaleMode: 'auto' })}>
        Auto{compact ? '' : ` · ${percent(autoUiScale())}`}
      </button>
      {UI_SCALE_PRESETS.map((z) => (
        <button key={z} aria-pressed={!auto && Math.abs(prefs.uiScale - z) < 0.001} onClick={() => patch({ uiScaleMode: 'fixed', uiScale: z })}>
          {percent(z)}
        </button>
      ))}
    </div>
  );
}

/** The reading text size presets. */
export function TextSizeChoices() {
  const prefs = useWorkspaces((s) => s.prefs);
  const patch = usePrefsPatch();
  const t = textScaleOf(prefs);
  return (
    <div className="seg sw-scale-seg" role="group" aria-label="Text size">
      {TEXT_SCALE_PRESETS.map((z) => (
        <button key={z} aria-pressed={Math.abs(t - z) < 0.001} onClick={() => patch({ textScale: z })}>
          {z === 1 ? 'Normal' : percent(z)}
        </button>
      ))}
    </div>
  );
}

/**
 * The status bar's way into the scale (the discoverable shortcut): shows the scale in use and opens the choices above
 * it. − and + step through the presets; "All settings…" opens the Settings dialog.
 */
export function ScaleStatus({ onOpenSettings }: { onOpenSettings: () => void }) {
  const prefs = useWorkspaces((s) => s.prefs);
  const patch = usePrefsPatch();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const auto = scaleMode(prefs) === 'auto', now = effectiveScale(prefs), text = textScaleOf(prefs);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !pop.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
    };
  }, [open]);
  const rect = open ? button.current?.getBoundingClientRect() : undefined;
  return (
    <>
      <button
        ref={button}
        className={`ide-st-item ide-st-scale${open ? ' on' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Interface scale and text size"
        onClick={() => setOpen((o) => !o)}
      >
        <Type size={12} aria-hidden />
        {auto ? `Auto · ${percent(now)}` : percent(now)}
        {text !== 1 ? <span className="ide-st-faint">· text {percent(text)}</span> : null}
      </button>
      {open && rect ? (
        <LayerPortal>
          <div ref={pop} className="sw-scale-pop" role="dialog" aria-label="Interface scale" style={{ right: Math.max(8, window.innerWidth - rect.right), bottom: Math.max(8, window.innerHeight - rect.top + 6) }}>
            <div className="sw-scale-head">
              <b>Interface scale</b>
              <span className="faint small">{auto ? `Automatic · ${percent(now)} on this screen` : `${percent(now)}, kept until you change it`}</span>
            </div>
            <div className="sw-scale-row">
              <button className="btn sm ghost icon" aria-label="Smaller" disabled={!auto && now <= UI_SCALE_PRESETS[0]} onClick={() => patch({ uiScaleMode: 'fixed', uiScale: stepScale(now, -1) })}>
                <Minus size={13} />
              </button>
              <ScaleChoices compact />
              <button className="btn sm ghost icon" aria-label="Larger" disabled={!auto && now >= UI_SCALE_PRESETS[UI_SCALE_PRESETS.length - 1]!} onClick={() => patch({ uiScaleMode: 'fixed', uiScale: stepScale(now, 1) })}>
                <Plus size={13} />
              </button>
            </div>
            <div className="sw-scale-head">
              <b>Text size</b>
              <span className="faint small">Conversations, editor and terminal, on top of the scale</span>
            </div>
            <TextSizeChoices />
            {!desktop.available ? <p className="faint small">In a browser tab, use the browser’s zoom. The interface scale works in the desktop app.</p> : null}
            <button
              className="btn sm ghost sw-scale-more"
              onClick={() => {
                setOpen(false);
                onOpenSettings();
              }}
            >
              <Settings2 size={12} /> All settings…
            </button>
          </div>
        </LayerPortal>
      ) : null}
    </>
  );
}
