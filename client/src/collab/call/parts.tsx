import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { drawOrb, fit, orbTheme, parseRgb, useFrame, warnOrb, type OrbPalette, type OrbState } from '../../components/orb';
import { levelMeter, type LevelMeter } from './media';

/**
 * The shared call's own controls (package 6A), in the Voice panel's language: a person's identity orb (the app's shared orb,
 * components/orb.ts, lit by how loud that person is), round glass buttons with their word under them, a switch, a pill
 * select and a small glass popover. No native checkbox and no default-styled control is used in the call.
 */

function palette(el: Element, muted: boolean): OrbPalette {
  const cs = getComputedStyle(el);
  const a = parseRgb(cs.getPropertyValue('--call-rgb'), [169, 112, 255]);
  const hi = parseRgb(cs.getPropertyValue('--call-hi-rgb'), [212, 184, 255]);
  const alt = parseRgb(cs.getPropertyValue('--call-alt-rgb'), [255, 122, 217]);
  const { warn, spec } = orbTheme({ kind: cs.getPropertyValue('--th-scheme').trim() === 'light' ? 'light' : 'dark', vars: { '--th-status-warn-rgb': cs.getPropertyValue('--th-status-warn-rgb'), '--th-text-primary-rgb': cs.getPropertyValue('--th-text-primary-rgb') } });
  return muted ? warnOrb(warn, spec) : { a, hi, alt, spec };
}

/** A meter on a stream for as long as the stream is the same; read by the animation loop only. */
export function useMeter(stream: MediaStream | null): React.MutableRefObject<LevelMeter | null> {
  const m = useRef<LevelMeter | null>(null);
  useEffect(() => { const meter = levelMeter(stream); m.current = meter; return () => { meter.close(); if (m.current === meter) m.current = null; }; }, [stream]);
  return m;
}

/** Whether the person speaks now (a level above the floor for a moment), as a state the caption says in words. */
export function useSpeaking(meter: React.MutableRefObject<LevelMeter | null>, active: boolean): boolean {
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => {
    if (!active) { setSpeaking(false); return; }
    let quiet = 0;
    const t = setInterval(() => { const lv = meter.current?.read() ?? 0; if (lv > 0.06) { quiet = 0; setSpeaking(true); } else if (++quiet > 3) setSpeaking(false); }, 150);
    return () => clearInterval(t);
  }, [meter, active]);
  return speaking;
}

/** A person's identity orb: the shared orb in the app's identity colours (the warning's while muted), its energy their voice. */
export function CallOrb({ meter, muted, size, dim }: { meter: React.MutableRefObject<LevelMeter | null>; muted: boolean; size: number; dim?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const s = useRef({ orb: { e: 0.15, t: 0, ripple: 0 } as OrbState, lv: 0, pal: null as OrbPalette | null, palAt: 0, palMuted: false });
  const W = Math.max(40, Math.round(size)), H = Math.round(W * 1.08);
  useFrame((dt) => {
    const canvas = ref.current, st = s.current;
    if (!canvas) return;
    const ctx = fit(canvas, W, H);
    if (!ctx) return;
    const now = performance.now();
    if (!st.pal || st.palMuted !== muted || now - st.palAt > 1000) { st.palMuted = muted; st.pal = palette(canvas, muted); st.palAt = now; }
    st.lv += ((muted ? 0 : meter.current?.read() ?? 0) - st.lv) * 0.25;
    drawOrb(ctx, W, H, st.orb, st.pal, muted ? 0.16 : 0.24 + st.lv * 1.2, dt, { floor: true, dim: dim ? 0.5 : 1 });
  });
  return <canvas ref={ref} className="call-orb" style={{ width: W, height: H }} aria-hidden />;
}

/** The size of an element, kept as it changes; the element may mount later (a callback ref). */
export function useSize<T extends HTMLElement>(): [(el: T | null) => void, { w: number; h: number }] {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => { const r = e!.contentRect; setSize((p) => (Math.abs(p.w - r.width) < 2 && Math.abs(p.h - r.height) < 2 ? p : { w: r.width, h: r.height })); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size];
}

/** A round glass button with its word under it (the Voice panel's), optionally pressed, warned, the start or the end. */
export function Round({ icon, label, name, onClick, on, warn, kind, disabled, title, pressed, onDown, onUp }: {
  icon: ReactNode; label: string; name?: string; onClick?: () => void; on?: boolean; warn?: boolean; kind?: 'start' | 'end'; disabled?: boolean; title?: string; pressed?: boolean;
  onDown?: () => void; onUp?: () => void;
}) {
  return <button type="button" className={`call-round${on ? ' on' : ''}${warn ? ' warn' : ''}${kind ? ` ${kind}` : ''}`} aria-label={name ?? label} title={title ?? name ?? label} disabled={disabled}
    aria-pressed={pressed} onClick={onClick} onPointerDown={onDown} onPointerUp={onUp} onPointerLeave={onUp}>
    <span className="call-round-face">{icon}</span>
    <span className="call-round-label">{label}</span>
  </button>;
}

/** A switch (never a native checkbox), its words beside it, and a reason under it when it cannot be turned on. */
export function Switch({ checked, onChange, disabled, label, about, why }: { checked: boolean; onChange: (on: boolean) => void; disabled?: boolean; label: ReactNode; about?: ReactNode; why?: string | null }) {
  const id = useId();
  return <div className={`call-switch-row${disabled ? ' off' : ''}`}>
    <button type="button" role="switch" aria-checked={checked} aria-labelledby={`${id}-l`} className={`call-switch${checked ? ' on' : ''}`} disabled={disabled} onClick={() => onChange(!checked)}><span /></button>
    <div>
      <div id={`${id}-l`} className="call-switch-label">{label} <b className="call-switch-word">{checked ? 'On' : 'Off'}</b></div>
      {about ? <div className="call-switch-about">{about}</div> : null}
      {why ? <div className="call-why">{why}</div> : null}
    </div>
  </div>;
}

/** A select in a glass pill, with its label. */
export function Pill({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: Array<{ value: string; label: string }> }) {
  const id = useId();
  return <div className="call-field"><label htmlFor={id}>{label}</label>
    <span className="call-pill"><select id={id} value={value} onChange={(e) => onChange(e.target.value)}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select><ChevronDown size={14} aria-hidden /></span>
  </div>;
}

/** A glass popover above the call bar; Escape or a click outside closes it. */
export function Popover({ open, onClose, children, label }: { open: boolean; onClose: () => void; children: ReactNode; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const down = (e: PointerEvent) => { const el = ref.current; if (el && !el.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.call-round')) onClose(); };
    const doc = ref.current?.ownerDocument ?? document;
    doc.addEventListener('keydown', key);
    doc.addEventListener('pointerdown', down);
    return () => { doc.removeEventListener('keydown', key); doc.removeEventListener('pointerdown', down); };
  }, [open, onClose]);
  return open ? <div ref={ref} className="call-pop" role="dialog" aria-label={label}>{children}</div> : null;
}
