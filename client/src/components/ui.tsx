import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from './focus-trap';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { X } from 'lucide-react';
import type { ProviderStatus } from '@shared/types';

export function Markdown({ text }: { text: string }) {
  // react-markdown renders no raw HTML by default; links are rendered inert (no navigation to local files).
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => (
            <a href={href} onClick={(e) => e.preventDefault()} title={href}>
              {children}
            </a>
          ),
          img: ({ alt }) => <span className="muted">[image: {alt || 'embedded'}]</span>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export function fmtDate(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function fmtShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
}

export function relTime(iso?: string): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** In-app replacement for window.confirm/prompt (native dialogs block the page and break keyboard flow). */
export function AskDialog({ req, onSettle }: { req: { title: string; message?: string; confirmLabel?: string; danger?: boolean; input?: { label?: string; placeholder?: string; initial?: string; required?: boolean; multiline?: boolean; type?: 'datetime-local' }; choices?: Array<{ id: string; label: string; danger?: boolean; primary?: boolean }>; details?: { summary: string; text: string } }; onSettle: (r: { ok: boolean; value?: string; choice?: string }) => void }) {
  const [value, setValue] = useState(req.input?.initial ?? '');
  const disabled = !!req.input?.required && !value.trim();
  const submit = () => !disabled && onSettle({ ok: true, value: req.input ? value : undefined });
  return (
    <Modal
      title={req.title}
      size="narrow"
      onClose={() => onSettle({ ok: false })}
      footer={
        <>
          <span className="grow" />
          <button className="btn ghost" onClick={() => onSettle({ ok: false })}>
            Cancel
          </button>
          {req.choices ? (
            req.choices.map((c) => (
              <button key={c.id} className={`btn ${c.danger ? 'danger' : c.primary ? 'primary' : ''}`} disabled={disabled} data-autofocus={c.primary ? true : undefined} onClick={() => onSettle({ ok: true, value: req.input ? value : undefined, choice: c.id })}>
                {c.label}
              </button>
            ))
          ) : (
            <button className={`btn ${req.danger ? 'danger' : 'primary'}`} disabled={disabled} onClick={submit}>
              {req.confirmLabel ?? 'OK'}
            </button>
          )}
        </>
      }
    >
      {req.message ? <p className="small muted" style={{ marginTop: 0 }}>{req.message}</p> : null}
      {req.details ? (
        <details className="ask-details">
          <summary className="small">{req.details.summary}</summary>
          <pre className="ask-details-text tiny">{req.details.text}</pre>
        </details>
      ) : null}
      {req.input ? (
        <div className="field">
          {req.input.label ? <label className="label">{req.input.label}</label> : null}
          {req.input.multiline ? (
            <textarea className="textarea" rows={4} value={value} placeholder={req.input.placeholder} onChange={(e) => setValue(e.target.value)} aria-label={req.input.label ?? req.title} />
          ) : (
            <input className="input" type={req.input.type ?? 'text'} value={value} placeholder={req.input.placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} aria-label={req.input.label ?? req.title} />
          )}
        </div>
      ) : null}
    </Modal>
  );
}

/** Arrow-key navigation between sibling [role=option] rows of a listbox. */
export function onListKeyDown(e: React.KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
  const current = (e.target as HTMLElement).closest('[role="option"]');
  const list = e.currentTarget;
  const options = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
  if (!options.length) return;
  e.preventDefault();
  const i = current ? options.indexOf(current as HTMLElement) : -1;
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : e.key === 'ArrowDown' ? Math.min(options.length - 1, i + 1) : Math.max(0, i - 1);
  options[next]?.focus();
}

/**
 * Floating UI (dialogs, popovers) goes into the window's own top layer, out of the box it was rendered in: a docked
 * panel's content is clipped to the panel and "fixed" there means the panel, not the window. The spatial shell's
 * layer is its root element (so dialogs keep their place among its layers); elsewhere, the page's body. The window is
 * the one the caller lives in (a popout window has its own).
 */
export function LayerPortal({ children }: { children: React.ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const doc = anchor.current?.ownerDocument ?? document;
    setHost(doc.querySelector<HTMLElement>('.sw-shell') ?? doc.body);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host ? createPortal(children, host) : null}
    </>
  );
}

// 'settings': the Settings window's fixed two-pane size (2026-11-12, settings.css)
type ModalProps = { title: React.ReactNode; children: React.ReactNode; onClose: () => void; footer?: React.ReactNode; size?: 'narrow' | 'wide' | 'settings' };

