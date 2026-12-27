import type { CollabProjectDetail } from '@shared/collab/api';
import { BRIDGE_FILE_LABEL, BRIDGE_PAUSE_LABEL, type BridgeFileState, type BridgePauseReason } from '@shared/collab/bridge';
import type { DocListEntry, DocSyncWord } from '@shared/collab/doc-live';
import type { Tone } from '../words';
import { idSlot, shortId } from '../words';
import type { LiveState } from './live';

/**
 * Every state of shared documents in plain words (package 4E): a document's save state, the live editor's connection,
 * who may do what, why a draft was kept, the folder bridge's state and its files'. A state is always said in words; a dot
 * of colour only repeats it.
 */

/** The engine's save state, with how sure it is (saved here, sent, accepted are different things). */
export const SYNC_WORDS: Record<DocSyncWord, { label: string; tone: Tone; about: string }> = {
  'saved-local': { label: 'Saved on this PC', tone: 'busy', about: 'Kept on this PC. It is sent to the host when it can be.' },
  'pending-sync': { label: 'Sent, waiting for the host', tone: 'busy', about: 'Sent to the host. Not accepted yet.' },
  accepted: { label: 'Accepted by the host', tone: 'ok', about: 'The host has every change made here.' },
  conflict: { label: 'Conflict: needs you', tone: 'warn', about: 'An outside save overlapped other changes. Both are kept below.' },
  draft: { label: 'Has a kept draft', tone: 'warn', about: 'Some of your work did not enter the document. It is kept for you under Drafts.' },
  'versioned-only': { label: 'Shared as versions only', tone: 'idle', about: 'This file is not edited live (binary, too large, or an encoding that does not round-trip).' },
};

/** The editor's own line: what this page has, then what the engine said. */
export function liveWords(s: LiveState): { label: string; tone: Tone; detail: string | null } {
  if (s.status === 'closed') return { label: 'Closed', tone: 'bad', detail: s.message };
  if (s.status === 'reconnecting') return { label: 'Disconnected, reconnecting', tone: 'warn', detail: s.unsent ? 'Your changes stay here and are sent once it is back.' : null };
  if (s.status === 'connecting' || s.status === 'loading') return { label: 'Opening…', tone: 'busy', detail: null };
  if (s.unsent > 0) return { label: 'Not sent yet', tone: 'busy', detail: 'Your typing is on screen. It is being sent.' };
  if (s.sync) { const w = SYNC_WORDS[s.sync]; return { label: w.label, tone: w.tone, detail: null }; }
  return { label: 'Open', tone: 'ok', detail: null };
}

/** What this person may do with a document, in one line. */
export function accessWords(d: Pick<DocListEntry, 'writable' | 'discuss' | 'suggest' | 'scopeId'>): string {
  const can = d.writable ? 'You can edit' : d.suggest ? 'You can comment and suggest' : d.discuss ? 'You can comment' : 'You can read';
  return `${can} · ${scopeWords(d.scopeId)}`;
}

export function scopeWords(scopeId: string): string {
  return scopeId === 'project' ? 'everyone in the project can read it' : `readable by those given “${scopeId}”`;
}

export const DRAFT_REASON_WORDS: Record<string, string> = {
  forbidden: 'You could no longer edit it when this was sent.',
  'stale-epoch': 'The document was reset (someone’s access changed) before this was accepted.',
  deleted: 'The document was deleted before this was accepted.',
  'client-id': 'The host did not take it from this device’s writer.',
  malformed: 'The change could not be read.',
  'versioned-only': 'The document is shared as versions only.',
  conflict: 'Kept when a conflict was resolved as a draft.',
  'unsupported-content': 'It held something a shared text document cannot.',
  evicted: 'It waited too long for earlier changes.',
};
export const draftReason = (r: string): string => DRAFT_REASON_WORDS[r] ?? 'It did not enter the document.';

/** What came back from resolving a draft. */
export function draftResolvedWords(r: { done: boolean; code: string | null }): string {
  if (r.done) return 'Done.';
  if (r.code === 'waiting-for-restore') return 'Restore asked for. The draft goes in once the host has restored the document.';
  if (r.code === 'other-epoch') return 'This draft is from before the document was reset, so it cannot be applied as it was. Its text is shown here to copy what you need.';
  if (r.code === 'not-mine') return 'This draft was made on another device. Apply it there.';
  return `It could not be applied (${r.code ?? 'no reason given'}). The draft is still kept.`;
}

