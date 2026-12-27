import type { DocumentId } from './documents.js';

/**
 * Shared projects: the disk bridge (docs/collab/BRIEF.md 7.2, 7.3, 8.3; ARCHITECTURE.md decision 14). The states and
 * shapes the page shows for a local checkout tied to a project's shared documents. The bridge itself runs in the service
 * (server/collab/bridge/); nothing here imports a Node module.
 */

/** Where the bridge as a whole stands. */
export const BRIDGE_STATUSES = ['idle', 'attaching', 'running', 'paused', 'stopped'] as const;
export type BridgeStatus = (typeof BRIDGE_STATUSES)[number];

/** Why the whole bridge is paused. Nothing is written or submitted while it is. */
export const BRIDGE_PAUSE_REASONS = ['root-missing', 'root-changed', 'base-mismatch', 'requested'] as const;
export type BridgePauseReason = (typeof BRIDGE_PAUSE_REASONS)[number];
export const BRIDGE_PAUSE_LABEL: Record<BridgePauseReason, string> = {
  'root-missing': 'The checkout folder is not there any more. Nothing is written until it is back or another folder is chosen.',
  'root-changed': 'The checkout folder was replaced or moved. Nothing is written until you confirm the folder.',
  'base-mismatch': 'This folder is on a different branch or base than the project. Switch it, or use a separate folder.',
  requested: 'Paused. Files are neither written nor read until you resume.',
};
/** What the page can offer while paused. */
export type BridgePauseOption = 'resume' | 'use-separate-folder' | 'choose-folder';

/** Why a project-relative path is refused before any file is touched (BRIEF 8.3: validated at the execution boundary). */
export const PATH_REFUSALS = [
  'empty', 'absolute', 'drive', 'unc-or-device', 'backslash', 'traversal', 'invalid-character', 'reserved-name',
  'trailing-dot-or-space', 'short-name', 'too-long', 'git-internals', 'credentials', 'bridge-data', 'escapes-root', 'not-a-directory',
  'is-a-directory', 'not-a-file', 'case-collision', 'invalid-name',
] as const;
export type PathRefusal = (typeof PATH_REFUSALS)[number];
export const PATH_REFUSAL_LABEL: Record<PathRefusal, string> = {
  empty: 'The path is empty.',
  absolute: 'The path is absolute; only paths inside the project are used.',
  drive: 'The path names a drive; only paths inside the project are used.',
  'unc-or-device': 'The path names a network share or a device.',
  backslash: 'The path uses backslashes; project paths use forward slashes.',
  traversal: 'The path climbs out of the project.',
  'invalid-character': 'The name has a character Windows does not allow.',
  'reserved-name': 'The name is reserved on Windows (such as CON or NUL).',
  'trailing-dot-or-space': 'The name ends in a dot or a space, which Windows drops.',
  'short-name': 'The name is a Windows short name (such as GIT~1), a second name for another file; project paths use full names.',
  'too-long': 'The path is too long.',
  'git-internals': 'Git internals are never shared.',
  'credentials': 'This file looks like it holds credentials and is never shared.',
  'bridge-data': 'This is Lattice Aspect\'s own bridge data.',
  'escapes-root': 'A link or junction in the path leads out of the checkout folder.',
  'not-a-directory': 'A folder in the path is a file on disk.',
  'is-a-directory': 'The path is a folder on disk, not a file.',
  'not-a-file': 'The path is not a regular file on disk.',
  'case-collision': 'Another name differing only in letter case or accents is already there; one would overwrite the other.',
  'invalid-name': 'The name is not allowed.',
};

/** One file's state in the bridge. */
export const BRIDGE_FILE_STATES = [
  'in-sync', 'dirty-local', 'proposal-pending', 'conflict', 'missing-baseline', 'baseline-mismatch', 'undecodable',
  'unstable', 'locked', 'write-failed', 'missing-on-disk', 'deleted-in-project-kept', 'renamed-in-project-kept',
  'rename-target-exists', 'side-store-full', 'refused', 'cycle-guarded', 'versioned-only', 'awaiting-artifact', 'awaiting-project',
  'read-only',
] as const;
export type BridgeFileState = (typeof BRIDGE_FILE_STATES)[number];
export const BRIDGE_FILE_LABEL: Record<BridgeFileState, string> = {
  'in-sync': 'In step with the project',
  'dirty-local': 'Your local changes are kept: choose what to do with them',
  'proposal-pending': 'Your version is proposed to the project; the file is left as you have it',
  conflict: 'An outside save overlapped other changes: both versions are kept in a conflict proposal',
  'missing-baseline': 'The last shared version is not known here: your save is kept here and nothing was sent; choose what to do with it',
  'baseline-mismatch': 'The last shared version on record does not match: your save is kept safely',
  undecodable: 'The saved file is not text the editor can keep exactly: it is kept safely as it is',
  unstable: 'The file kept changing while it was read: it will be read again',
  locked: 'Another program holds the file: it will be tried again',
  'write-failed': 'The file couldn’t be written because the disk is full or permission was refused. The shared document is unchanged',
  'missing-on-disk': 'The file was removed from the folder; the shared document is unchanged',
  'deleted-in-project-kept': 'Deleted in the project, but your local changes are kept in the folder',
  'renamed-in-project-kept': 'Renamed in the project, but your local changes are kept under the old name',
  'rename-target-exists': 'Renamed in the project, but a different file already has the new name: both are kept',
  'side-store-full': 'The space kept for set-aside versions is full: the file is left exactly as it is, and nothing is written over it',
  refused: 'This path cannot be used in this folder',
  'cycle-guarded': 'Two tools kept rewriting each other\'s formatting: stopped after one round',
  'versioned-only': 'Shared as versions, not edited live',
  'awaiting-artifact': 'Waiting for this file\'s version to arrive',
  'awaiting-project': 'Waiting for the project\'s text for this file',
  'read-only': 'This file is read-only on this PC: the project\'s changes are not written until it is writable again',
};

