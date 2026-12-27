import { useRef } from 'react';
import { drawOrb, fit, orbTheme, parseRgb, rgba, still, useFrame, warnOrb, type OrbPalette, type OrbState, type Rgb } from '../components/orb';

/**
 * The call's orb and waveform (2026-10-30, the owner: "something like this ... in the new colours ... sleek/modern looking",
 * after a reference Aura showed him). The drawing is the shared orb (components/orb.ts, also every agent's orb in the
 * workspace frame) on the one animation loop, from refs, never React state. Both read real state only: the orb's energy
 * follows the voice speaking (the speaker's level) and the owner speaking (the microphone's level); the waveform follows
 * whichever is louder. Colours come from the identity (--vc-rgb, --vc-hi-rgb, --vc-alt-rgb on the element), amber while
 * muted. With reduced motion the orb holds still and only brightens with the levels. A voice talk call's brain at work
 * ('thinking', 2026-11-17) breathes as connecting does, still answering the voice's level.
 */
export type OrbMode = 'idle' | 'connecting' | 'live' | 'thinking' | 'muted' | 'ending' | 'ended' | 'elsewhere';

function palette(el: Element, muted: boolean): OrbPalette {
  const cs = getComputedStyle(el);
  const a = parseRgb(cs.getPropertyValue('--vc-rgb'), [169, 112, 255]);
  const hi = parseRgb(cs.getPropertyValue('--vc-hi-rgb'), [212, 184, 255]);
  const alt = parseRgb(cs.getPropertyValue('--vc-alt-rgb'), [255, 122, 217]);
  // muted is the theme's warning, and the glass's light the theme's, read with the rest each second (Theme Studio)
  const { warn, spec } = orbTheme({ kind: cs.getPropertyValue('--th-scheme').trim() === 'light' ? 'light' : 'dark', vars: { '--th-status-warn-rgb': cs.getPropertyValue('--th-status-warn-rgb'), '--th-text-primary-rgb': cs.getPropertyValue('--th-text-primary-rgb') } });
  return muted ? warnOrb(warn, spec) : { a, hi, alt, spec };
}

export function VoiceOrb({ mode, level, out, size, floor = true }: { mode: OrbMode; level: number; out: number; size: number; floor?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const s = useRef({ orb: { e: 0.15, t: 0, ripple: 0 } as OrbState, lv: 0, ov: 0, pal: null as ReturnType<typeof palette> | null, palAt: 0, palMuted: false });
  const live = mode === 'live' || mode === 'muted' || mode === 'thinking';
  const target = { lv: mode === 'live' ? level : 0, ov: live ? out : 0 };
  const W = size, H = floor ? Math.round(size * 1.08) : size;

  useFrame((dt) => {
    const canvas = ref.current, st = s.current;
    if (!canvas) return;
    const ctx = fit(canvas, W, H);
    if (!ctx) return;
    const now = performance.now();
    if (!st.pal || st.palMuted !== (mode === 'muted') || now - st.palAt > 1000) { st.palMuted = mode === 'muted'; st.pal = palette(canvas, st.palMuted); st.palAt = now; }
    st.lv += (target.lv - st.lv) * 0.2;
    st.ov += (target.ov - st.ov) * 0.25;
    const goal = mode === 'live' ? 0.32 + st.ov * 1.1 + st.lv * 0.45 : mode === 'connecting' || mode === 'ending' ? 0.45 + 0.2 * Math.sin(now / 260) : mode === 'thinking' ? 0.45 + 0.2 * Math.sin(now / 260) + st.ov * 0.8 : mode === 'muted' ? 0.18 + st.ov * 0.8 : mode === 'idle' ? 0.2 : 0.1;
    drawOrb(ctx, W, H, st.orb, st.pal, goal, dt, { floor, dim: mode === 'ended' || mode === 'elsewhere' ? 0.45 : 1 });
  });

  return <canvas ref={ref} className={`vc-orb m-${mode}`} style={{ width: W, height: H }} aria-hidden />;
}

/** The waveform under the orb: bars from the centre out, the louder of the voice and the microphone. */
export function VoiceWave({ active, level, out, muted, width = 220, height = 34 }: { active: boolean; level: number; out: number; muted: boolean; width?: number; height?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const s = useRef({ d: 0, t: 0, pal: null as ReturnType<typeof palette> | null, palAt: 0, palMuted: false });
  const drive = active ? Math.max(out, muted ? 0 : level) : 0;
  useFrame((dt) => {
    const canvas = ref.current, st = s.current;
    if (!canvas) return;
    const ctx = fit(canvas, width, height);
    if (!ctx) return;
    const now = performance.now();
    if (!st.pal || st.palMuted !== muted || now - st.palAt > 1000) { st.palMuted = muted; st.pal = palette(canvas, muted); st.palAt = now; }
    const { a, hi } = st.pal;
    st.d += (drive - st.d) * 0.3;
    if (!still()) st.t += dt * 6;
    ctx.clearRect(0, 0, width, height);
    const n = 31, gap = width / n, mid = (n - 1) / 2;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(i - mid) / mid;
      const env = Math.cos(d * Math.PI * 0.5) ** 1.4;
      const wob = 0.55 + 0.45 * Math.abs(Math.sin(st.t + i * 0.7) * Math.cos(st.t * 0.6 - i * 0.33));
      const h = Math.max(2, (0.08 + Math.min(1, st.d * 1.8) * wob) * env * height);
      const c: Rgb = [a[0] + (hi[0] - a[0]) * (1 - d), a[1] + (hi[1] - a[1]) * (1 - d), a[2] + (hi[2] - a[2]) * (1 - d)];
      ctx.fillStyle = rgba(c, active ? 0.35 + 0.6 * (1 - d) : 0.2);
      ctx.fillRect(i * gap + gap * 0.3, (height - h) / 2, Math.max(1.5, gap * 0.4), h);
    }
  });
  return <canvas ref={ref} className="vc-wave" style={{ width, height }} aria-hidden />;
}
