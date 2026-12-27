/**
 * The strips a theme cannot hide (Theme Studio, 2026-11-20): the way out of a temporary preview, and the notice that the
 * safe appearance is on. Each is plain DOM appended to its document's body, so it works in the main window, a workspace
 * window and a panel window alike, and it is styled inline with its own fixed colours: whatever the previewed theme does
 * to text, surfaces or buttons, this strip stays readable. Under the system's forced colours it takes the system's.
 * Escape leaves a preview once nothing else (a menu, a dialog, a picker) has taken the key.
 */
const ID = 'aos-theme-strip';
/** Open overlays that take Escape first. Theme Studio's preview draws sample menus and dialogs inside `.th-scope`: not open. */
export const OVERLAYS = ['.modal-backdrop', '.modal', '[role="dialog"]', '[role="alertdialog"]', '.sw-menu', '.sw-palette'].map((s) => `${s}:not(.th-scope *)`).join(', ');

interface StripAction { label: string; primary?: boolean; run: () => void }
interface Strip { text: string; actions: StripAction[]; onEscape?: () => void }

const shown = new WeakMap<Document, { el: HTMLElement; off: () => void }>();

export function hideStrip(doc: Document): void {
  const cur = shown.get(doc);
  if (!cur) return;
  cur.off();
  cur.el.remove();
  shown.delete(doc);
}

export function showStrip(doc: Document, strip: Strip): void {
  hideStrip(doc);
  const win = doc.defaultView;
  if (!doc.body || !win) return;
  const el = doc.createElement('div');
  el.id = ID;
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', 'Theme preview');
  // its own colours, on purpose: this is the one surface that must not follow the theme being tried
  el.style.cssText = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:2147483000;display:flex;align-items:center;gap:10px;max-width:calc(100vw - 24px);padding:7px 8px 7px 14px;border-radius:10px;background:#101014;color:#ffffff;border:1px solid #8f8fa3;box-shadow:0 10px 30px rgba(0,0,0,.55);font:500 13px/1.3 system-ui,"Segoe UI",sans-serif;forced-color-adjust:auto;color-scheme:dark';
  const text = doc.createElement('span');
  text.textContent = strip.text;
  text.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  el.appendChild(text);
  for (const a of strip.actions) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.textContent = a.label;
    b.style.cssText = `flex:none;padding:5px 11px;border-radius:7px;font:inherit;cursor:pointer;border:1px solid ${a.primary ? '#ffffff' : '#8f8fa3'};background:${a.primary ? '#ffffff' : 'transparent'};color:${a.primary ? '#101014' : '#ffffff'}`;
    b.addEventListener('click', a.run);
    el.appendChild(b);
  }
  doc.body.appendChild(el);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !strip.onEscape) return;
    // a menu, dialog or picker that is open takes Escape first; the preview goes on the next press
    if (doc.querySelector(OVERLAYS)) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    strip.onEscape();
  };
  win.addEventListener('keydown', onKey);
  shown.set(doc, { el, off: () => win.removeEventListener('keydown', onKey) });
}

export const stripShown = (doc: Document): boolean => shown.has(doc);