/** The choice offered for local work that differs from the project (BRIEF 3.1: preserve dirty files). */
export const LOCAL_CHOICES = ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'] as const;
export type LocalChoice = (typeof LOCAL_CHOICES)[number];
export const LOCAL_CHOICE_LABEL: Record<LocalChoice, string> = {
  'keep-mine-as-proposal': 'Keep mine and propose it to the project',
  'take-project-keep-side-file': 'Take the project\'s version and keep mine beside it',
  'decide-later': 'Decide later',
};

/** A local version the bridge set aside instead of overwriting or dropping it. */
export interface PreservedVersion {
  /** SHA-256 of the bytes, which are kept in the bridge's side store under this name when `stored`. */
  hash: string;
  size: number;
  /** False for a file too large to copy: it is kept where it is, untouched, and only its hash and size are recorded. */
  stored: boolean;
  at: number;
  why: 'dirty-local' | 'conflict' | 'missing-baseline' | 'baseline-mismatch' | 'undecodable' | 'deleted-in-project' | 'renamed-in-project' | 'replaced';
  /** A side file written into the checkout when the person chose to keep theirs beside the project's. */
  sideFile: string | null;
}

export interface BridgeFileView {
  path: string;
  docId: DocumentId;
  state: BridgeFileState;
  detail: string | null;
  /** The document revision the file on disk corresponds to; null before the first attach. */
  revision: number | null;
  /** SHA-256 of the bytes last projected to disk (or found identical when attaching). */
  diskHash: string | null;
  preserved: PreservedVersion | null;
  choices: LocalChoice[];
  proposalId: string | null;
  refusal: PathRefusal | null;
}

/** A collision found in the mapping or on disk: two names that one case-insensitive folder would hold as one file. */
export interface PathCollision {
  path: string;
  /** The other name: another mapped path, or the name already on disk. */
  with: string;
  onDisk: boolean;
}

/**
 * A preserved version that no record of this folder names: kept from a record written for another folder, from a record
 * that could not be read, or from a crash before it was recorded. Never deleted by the bridge; the person discards it.
 */
export interface UnclaimedVersion {
  hash: string;
  size: number;
  /** The checkout folder it was kept for, when known. */
  root: string | null;
  /** The project path it was kept for, when known. */
  path: string | null;
  at: number | null;
}

/** Something the page should say about the bridge as a whole while it runs. */
export const BRIDGE_NOTICES = ['records-unreadable', 'records-from-another-folder'] as const;
export type BridgeNoticeKind = (typeof BRIDGE_NOTICES)[number];
export const BRIDGE_NOTICE_LABEL: Record<BridgeNoticeKind, string> = {
  'records-unreadable': 'The folder link’s records couldn’t be read. Nothing was changed on disk. Every file is treated as your own until it is attached again.',
  'records-from-another-folder': 'The bridge\'s records were for another folder. They were set aside, nothing was changed on disk, and the versions kept for that folder are listed.',
};
export interface BridgeNotice {
  kind: BridgeNoticeKind;
  detail: string;
  /** The name the unread record was kept under in the bridge's state folder, if it could be copied. */
  setAside: string | null;
}

export interface BridgeSnapshot {
  status: BridgeStatus;
  pause: { reason: BridgePauseReason; detail: string | null; options: BridgePauseOption[] } | null;
  files: BridgeFileView[];
  /** Files in the folder the project does not have: left alone, listed (BRIEF A02). */
  extraLocal: string[];
  extraTruncated: boolean;
  collisions: PathCollision[];
  /** Whether the folder's file system treats names differing only in case as one file. */
  caseInsensitive: boolean;
  /** Optional (third fix pass): preserved versions no record names, kept until the person discards them. */
  unclaimed?: UnclaimedVersion[];
  /** Optional (third fix pass): a notice about the bridge as a whole, such as records that could not be read. */
  notice?: BridgeNotice | null;
}
