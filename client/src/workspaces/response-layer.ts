/**
 * The response layer (2026-10-28): how the workspace answers the hand. Adapted from Harbor Echo's
 * (frontend/components/experience/motion/response-layer.ts) at the owner’s request: "I like the 3D/Hologram style buttons,
 * subtle panel movements, glow accents and lighting effects" ("it doesn't need to be an exact port").
 *
 * One pointer listener per window, at most one paint per animation frame:
 * - the control under the pointer is lit where it is (data-lit, --mx/--my): buttons, places, cards, menu and list rows;
 * - the panel under it too, whose edge catches the light and whose face carries a soft light. Dockview draws a panel's
 *   content in an overlay beside its group, so a pointer over the content is traced back to the group it sits over;
 * - the room light follows it through the gaps (--room-x/--room-y on the light itself, so only it restyles);
 * - small cards ([data-tilt="<degrees>"]) turn toward it and lift (--tilt-rx/--tilt-ry);
 * - a press tips the button toward the point of contact (--press-rx/--press-ry) and leaves a ripple from it.
 * It runs while motion is on (data-motion="on", or no choice and the system allows motion) and the page is visible;
 * the pointer parts only for a pointer that hovers precisely, never touch. data-fx on <html> tells the CSS
 * (ide-horizon.css) that it may move. It is decoration only: it never sends, starts, opens or changes anything.
 */

/** Surfaces that light up where the pointer is. */
export const LIT_SURFACES = '.btn, .ide-add-tool, .ide-place, .ide-ws-card, .ide-agent-main, .sw-onboard-card, .sw-empty-tool, .sw-menu-item, .sw-lib-item, .list-row, button.ide-chip, .hm-start, .hm-row';
/** Plates whose edge catches the light, besides the dock's panels (found through their groups). */
export const LIT_PLATES = '.ide-nav.sw-rail, .sw-empty-card';
/** Controls a press tips toward the point of contact, with a ripple from it. */
export const PRESS_TARGETS = '.btn, .ide-add-tool:not(.icon)';
const TILT = '[data-tilt]';
const GROUP = '.dv-groupview';
const BODY = '.dv-render-overlay';
/** Every animation this layer starts carries this id, so it can be finished at once. */
export const TRANSIENT_ID = 'aos-response';

/** The app's Motion choice (data-motion: "on", "off" or none for the system's) against the system's preference. */
export function motionAllowed(choice: string | null, systemReduces: boolean): boolean {
  return choice === 'on' || (choice !== 'off' && !systemReduces);
}

/**
 * How a surface turns under the pointer (degrees for rotateX and rotateY): the side the pointer is on turns away, as if
 * pressed, by at most `reach` at the edges. `nx` and `ny` place the pointer on the surface (0..1, clamped); the centre
 * leaves it flat.
 */
export function tiltAt(nx: number, ny: number, reach: { x: number; y: number }): { rx: number; ry: number } {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return { rx: (0.5 - clamp(ny)) * 2 * reach.x, ry: (clamp(nx) - 0.5) * 2 * reach.y };
}

/** The ripple's final scale: a 16px dot that grows until it reaches the farthest corner of the control. */
export function rippleReach(x: number, y: number, width: number, height: number): number {
  return (Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) * 2) / 16;
}

/** Whether a panel's content overlay `body` lies over the content area of `group` (same sides, inside its height). */
export function overlays(body: { left: number; right: number; top: number; bottom: number }, group: { left: number; right: number; top: number; bottom: number }): boolean {
  return Math.abs(body.left - group.left) < 4 && Math.abs(body.right - group.right) < 4 && body.top >= group.top - 1 && body.bottom <= group.bottom + 1;
}

type Box = { x: number; y: number; w: number; h: number };
const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
};

/** The group a content overlay sits over (the overlay is a sibling of the grid, not inside its group). */
function groupUnder(body: HTMLElement): HTMLElement | null {
  const b = body.getBoundingClientRect();
  if (!b.width || !b.height) return null;
  for (const g of body.ownerDocument.querySelectorAll<HTMLElement>(GROUP)) if (overlays(b, g.getBoundingClientRect())) return g;
  return null;
}