export const BRIDGE_STATUS_WORDS: Record<string, { label: string; tone: Tone }> = {
  idle: { label: 'Starting', tone: 'busy' }, attaching: { label: 'Attaching', tone: 'busy' }, running: { label: 'In step with the folder', tone: 'ok' },
  paused: { label: 'Paused', tone: 'warn' }, stopped: { label: 'Stopped', tone: 'idle' },
};
export const bridgeStatus = (s: string | null) => (s ? BRIDGE_STATUS_WORDS[s] ?? { label: s, tone: 'idle' as Tone } : { label: 'Not bridged', tone: 'idle' as Tone });
export const pauseWords = (r: string | null): string | null => (r ? BRIDGE_PAUSE_LABEL[r as BridgePauseReason] ?? (r === 'engine-restarted' ? 'The Shared projects engine started again. The folder is bridged again once the project is open.' : `Paused (${r}).`) : null);
export const fileStateWords = (s: string): string => BRIDGE_FILE_LABEL[s as BridgeFileState] ?? s;
/** File states the person decides about (their own local changes kept by the bridge). */
export const DECIDE_STATES: ReadonlySet<string> = new Set(['dirty-local', 'missing-baseline', 'baseline-mismatch']);

/** A device's person, by the name they chose beside their short id; a device not listed shows by its short id. */
export interface PersonLabel { name: string; slot: number; you: boolean }
export function deviceLabels(detail: CollabProjectDetail | undefined): Map<string, PersonLabel> {
  const out = new Map<string, PersonLabel>();
  for (const p of detail?.people ?? []) for (const d of p.devices) out.set(d.deviceId, { name: `${p.label ?? 'Someone'} (${shortId(p.personId)})`, slot: idSlot(p.personId), you: p.you });
  for (const d of detail?.devices ?? []) if (!out.has(d.deviceId)) out.set(d.deviceId, { name: d.personId ? `Person ${shortId(d.personId)}` : `Device ${shortId(d.deviceId)}`, slot: idSlot(d.personId ?? d.deviceId), you: d.thisDevice });
  return out;
}
export const personOf = (labels: Map<string, PersonLabel>, deviceId: string): PersonLabel => labels.get(deviceId) ?? { name: `Device ${shortId(deviceId)}`, slot: idSlot(deviceId), you: false };

/** A path's last part, for a list row; the folder beside it. */
export function pathParts(p: string): { name: string; folder: string } {
  const i = p.lastIndexOf('/');
  return i < 0 ? { name: p, folder: '' } : { name: p.slice(i + 1), folder: p.slice(0, i) };
}

/** What a create or rename may name: a path inside the project, forward slashes, no `..`. Null when it is fine. */
export function pathProblem(p: string): string | null {
  const t = p.trim();
  if (!t) return 'Give the document a name, such as notes.md or docs/plan.md.';
  if (t.length > 1024) return 'At most 1,024 characters.';
  if (/\\/.test(t)) return 'Use forward slashes between folders.';
  if (/^[A-Za-z]:/.test(t) || t.startsWith('/')) return 'A path inside the project, not a drive or a full path.';
  if (t.split('/').some((s) => !s || s === '.' || s === '..')) return 'No empty, “.” or “..” parts.';
  // eslint-disable-next-line no-control-regex -- the control characters are what it finds
  if (/[\u0000-\u001f\u007f]/.test(t)) return 'No control characters.';
  return null;
}

/** An engine or route refusal's code, as what the person can do next. */
export function docRefusalWords(code: string | undefined, message: string): string {
  switch (code) {
    case 'ENGINE_NOT_RUNNING': return 'The Shared projects engine is not running. Its status in Connection › Diagnostics says why.';
    case 'NOT_OPEN': return 'This shared project is not open on this PC. Open it from its detail first.';
    case 'IDENTITY_NEEDED': return 'Set up or unlock your identity first (Identity).';
    case 'NOT_ALLOWED': return 'Your role does not allow that here.';
    case 'NO_LOCAL_FOLDER': return 'Attach this shared project to a local project with a folder first (its detail, Local project).';
    case 'BAD_ROOT': return message || 'That folder cannot be bridged.';
    case 'ROOT_TAKEN': return 'That folder, or one inside or around it, is already bridged to a shared project.';
    case 'PENDING': return 'This PC has changes the host has not accepted yet. Try again once they are.';
    case 'NO_WRITER_YET': return 'The host has not let this PC write yet. It is asked again by itself.';
    default: return message || 'That did not work.';
  }
}