export function Modal(props: ModalProps) {
  return (
    <LayerPortal>
      <ModalBody {...props} />
    </LayerPortal>
  );
}

function ModalBody({ title, children, onClose, footer, size }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Tab stays in the dialog and focus returns to its opener on close (focus-trap.ts); called before the effect below
  // moves focus into the dialog, so the opener is still what has focus
  useFocusTrap(ref);
  const titleId = useId();
  // Callers pass a new onClose on every render. Keep the latest one in a ref so the mount effect runs once;
  // re-running it pulled focus back to the first control after every keystroke in a dialog's field.
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // only the dialog in front: one opened from another (a folder picker from Settings) leaves the other open (2026-12-23)
      if ([...(ref.current?.ownerDocument.querySelectorAll('.modal[aria-modal]') ?? [])].at(-1) === ref.current) close.current();
    };
    // a dialog shown in a panel's own window listens there
    const win = ref.current?.ownerDocument.defaultView ?? window;
    win.addEventListener('keydown', onKey);
    const root = ref.current;
    const first = root?.querySelector<HTMLElement>('[data-autofocus]') ?? root?.querySelector<HTMLElement>('input,textarea') ?? root?.querySelector<HTMLElement>('button,select,[tabindex]');
    first?.focus();
    return () => win.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${size ?? ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button className="btn ghost icon" aria-label="Close" onClick={onClose}>
            <X />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="empty">
      <h4>{title}</h4>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

/** Minimal line diff (LCS-free, by line equality with simple lookahead) good enough for review previews. */
export function LineDiff({ a, b }: { a: string; b: string }) {
  const al = a.replace(/\r\n/g, '\n').split('\n');
  const bl = b.replace(/\r\n/g, '\n').split('\n');
  const rows: Array<{ t: 'ctx' | 'add' | 'del'; s: string }> = [];
  let i = 0;
  let j = 0;
  while (i < al.length || j < bl.length) {
    if (i < al.length && j < bl.length && al[i] === bl[j]) {
      rows.push({ t: 'ctx', s: al[i]! });
      i++;
      j++;
      continue;
    }
    // lookahead: does al[i] appear soon in b? then lines in b before it are additions
    const nextInB = i < al.length ? bl.slice(j, j + 40).indexOf(al[i]!) : -1;
    const nextInA = j < bl.length ? al.slice(i, i + 40).indexOf(bl[j]!) : -1;
    if (nextInB >= 0 && (nextInA < 0 || nextInB <= nextInA)) {
      for (let k = 0; k < nextInB; k++) rows.push({ t: 'add', s: bl[j + k]! });
      j += nextInB;
    } else if (nextInA >= 0) {
      for (let k = 0; k < nextInA; k++) rows.push({ t: 'del', s: al[i + k]! });
      i += nextInA;
    } else {
      if (i < al.length) rows.push({ t: 'del', s: al[i++]! });
      if (j < bl.length) rows.push({ t: 'add', s: bl[j++]! });
    }
  }
  // collapse long unchanged runs
  const out: Array<{ t: 'ctx' | 'add' | 'del' | 'skip'; s: string }> = [];
  let run: typeof rows = [];
  const flush = () => {
    if (run.length > 8) {
      out.push(...run.slice(0, 3));
      out.push({ t: 'skip', s: `… ${run.length - 6} unchanged lines …` });
      out.push(...run.slice(-3));
    } else out.push(...run);
    run = [];
  };
  for (const r of rows) {
    if (r.t === 'ctx') run.push(r);
    else {
      flush();
      out.push(r);
    }
  }
  flush();
  return (
    <div className="diff" role="table" aria-label="Line diff">
      {out.map((r, k) => (
        <div key={k} className={`l ${r.t === 'skip' ? 'ctx' : r.t}`}>
          {r.t === 'add' ? '+ ' : r.t === 'del' ? '- ' : '  '}
          {r.s || ' '}
        </div>
      ))}
    </div>
  );
}

/** What a provider adapter can do on this machine, and how each status was established. */
export function CapabilityList({ p }: { p: ProviderStatus }) {
  return (
    <div>
      {p.capabilities.map((c) => (
        <div key={c.key} className="cap-row">
          <span>{c.label}</span>
          <span className="badge cap" data-s={c.status}>
            {c.status.replace('-', ' ')}
          </span>
          <span className="d">{c.detail}</span>
          {c.evidence ? <span className="e">{c.evidence}</span> : null}
        </div>
      ))}
    </div>
  );
}
