import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, BrainCircuit, Check, CheckCheck, ChevronDown, Download, RotateCcw, Settings2 } from 'lucide-react';
import { shellNavigator, useApp } from '../store';
import { api } from '../api';
import { ReleaseOffer, useUpdateStatus } from './ReleaseUpdates';
import { useNeedsYou, type NeedItem } from '../command/needs';
import { MARK_LABEL } from '../command/needsMarks';
import { OPEN_NEEDS_EVENT } from '../notifications/events';
import { Modal } from './ui';
import type { AttentionMark } from '@shared/orchestration';

/** Close a top-bar menu on Escape or a click outside it. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const on = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) close();
    };
    window.addEventListener('pointerdown', on);
    window.addEventListener('keydown', on);
    return () => {
      window.removeEventListener('pointerdown', on);
      window.removeEventListener('keydown', on);
    };
  }, [open, close]);
  return ref;
}

/** The concept's bell: what needs the owner across projects, from recorded evidence first (`command/needs.tsx`). Each row can be
 * marked Seen, Snoozed (four hours) or Resolved; handled rows stay under "Handled" with Reopen (2026-10-13). */
export function NeedsYouBell() {
  const { items, handled, setMark } = useNeedsYou();
  const [open, setOpen] = useState(false);
  const [showHandled, setShowHandled] = useState(false);
  // "Show all" (2026-11-03): the whole list in a dialog, where "+N more on the project pages" named a place the frame lacks
  const [all, setAll] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  // a click on a Windows notification about several things at once opens this list (2026-10-27)
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_NEEDS_EVENT, show);
    return () => window.removeEventListener(OPEN_NEEDS_EVENT, show);
  }, []);
  const shown = items.slice(0, 12);
  const row = (it: NeedItem, mark?: AttentionMark) => (
    <div key={it.key} className={`needs-item${mark ? ' handled' : ''}`}>
      <button
        role="menuitem"
        className={`needs-row t-${it.tone}`}
        onClick={() => {
          setOpen(false);
          setAll(false);
          it.onClick();
        }}
      >
        <span className="nr-ico">{it.icon}</span>
        <span className="nr-text">
          <b>{it.text}</b>
          {it.meta || mark ? <em>{[mark ? `${MARK_LABEL[mark.state]}${mark.until ? ` until ${new Date(mark.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}` : '', it.meta].filter(Boolean).join(' · ')}</em> : null}
        </span>
      </button>
      <span className="nr-actions">
        {mark ? (
          <button className="nr-act" onClick={() => void setMark(it, 'open')} title="Show it as needing you again" aria-label={`Reopen: ${it.text}`}>
            <RotateCcw />
          </button>
        ) : (
          <>
            <button className="nr-act" onClick={() => void setMark(it, 'acknowledged')} title="Seen: stop counting it until it changes" aria-label={`Seen: ${it.text}`}>
              <Check />
            </button>
            <button className="nr-act" onClick={() => void setMark(it, 'snoozed')} title="Snooze: hide it for four hours" aria-label={`Snooze: ${it.text}`}>
              <BellOff />
            </button>
            {it.canResolve ? (
              <button className="nr-act" onClick={() => void setMark(it, 'resolved')} title="Resolve: it is dealt with" aria-label={`Resolve: ${it.text}`}>
                <CheckCheck />
              </button>
            ) : null}
          </>
        )}
      </span>
      {!mark && it.actions?.length ? (
        <span className="at-actions" style={{ gridColumn: '1 / -1', padding: '0 8px 6px 40px', marginTop: 0 }}>
          {it.actions.map((a) => (
            <button key={a.label} className={`btn sm${a.primary ? ' primary' : ' ghost'}`} title={a.title} onClick={() => {
              setOpen(false);
              setAll(false);
              void a.run();
            }}>
              {a.label}
            </button>
          ))}
        </span>
      ) : null}
    </div>
  );
  return (
    <div className="tb-menu" ref={ref}>
      <button className={`tb-icon tb-bell ${items.length ? 'has' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={items.length ? `${items.length} thing${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''} you` : 'Nothing needs you'} aria-label={`Needs you: ${items.length}`}>
        <Bell />
        {items.length ? <span className="tb-badge">{items.length > 99 ? '99+' : items.length}</span> : null}
      </button>
      {open ? (
        <div className="tb-pop needs-pop" role="menu" aria-label="Needs you">
          <div className="tbp-head">
            Needs you <span className="tbp-count">{items.length}</span>
          </div>
          {shown.length ? shown.map((it) => row(it)) : <div className="tbp-empty">Nothing needs you right now.</div>}
          {items.length > shown.length ? (
            <button className="tbp-handled" onClick={() => (setOpen(false), setAll(true))}>
              Show all ({items.length})
            </button>
          ) : null}
          {handled.length ? (
            <button className="tbp-handled" onClick={() => setShowHandled((v) => !v)} aria-expanded={showHandled}>
              Handled ({handled.length})
            </button>
          ) : null}
          {showHandled ? handled.slice(0, 12).map((it) => row(it, it.mark)) : null}
        </div>
      ) : null}
      {all ? (
        <Modal title={<>Needs you <span className="tbp-count">{items.length}</span></>} onClose={() => setAll(false)}>
          <div className="needs-all" role="menu" aria-label="Everything that needs you">
            {items.length ? items.map((it) => row(it)) : <div className="tbp-empty">Nothing needs you right now.</div>}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

/** Whose workspace this is (ownerName in data/config.json, else "You"), with the workspace's own menu. */
export function UserMenu() {
  const health = useApp((s) => s.health);
  const ws = useApp((s) => s.ws);
  const setModal = useApp((s) => s.setModal);
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const name = health?.owner || 'You';
  const pending = (ws?.memoryProposals ?? []).filter((m) => m.status === 'proposed' || m.status === 'stale').length;
  return (
    <div className="tb-menu" ref={ref}>
      <button className="tb-user" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="Memory review, settings and export">
        <span className="tb-avatar" aria-hidden>
          {name.slice(0, 1).toUpperCase()}
        </span>
        <span className="tb-who">
          <b>{name}</b>
          <span>
            Personal workspace <ChevronDown size={11} aria-hidden />
          </span>
        </span>
        {pending ? <span className="tb-badge">{pending}</span> : null}
      </button>
      {open ? (
        <div className="tb-pop user-pop" role="menu" aria-label="Workspace">
          <button role="menuitem" onClick={() => (setOpen(false), setModal({ kind: 'memory' }))}>
            <BrainCircuit size={14} /> Memory review{pending ? <span className="tbp-count">{pending}</span> : null}
          </button>
          <button role="menuitem" onClick={() => (setOpen(false), shellNavigator()?.openSettings())}>
            <Settings2 size={14} /> Settings
          </button>
          <button role="menuitem" onClick={() => (setOpen(false), window.open(api.exportUrl(), '_blank'))}>
            <Download size={14} /> Export the workspace
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Standalone releases and older share packets have different update instructions. */
export function UpdateNotice() {
  const { data: status } = useUpdateStatus();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  if (!status?.available) return null;
  const label = `Version ${status.latest} is available`;
  return (
    <div className="tb-menu" ref={ref}>
      <button className={status.release ? 'btn sm tb-release-action' : 'sw-icon-btn ide-top-icon tb-update'} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={label} aria-label={label}>
        <Download size={16} />{status.release ? <span>{label}</span> : null}
      </button>
      {open ? (
        <div className="tb-pop" role="dialog" aria-label="Update available">
          {status.release ? <ReleaseOffer status={status} /> : <>
          <p>
            <b>Version {status.latest} is available</b> (this is {status.current}).
          </p>
          {status.notes ? <p className="faint">{status.notes}</p> : null}
          <p>To update, close the Lattice Aspect window, then double-click <b>Update Lattice Aspect.cmd</b> in its folder. Your data is kept.</p>
          </>}
        </div>
      ) : null}
    </div>
  );
}
