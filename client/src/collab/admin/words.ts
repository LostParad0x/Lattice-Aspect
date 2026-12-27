import type { RetentionPolicy } from '@shared/collab/lifecycle';
import type { Tone } from '../words';

/**
 * The administration tab's words (package P3, BRIEF 14). The seven lifecycle actions are told apart by what each does to
 * this PC, to the project and to the others, in plain words; each says what it does not do too, above all that copies
 * already on other people's devices are not reached.
 */

export type LifecycleAction = 'leave-session' | 'leave' | 'stop-hosting' | 'transfer' | 'archive' | 'restore' | 'delete' | 'remove-copy';

export const ACTION_WORDS: Record<LifecycleAction, { label: string; about: string; effects: string[]; limits: string[] }> = {
  'leave-session': {
    label: 'Leave the live session',
    about: 'Step away for now: you stay a member and nothing is removed.',
    effects: ['Others see you as away.', 'Your membership, your copy and your access stay as they are.'],
    limits: ['It does not stop hosting, end runs or remove anything.'],
  },
  leave: {
    label: 'Leave the project…',
    about: 'End your membership. Unsent changes can be kept here as drafts first.',
    effects: ['Your membership ends: you stop receiving the project and can no longer change it.', 'This PC stops syncing it.'],
    limits: ['The project goes on for the others.', 'Your copy on this PC stays until you remove it.', 'If this PC hosts the project, it keeps hosting for the others until hosting is stopped.'],
  },
  'stop-hosting': {
    label: 'Stop hosting…',
    about: 'This PC stops serving the project to the others: they are told first.',
    effects: ['Members are told in the project before this PC stops serving it.', 'Until hosting resumes, nobody can sync or make changes.'],
    limits: ['Nothing is deleted: every member keeps their copy.', 'To keep it available while this PC is off, move hosting to another member’s device in the Hosting tab instead.'],
  },
  transfer: {
    label: 'Hand ownership to…',
    about: 'Another member becomes an owner once they accept on their own device.',
    effects: ['They are offered ownership. Nothing changes until they accept.', 'Once they accept, they hold the owner role.'],
    limits: ['Hosting, offered agents and grants do not change with ownership.'],
  },
  archive: {
    label: 'Archive the project…',
    about: 'Keep it as read-only history. An owner can restore it later.',
    effects: ['It becomes read-only for everyone: no new tasks, messages, document changes, grants, runs, terminals or previews.', 'Its history stays, kept by its retention settings.'],
    limits: ['Nothing is deleted. Restore brings it back as it was.'],
  },
  restore: {
    label: 'Restore the project',
    about: 'Bring an archived project back: it takes changes again.',
    effects: ['Members can work in it again.'],
    limits: [],
  },
  delete: {
    label: 'Delete the project…',
    about: 'End the project for everyone. You choose how long the host keeps its history, and can export it first.',
    effects: ['No member can make any change to it again.', 'The host keeps its history for the days you choose, then may remove its copy.'],
    limits: ['Copies already on other members’ devices are not reached: each stays until its person removes it.', 'A file someone exported or backed up earlier is not reached either.'],
  },
  'remove-copy': {
    label: 'Remove this PC’s copy…',
    about: 'Free this PC of the project. It does not delete anything for anyone else.',
    effects: ['This PC’s copy of the project is removed (unsent changes kept as drafts first if you choose).'],
    limits: ['It does not delete the project or touch other members’ copies.', 'Your project folder on this PC is not deleted.'],
  },
};

export const CONNECTION_WORDS: Record<'connected' | 'away' | 'disconnected', { label: string; tone: Tone }> = {
  connected: { label: 'Connected', tone: 'ok' },
  away: { label: 'Away', tone: 'warn' },
  disconnected: { label: 'Not connected', tone: 'idle' },
};

export const LIFECYCLE_WORDS: Record<'active' | 'archived' | 'deleted', { label: string; tone: Tone; about: string }> = {
  active: { label: 'Active', tone: 'ok', about: 'Members can work in it.' },
  archived: { label: 'Archived', tone: 'warn', about: 'Read-only history. An owner can restore it.' },
  deleted: { label: 'Deleted', tone: 'bad', about: 'It takes no changes. Each member’s copy stays until they remove it.' },
};

export const WHY_WORDS: Record<'owner' | 'listed' | 'member', string> = {
  owner: 'an owner',
  listed: 'listed on it by name',
  member: 'every member holds it',
};

export const DURATION_WORDS: Record<'once' | 'session' | 'membership', string> = { once: 'once', session: 'for a session', membership: 'while a member' };

/** Each retention field: what it governs, its unit, and whether this build applies it. */
export const RETENTION_FIELDS: ReadonlyArray<{ key: keyof RetentionPolicy; label: string; unit: string; min: number; max: number; applied: string | null }> = [
  { key: 'artifactHistoryDays', label: 'Earlier versions of artifacts', unit: 'days', min: 0, max: 3650, applied: null },
  { key: 'snapshotsKept', label: 'Earlier document snapshots kept', unit: 'snapshots', min: 1, max: 64, applied: null },
  { key: 'incompleteTransferHours', label: 'Transfers that stopped part way', unit: 'hours', min: 1, max: 720, applied: null },
  { key: 'runOutputDays', label: 'Output of shared runs', unit: 'days', min: 0, max: 3650, applied: 'Recorded. This build removes nothing for it yet.' },
  { key: 'mediaDays', label: 'Media and call transcripts', unit: 'days', min: 0, max: 3650, applied: 'Recorded. This build removes nothing for it yet.' },
  { key: 'tombstoneDays', label: 'Records of deleted messages and documents', unit: 'days', min: 0, max: 3650, applied: 'The history is never rewritten, so these are kept.' },
];

export const BACKUP_ABOUT = 'An encrypted copy of the whole project as this PC hosts it: its history, documents and artifacts. The passphrase is yours: it is not stored or shown again, and without it the backup cannot be opened. It holds no identity keys. Restoring it gives no device access by itself.';
export const EXPORT_ABOUT = 'A readable file of what you may see: members, conversations, messages, tasks, decisions, document text, artifact names and hashes, and the history without its contents. Keys, recovery secrets, scopes you do not hold and artifact contents are left out.';
export const IMPORT_ABOUT = 'An export file is checked (format, version, hashes, paths and who made it) and kept here as a record. Nothing in it is run, and its checks are historical: they say the file is the export it claims to be, not that anything was proved again here.';
