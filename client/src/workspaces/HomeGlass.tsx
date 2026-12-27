import { useEffect, useRef, useState, type RefObject } from 'react';
import { identStyle } from '../teams/identity';
import type { CrewMember } from './crew';
import { themeHosts } from '../themes/runtime';
import { onThemeFor } from '../themes/useTheme';

/**
 * Home's light (the owner, 2026-11-09).
 * The look he approved is docs/design/home-glass-direction-2026-11-09.html; his reference for the direction was the
 * voice panel, and he was clear it was a direction and not a thing to rebuild. Three pieces, all decoration over real
 * readings: pools of light that drift behind Home's sheet of glass, a light that follows the pointer across a glass
 * card, and the ribbon on the Continue card, one strand per thread in its agent's own hue, moving more the busier that
 * agent is. Nothing here reads, sends or starts anything. Motion follows data-fx like the rest of the frame and stops
 * while the window is hidden; without it the ribbon is drawn once and stands still.
 */
const html = () => document.documentElement;
/**
 * Motion runs only where someone can see it (upgrade plan 0.1, 2026-11-10): effects on, the window visible, and the
 * stage marked live by useHomeLive (the window focused and input within the last minute).
 */
const moving = (stage: Element | null) => html().hasAttribute('data-fx') && !document.hidden && !!stage?.classList.contains('hm-live');
const IDLE_MS = 60_000;
/** The ribbon draws at most 30 times a second, whatever the display's rate (the owner’s run at 144 to 174 Hz). */
const FRAME_MS = 1000 / 30;

/**
 * Marks the stage `hm-live` while the window is visible and focused and there was input in the last minute. The
 * stylesheet pauses Home's animations without it, and the ribbon stands still. Layout only.
 */
export function useHomeLive(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const stage = ref.current;
    if (!stage) return;
    let lastInput = Date.now();
    let timer = 0;
    const set = () => {
      const live = !document.hidden && document.hasFocus() && Date.now() - lastInput < IDLE_MS;
      stage.classList.toggle('hm-live', live);
      // the idle check ticks only while live; once still, the next input or focus wakes it
      if (live && !timer) timer = window.setInterval(set, 5000);
      if (!live && timer) {
        window.clearInterval(timer);
        timer = 0;
      }
    };
    const input = () => {
      lastInput = Date.now();
      if (!stage.classList.contains('hm-live')) set();
    };
    set();
    window.addEventListener('focus', input);
    window.addEventListener('blur', set);
    document.addEventListener('visibilitychange', set);
    window.addEventListener('pointermove', input, { passive: true });
    window.addEventListener('keydown', input);
    return () => {
      if (timer) window.clearInterval(timer);
      window.removeEventListener('focus', input);
      window.removeEventListener('blur', set);
      document.removeEventListener('visibilitychange', set);
      window.removeEventListener('pointermove', input);
      window.removeEventListener('keydown', input);
    };
  }, [ref]);
}
/** How far a strand swings, by what its agent is doing. */
const SWING: Record<string, number> = { busy: 1, tools: 1, waits: 0.45, idle: 0.25, off: 0.12, bad: 0.12 };

/** The pools behind the glass: three soft discs that drift (CSS, under data-fx) and one that follows the pointer. */
export function HomeLight() {
  return (
    <div className="hm-light" aria-hidden>
      <i className="a" />
      <i className="b" />
      <i className="c" />
      <i className="p" />
    </div>
  );
}

/**
 * Writes where the pointer is onto the stage (--px, --py) and onto the glass card under it (--mx, --my), at most once a
 * frame, so the stylesheet can put a light there. Layout only.
 */
export function useGlassPointer(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const stage = ref.current;
    if (!stage) return;
    let raf = 0;
    let last: PointerEvent | undefined;
    const apply = () => {
      raf = 0;
      if (!last) return;
      const s = stage.getBoundingClientRect();
      stage.style.setProperty('--px', `${last.clientX - s.left}px`);
      stage.style.setProperty('--py', `${last.clientY - s.top}px`);
      const card = last.target instanceof Element ? last.target.closest<HTMLElement>('.hm-glass, .hm-card, .hm-body > .hm-sec') : null;
      if (card && stage.contains(card)) {
        const r = card.getBoundingClientRect();
        card.style.setProperty('--mx', `${last.clientX - r.left}px`);
        card.style.setProperty('--my', `${last.clientY - r.top}px`);
      }
    };
    const move = (e: PointerEvent) => {
      last = e;
      if (!raf) raf = window.requestAnimationFrame(apply);
    };
    stage.addEventListener('pointermove', move, { passive: true });
    return () => {
      stage.removeEventListener('pointermove', move);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [ref]);
}

/**
 * The ribbon: one strand of light per thread, in that agent's identity hue (read from the legend dot, so it is the same
 * colour the orb and the mark use), swinging by SWING. Pointing at a dot brings its strand forward and names it.
 */
