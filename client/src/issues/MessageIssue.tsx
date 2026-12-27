import { useRef } from 'react';
import { Bug } from 'lucide-react';
import { moduleOn } from '../modules';
import { selectionIn } from './drafts';
import { fileFromMessage } from './open';

/**
 * Whether a message can be referenced by an issue (the schema's rule, shared/issues.ts conversationRefSchema): a managed
 * conversation's or a room's message by its 32-hex id and number, or (G1) a message of a session the app only observes by
 * its provider, session id and transcript event.
 */
export function messageReferable(m: { conversationKind: 'managed' | 'room' | 'observed'; conversationId: string; seq: number; provider?: string; event?: string }): boolean {
  if (m.conversationKind === 'observed') return !!m.provider && !!m.event && /^[A-Za-z0-9_-]{8,128}$/.test(m.conversationId) && /^[A-Za-z0-9:._-]{1,80}$/.test(m.event);
  return m.seq > 0 && /^[a-f0-9]{32}$/.test(m.conversationId);
}

/**
 * "File an issue from this message" (2026-11-19, package B1): a small action on a conversation message. What it imports is
 * the words selected inside that message, or the whole message when none are, kept as evidence text with the message's
 * reference; quick capture shows exactly that before anything is filed. Nothing is drawn while the Issues module is off.
 */
export function FileIssueButton({ message }: { message: { conversationKind: 'managed' | 'room' | 'observed'; conversationId: string; seq: number; provider?: 'claude' | 'codex'; event?: string; label: string; who: string; text: string; projectId?: string } }) {
  // the selection as it was when the pointer went down (a click can clear it before onClick runs)
  const picked = useRef<string | undefined>(undefined);
  if (!messageReferable(message) || !moduleOn('issues')) return null;
  const scope = (el: HTMLElement) => el.closest('article, .managed-message, .ag-msg') ?? el.parentElement;
  return (
    <button
      type="button"
      className="is-msg-issue"
      aria-label="File an issue from this message"
      title="File an issue from this message: the selected words, or the whole message, become its evidence"
      onMouseDown={(e) => { picked.current = selectionIn(scope(e.currentTarget)); e.preventDefault(); }}
      onClick={(e) => {
        const selected = picked.current ?? selectionIn(scope(e.currentTarget));
        picked.current = undefined;
        fileFromMessage({ ...message, ...(selected ? { selected } : {}) });
      }}
    >
      <Bug size={11} aria-hidden />
    </button>
  );
}