export function attachResponseLayer(doc: Document): () => void {
  const view = doc.defaultView;
  const html = doc.documentElement;
  if (!view || typeof view.matchMedia !== 'function' || typeof view.requestAnimationFrame !== 'function') return () => undefined;
  const win: Window = view;
  // this document's own Element: a panel or workspace window's nodes are not instances of the main page's
  const WinElement = (win as Window & typeof globalThis).Element;
  const isElement = (t: EventTarget | null): t is Element => !!WinElement && t instanceof WinElement;
  const reduce = win.matchMedia('(prefers-reduced-motion: reduce)');
  const fine = win.matchMedia('(hover: hover) and (pointer: fine)');
  let full = false;
  let tracking = false;
  let pressing = false;
  let frame = 0;
  let pending: { x: number; y: number; target: Element | null } | null = null;
  let surface: HTMLElement | null = null;
  let plate: HTMLElement | null = null;
  let lastBody: HTMLElement | null = null;
  let lastBodyGroup: HTMLElement | null = null;
  let tilted: HTMLElement | null = null;
  let tiltBox: Box | null = null;
  let room: HTMLElement | null = null;

  const light = (current: HTMLElement | null, next: HTMLElement | null) => {
    if (current === next) return next;
    current?.removeAttribute('data-lit');
    next?.setAttribute('data-lit', '');
    return next;
  };
  const place = (el: HTMLElement | null, x: number, y: number) => {
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${Math.round(x - r.left)}px`);
    el.style.setProperty('--my', `${Math.round(y - r.top)}px`);
  };
  const roomLight = () => {
    if (!room?.isConnected) room = doc.querySelector<HTMLElement>('.hz-room-light');
    return room;
  };
  function releaseTilt() {
    tiltBox = null;
    if (!tilted) return;
    for (const name of ['--tilt-rx', '--tilt-ry']) tilted.style.removeProperty(name);
    tilted.removeAttribute('data-tilt-active');
    tilted = null;
  }
  function paint() {
    frame = 0;
    if (!pending) return;
    const { x, y, target } = pending;
    surface = light(surface, target?.closest<HTMLElement>(LIT_SURFACES) ?? null);
    place(surface, x, y);
    // the panel: its group directly (the tabs), or the group its content overlay sits over
    const body = target?.closest<HTMLElement>(BODY) ?? null;
    let group = target?.closest<HTMLElement>(GROUP) ?? null;
    if (body) {
      if (body !== lastBody || !lastBodyGroup?.isConnected) {
        lastBody = body;
        lastBodyGroup = groupUnder(body);
      }
      group = lastBodyGroup;
    }
    plate = light(plate, group ?? target?.closest<HTMLElement>(LIT_PLATES) ?? null);
    place(plate, x, y);
    const lamp = roomLight();
    lamp?.style.setProperty('--room-x', `${Math.round(x)}px`);
    lamp?.style.setProperty('--room-y', `${Math.round(y)}px`);
    html.setAttribute('data-pointer', 'in');
    const card = target?.closest<HTMLElement>(TILT) ?? null;
    if (card !== tilted) {
      releaseTilt();
      tilted = card;
      if (card) {
        tiltBox = boxOf(card);
        card.setAttribute('data-tilt-active', '');
      }
    }
    if (tilted) {
      tiltBox ??= boxOf(tilted);
      const nx = (x - tiltBox.x) / Math.max(1, tiltBox.w);
      const ny = (y - tiltBox.y) / Math.max(1, tiltBox.h);
      const reach = Number(tilted.getAttribute('data-tilt')) || 8;
      const turn = tiltAt(nx, ny, { x: reach * 0.8, y: reach });
      tilted.style.setProperty('--tilt-rx', `${turn.rx.toFixed(2)}deg`);
      tilted.style.setProperty('--tilt-ry', `${turn.ry.toFixed(2)}deg`);
    }
  }
  function clearPointer() {
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
    surface = light(surface, null);
    plate = light(plate, null);
    releaseTilt();
    html.setAttribute('data-pointer', 'out');
  }
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    pending = { x: e.clientX, y: e.clientY, target: isElement(e.target) ? e.target : null };
    if (!frame) frame = win.requestAnimationFrame(paint);
  };
  // leaving the window: pointerout with nowhere to go
  const onOut = (e: PointerEvent) => {
    if (!e.relatedTarget) clearPointer();
  };
  const onScroll = () => {
    tiltBox = null;
  };
  function animate(el: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    if (!full || doc.visibilityState === 'hidden' || typeof el.animate !== 'function') return null;
    const a = el.animate(keyframes, options);
    a.id = TRANSIENT_ID;
    return a;
  }
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !full || doc.visibilityState === 'hidden') return;
    const target = isElement(e.target) ? e.target.closest<HTMLElement>(PRESS_TARGETS) : null;
    if (!target || target.matches(":disabled, [aria-disabled='true']")) return;
    const r = target.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    target.style.setProperty('--px', `${Math.round(x)}px`);
    target.style.setProperty('--py', `${Math.round(y)}px`);
    // the press tips the control toward the point of contact (the CSS reads these under :active), cleared on release
    // so a later keyboard press stays level
    const tip = tiltAt(x / Math.max(1, r.width), y / Math.max(1, r.height), { x: 16, y: 10 });
    target.style.setProperty('--press-rx', `${tip.rx.toFixed(2)}deg`);
    target.style.setProperty('--press-ry', `${tip.ry.toFixed(2)}deg`);
    const level = () => {
      target.style.removeProperty('--press-rx');
      target.style.removeProperty('--press-ry');
      win.removeEventListener('pointerup', level);
      win.removeEventListener('pointercancel', level);
    };
    win.addEventListener('pointerup', level);
    win.addEventListener('pointercancel', level);
    animate(target, [{ opacity: 0.9, transform: 'scale(0)' }, { opacity: 0, transform: `scale(${rippleReach(x, y, r.width, r.height).toFixed(2)})` }], { duration: 640, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', pseudoElement: '::after' });
  };
  function finishTransients() {
    if (typeof doc.getAnimations !== 'function') return;
    for (const a of doc.getAnimations()) if (a.id === TRANSIENT_ID) a.finish();
  }

  function sync() {
    full = motionAllowed(html.getAttribute('data-motion'), reduce.matches);
    const visible = doc.visibilityState !== 'hidden';
    html.toggleAttribute('data-fx', full);
    const wantTrack = full && visible && fine.matches;
    if (wantTrack && !tracking) {
      doc.addEventListener('pointermove', onMove, { passive: true });
      doc.addEventListener('pointerout', onOut, { passive: true });
      win.addEventListener('scroll', onScroll, { passive: true, capture: true });
      win.addEventListener('resize', onScroll, { passive: true });
      tracking = true;
    } else if (!wantTrack && tracking) {
      doc.removeEventListener('pointermove', onMove);
      doc.removeEventListener('pointerout', onOut);
      win.removeEventListener('scroll', onScroll, { capture: true });
      win.removeEventListener('resize', onScroll);
      tracking = false;
      clearPointer();
    }
    const wantPress = full && visible;
    if (wantPress && !pressing) {
      doc.addEventListener('pointerdown', onDown, { passive: true });
      pressing = true;
    } else if (!wantPress && pressing) {
      doc.removeEventListener('pointerdown', onDown);
      pressing = false;
    }
    if (!wantPress) finishTransients();
  }

  // the Motion choice is data-motion on <html> (Shell.tsx); the system's preference and the pointer can change too
  const Observer = (win as Window & { MutationObserver?: typeof MutationObserver }).MutationObserver;
  const watch = typeof Observer === 'function' ? new Observer(sync) : null;
  watch?.observe(html, { attributes: true, attributeFilter: ['data-motion'] });
  reduce.addEventListener?.('change', sync);
  fine.addEventListener?.('change', sync);
  doc.addEventListener('visibilitychange', sync);
  sync();

  return () => {
    watch?.disconnect();
    reduce.removeEventListener?.('change', sync);
    fine.removeEventListener?.('change', sync);
    doc.removeEventListener('visibilitychange', sync);
    if (tracking) {
      doc.removeEventListener('pointermove', onMove);
      doc.removeEventListener('pointerout', onOut);
      win.removeEventListener('scroll', onScroll, { capture: true });
      win.removeEventListener('resize', onScroll);
    }
    if (pressing) doc.removeEventListener('pointerdown', onDown);
    tracking = false;
    pressing = false;
    clearPointer();
    finishTransients();
    roomLight()?.style.removeProperty('--room-x');
    roomLight()?.style.removeProperty('--room-y');
    html.removeAttribute('data-fx');
    html.removeAttribute('data-pointer');
  };
}