export function Ribbon({ members }: { members: readonly CrewMember[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dots = useRef<HTMLSpanElement>(null);
  const [focus, setFocus] = useState(-1);
  const focusNow = useRef(-1);
  const time = useRef(0);
  const redraw = useRef<(() => void) | undefined>(undefined);
  // Home hands over a new array on every reading; the drawing depends only on who is listed and what each is doing
  const signature = members.map((m) => `${m.key}:${m.slot}:${m.tone}`).join('|');
  const shown = useRef(members);
  useEffect(() => {
    shown.current = members;
  }, [members]);

  useEffect(() => {
    const cv = canvas.current;
    const ctx = cv?.getContext('2d');
    if (!cv || !ctx) return;
    const stage = cv.closest('.hm-stage');
    // each strand in its agent's colour as the legend dot shows it (identity; a light theme may give it a light variant,
    // so it is read again when the theme changes)
    const sample = () => Array.from(dots.current?.children ?? []).map((d) => getComputedStyle(d).backgroundColor);
    let colors = sample();
    const swing = shown.current.map((m) => SWING[m.tone] ?? 0.2);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let raf = 0;
    let drawn = performance.now();
    let w = 0;
    let h = 0;
    const fit = () => {
      const r = cv.getBoundingClientRect();
      if (r.width === w && r.height === h) return;
      w = r.width;
      h = r.height;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const draw = () => {
      fit();
      ctx.clearRect(0, 0, w, h);
      if (!swing.length || !w) return;
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      const x0 = w * 0.34;
      const span = w - x0;
      const mid = (swing.length - 1) / 2;
      const apart = Math.min(6, 36 / swing.length);
      const reach = Math.min(24, h * 0.14);
      const t = time.current;
      const f = focusNow.current;
      // many strands add up to white where they cross, so each is fainter the more there are (seen with 12 on the owner’s
      // own threads, 2026-11-09)
      const many = Math.min(1, 5 / swing.length);
      swing.forEach((amp, i) => {
        const alpha = f < 0 ? 0.8 * (0.45 + 0.55 * many) : f === i ? 1 : 0.1;
        const speed = 0.3 + amp;
        ctx.beginPath();
        for (let x = x0; x <= w + 8; x += 8) {
          const u = Math.min(1, (x - x0) / span);
          const env = Math.pow(Math.sin(Math.PI * Math.min(1, u * 0.92 + 0.04)), 1.4);
          // the strands keep their distance from end to end: drawn through one point they made a solid white bar
          const y = h * 0.5 + (i - mid) * apart + env * (Math.sin(x * 0.012 + t * speed + i * 1.3) * reach * amp + Math.sin(x * 0.027 - t * speed * 0.7 + i) * reach * 0.38 * amp);
          if (x === x0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = colors[i] ?? '#fff';
        ctx.shadowBlur = 0;
        ctx.globalAlpha = alpha * 0.14 * many;
        ctx.lineWidth = 7;
        ctx.stroke();
        ctx.globalAlpha = alpha;
        ctx.lineWidth = f === i ? 2.2 : 1.5;
        ctx.shadowColor = colors[i] ?? '#fff';
        ctx.shadowBlur = f === i ? 22 : 14;
        ctx.stroke();
      });
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
      // the ribbon fades in and out at its ends instead of starting and stopping as a cut line. A mask, not a colour:
      // destination-in keeps only the gradient's alpha, so its black is no theme's and stays (docs/THEMES.md, masks)
      const fade = ctx.createLinearGradient(x0, 0, w, 0);
      fade.addColorStop(0, 'rgba(0, 0, 0, 0)');
      fade.addColorStop(0.24, 'rgba(0, 0, 0, 1)');
      fade.addColorStop(0.84, 'rgba(0, 0, 0, 1)');
      fade.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.globalCompositeOperation = 'destination-in';
      ctx.fillStyle = fade;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
    };
    const frame = (now: number) => {
      raf = 0;
      if (now - drawn >= FRAME_MS) {
        time.current += Math.min(0.1, (now - drawn) / 1000);
        drawn = now;
        draw();
      }
      if (moving(stage)) raf = window.requestAnimationFrame(frame);
    };
    const kick = () => {
      if (!moving(stage)) draw();
      else if (!raf) {
        drawn = performance.now();
        raf = window.requestAnimationFrame(frame);
      }
    };
    redraw.current = () => {
      if (!raf) draw();
    };
    kick();
    const fxWatch = new MutationObserver(kick);
    fxWatch.observe(html(), { attributes: true, attributeFilter: ['data-fx'] });
    if (stage) fxWatch.observe(stage, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', kick);
    const sized = new ResizeObserver(() => redraw.current?.());
    sized.observe(cv);
    // the theme changed: the colours are read again; a moving ribbon shows them on its next frame, a still one is drawn once
    let shownTheme = themeHosts.viewFor(cv.ownerDocument)?.compiled;
    const offTheme = onThemeFor(() => cv, (v) => {
      if (v.compiled === shownTheme) return;
      shownTheme = v.compiled;
      colors = sample();
      redraw.current?.();
    });
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      offTheme();
      fxWatch.disconnect();
      document.removeEventListener('visibilitychange', kick);
      sized.disconnect();
      redraw.current = undefined;
    };
    // the loop restarts only when a thread joins, leaves or changes what it is doing, not on every reading of the list
  }, [signature]);

  useEffect(() => {
    focusNow.current = focus;
    redraw.current?.();
  }, [focus]);

  const named = focus >= 0 ? members[focus] : undefined;
  return (
    <>
      <canvas className="hm-rb" ref={canvas} aria-hidden />
      {members.length ? (
        <span className="hm-rb-legend" aria-hidden>
          <span className="hm-rb-who">{named ? `${named.name} · ${named.state}` : `${members.length} thread${members.length === 1 ? '' : 's'}`}</span>
          <span className="hm-rb-dots" ref={dots}>
            {members.map((m, i) => (
              <i key={m.key} className="hm-rb-dot" style={identStyle(m.slot)} onPointerEnter={() => setFocus(i)} onPointerLeave={() => setFocus(-1)} />
            ))}
          </span>
        </span>
      ) : null}
    </>
  );
}
