import { useMemo, useRef } from 'react';
import { identity } from '@shared/identity';
import { drawOrb, fit, hexRgb, hueOrb, orbTheme, still, useFrame, warnOrb, type OrbState } from './orb';
import { useThemeOf } from '../themes/useTheme';

/**
 * An agent's orb (2026-10-30, the workspace frame): the call's orb drawing (orb.ts) in the agent's identity hue, small
 * and without the floor. Its energy reads the agent's real state: working breathes, running tools churns, waiting for
 * you pulses amber, idle and finished rest dim, paused or removed fade further, failed or blocked stays low. Decoration
 * only: the state is always also written beside it.
 */
export type CrewTone = 'busy' | 'tools' | 'waits' | 'idle' | 'off' | 'bad';

export function AgentOrb({ slot, tone, size = 44 }: { slot: number | undefined; tone: CrewTone; size?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const st = useRef({ orb: { e: 0.1, t: (slot ?? 0) * 3.1, ripple: 0 } as OrbState, wait: 1 });
  // the hue is the agent's identity; the waiting amber and the glass's light are its window's theme (the shared loop
  // draws the next frame with them: nothing is restarted)
  const theme = useThemeOf(ref)?.compiled;
  const pal = useMemo(() => {
    const { warn, spec } = orbTheme(theme);
    return tone === 'waits' ? warnOrb(warn, spec) : hueOrb(hexRgb(identity(slot).color), spec);
  }, [slot, tone, theme]);
  useFrame((dt) => {
    const canvas = ref.current, s = st.current;
    if (!canvas) return;
    // resting orbs (and every orb under reduced motion) redraw a few times a second, not on every frame
    s.wait += dt;
    const every = still() ? 0.25 : tone === 'busy' || tone === 'tools' || tone === 'waits' ? 0 : 1 / 12;
    if (s.wait < every) return;
    const step = s.wait;
    s.wait = 0;
    const ctx = fit(canvas, size, size);
    if (!ctx) return;
    const now = performance.now() / 1000;
    const goal = tone === 'tools' ? 0.66 + 0.16 * Math.sin(now * 3.3) : tone === 'busy' ? 0.5 + 0.08 * Math.sin(now * 1.7) : tone === 'waits' ? 0.28 + 0.16 * Math.sin(now * 2.4) : tone === 'bad' ? 0.14 : 0.06;
    drawOrb(ctx, size, size, s.orb, pal, goal, Math.min(0.1, step), { floor: false, dim: tone === 'idle' ? 0.6 : tone === 'off' ? 0.35 : 1 });
  });
  return <canvas ref={ref} className={`fr-orb t-${tone}`} style={{ width: size, height: size }} aria-hidden />;
}

/**
 * The same orb as a portrait (2026-11-09): an agent's face beside what it said, so it is the orb in the strip and the
 * orb in the conversation, not an orb in one place and a square tile in the other. Drawn once at a resting energy and
 * never animated: a long transcript costs nothing per frame, and the moving orb stays the mark of the agent's live state.
 */
export function AgentPortrait({ slot, size = 32 }: { slot: number | undefined; size?: number }) {
  const src = useMemo(() => portraitUrl(slot, size), [slot, size]);
  return src ? <img className="fr-orb fr-portrait" src={src} width={size} height={size} alt="" aria-hidden draggable={false} /> : <span className="fr-orb fr-portrait" style={{ display: 'block', width: size, height: size }} aria-hidden />;
}

/**
 * One drawing per agent and size, shared by every reply that agent wrote: a transcript of a thousand replies holds one
 * small image per agent, not a canvas (and its backing store) per message. The page's policy allows data: images.
 */
const portraits = new Map<string, string>();
function portraitUrl(slot: number | undefined, size: number): string {
  const key = `${slot ?? 'none'}:${size}`;
  const known = portraits.get(key);
  if (known !== undefined) return known;
  // no page to draw on (a server render): the portrait's empty frame stands in, as when a canvas gives no context
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return '';
  const canvas = document.createElement('canvas');
  const ctx = fit(canvas, size, size);
  if (!ctx) return '';
  // the energy an idle orb settles at, set directly (drawOrb eases toward its goal a little on every call)
  drawOrb(ctx, size, size, { e: 0.3, t: (slot ?? 0) * 3.1, ripple: 0 }, hueOrb(hexRgb(identity(slot).color)), 0.3, 0, { floor: false, dim: 0.9 });
  const url = canvas.toDataURL('image/png');
  portraits.set(key, url);
  return url;
}
