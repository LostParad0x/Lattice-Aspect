import { useCallback, useEffect, useState } from 'react';
import type { WritebackMode, WritebackStatus } from '@shared/types';
import { useApp } from '../store';
import { fmtDate } from '../components/ui';
import { trustApi } from './api';
import { SetGroup, SetLabel, SetNote, SetRow } from '../workspaces/settings/rows';

/**
 * Settings, "Changes to your notes" (owner, 2026-11-10): how the changes his agents propose reach his notes. "Wait for my
 * approval" (each waits in Memory > Review, as before; a new installation starts here) or "Apply at once" (the app applies
 * an allowed proposal straight away, keeping the version it replaced, with an undo in Memory > Review). Choosing "Apply at
 * once" first says what it means. The choice is the owner's own (server/trust/writeback.ts): it carries this start's
 * approval token, like giving a grant. Nothing here starts, sends or changes an agent. A Trusted agent he lets change his
 * notes changes them directly whatever this says (the owner, 2026-11-10); those changes are listed in Memory > Review too.
 */
export const WRITEBACK_CONFIRM = 'Every agent that can suggest changes (the ones you allowed in “Your agents”) then changes your notes without asking. A change can go to any note in your notes folder: the folders ticked in Note editing don’t limit it, and neither does what you apply by hand while this is on. Each change keeps the version it replaced and can be undone from Memory > Review as long as the note hasn’t changed since. The app’s own tools never let an agent write a file directly: the app makes each change, only to notes, and a change that would overwrite something edited since it was read waits for you. An agent set to Trusted (in Standard Local in any role, because Trusted gives every tool there, or in Project Restricted in a role that edits) changes notes directly anyway, whatever this is set to. Each change made during its reply is listed in Memory > Review with an Undo.';

/** What the choice is for, and what it does not cover (the paragraph that was under the section's title until 2026-11-12). */
export const WRITEBACK_ABOUT = 'An agent you set to Trusted, and let change your notes, changes them directly with its own tools. Each of those changes is listed in Memory > Review with an Undo. Every other agent suggests a change and the app makes it. Choose whether each suggested change waits for you or is made straight away.';

/** The one line under the switch: what is in force now. */
export function writebackLine(status: WritebackStatus | undefined): string {
  if (!status) return 'Checking…';
  const since = status.setAt ? ` since ${fmtDate(status.setAt)}` : '';
  return status.mode === 'apply'
    ? `Active${since}: your agents’ changes go straight into any note in your notes folder, each keeping the version it replaced. The folders ticked in Note editing don’t limit them, and neither does what you apply by hand. Undo one in Memory > Review as long as its note hasn’t changed since.`
    : `Active${since}: each change your agents suggest waits for your approval in Memory > Review.`;
}

/** Whether choosing `mode` asks the service: a different choice, or the one in force again after it could not be saved. */
export const mayChoose = (status: WritebackStatus | undefined, mode: WritebackMode): boolean => !!status && (status.mode !== mode || !!status.unsaved);

export function WritebackSetting() {
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const [status, setStatus] = useState<WritebackStatus>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setStatus(await trustApi.writeback()); setError(''); }
    catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const choose = async (mode: WritebackMode) => {
    // "Choose it again" after a turn-off that could not be saved asks the service to save it again
    if (!mayChoose(status, mode)) return;
    if (mode === 'apply' && !(await ask({ title: 'Make your agents’ changes straight away?', confirmLabel: 'Apply at once', message: WRITEBACK_CONFIRM })).ok) return;
    setBusy(true);
    try {
      setStatus(await trustApi.setWriteback(mode));
      toast(mode === 'apply' ? 'Your agents’ changes are made straight away.' : 'Your agents’ changes wait for your approval.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
      await load();
    }
  };

  return <WritebackView status={status} error={error} busy={busy} onChoose={(mode) => void choose(mode)} />;
}

/** The section as drawn, from what is in force. It holds no state and calls nothing by itself. */
export function WritebackView({ status, error, busy, onChoose }: { status?: WritebackStatus; error?: string; busy?: boolean; onChoose: (mode: WritebackMode) => void }) {
  const locked = !!busy || !status || !!status.unavailable;
  // Settings › Notes and memory (2026-11-12): one row, its line saying what is in force; what a Trusted agent does
  // anyway, and the line in force in full, are its detail
  return (
    <>
      <SetLabel>Your agents’ changes</SetLabel>
      {error ? <SetNote tone="err">{error}</SetNote> : null}
      {status?.unavailable ? <div className="sw-banner warn">{status.unavailable}</div> : null}
      {status?.unsaved ? <div className="sw-banner warn">{status.unsaved}</div> : null}
      {status?.recovery ? <div className="sw-banner warn">{status.recovery}</div> : null}
      <SetGroup>
        <SetRow
          id="writeback"
          name="Changes to your notes"
          hint={!status ? writebackLine(status) : status.mode === 'apply' ? 'Active: made straight away, each with an Undo in Memory > Review.' : writebackLine(status)}
          detail={
            <>
              <p>{WRITEBACK_ABOUT}</p>
              {status?.mode === 'apply' ? <p>{writebackLine(status)}</p> : null}
            </>
          }
        >
          <div className="seg" role="group" aria-label="Changes your agents propose to your notes">
            <button aria-pressed={status?.mode !== 'apply'} disabled={locked} onClick={() => onChoose('ask')} title="Each change waits in Memory > Review until you approve and apply it.">
              Wait for my approval
            </button>
            <button aria-pressed={status?.mode === 'apply'} disabled={locked} onClick={() => onChoose('apply')} title="Each change is made straight away and keeps the version it replaced. You can undo it in Memory > Review.">
              Apply at once
            </button>
          </div>
        </SetRow>
      </SetGroup>
    </>
  );
}
