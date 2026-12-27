/**
 * Sharing what you make (2026-11-23; docs/LOCAL-MEDIA.md, "Sharing what you make"). The owner's words that day: "A
 * generated image can become a shared asset." "When the generation completes, the result becomes available through the
 * shared project." And: "the shared part will never just be anyone can join your project it will always have to be an
 * invited user platform.. The invited users only act within that shared platform not your local one. It will be up to the
 * user on how much they share".
 *
 * So a Creative Studio picture or video reaches a Shared project only by the owner's own act (Share to a project…, or the
 * per-project choice he turned on, or media_share by an agent of his): it is added as an artifact through the Shared
 * projects code's own artifact path (server/collab/work: the folder boundary, the engine's artifact.create, the host's
 * access check, sync, sizes) with one message in the project's room. A member reaches the artifact and the message, never
 * the owner's Studio, gallery, ComfyUI or files. server/local-media/share.ts does it; this file holds what the page and the
 * service both read: the shapes, the sentences and the event names. It imports nothing.
 */

/** The folder in the shared project's own folder on this PC (and so the artifact's path) a shared result is put in. */
export const SHARE_FOLDER = 'Creative Studio';

/**
 * The events the app's history records (store.appendEvent, read through GET /api/events), as data: the seam a later
 * watcher role, a webhook or an MCP subscription reads. One is recorded now; the other two are named for the slice that
 * shares local models and downloads, and nothing records them yet.
 */
export const SHARE_EVENTS = {
  /** A Creative Studio picture or video was added to a shared project as an artifact, with its one room message. */
  creativeShared: 'shared.creative.added',
  /** A later slice: a local model set up on this PC, shared to a project. Not recorded yet. */
  localModelReady: 'shared.local-model.ready',
  /** A later slice: a download finished on this PC, shared to a project. Not recorded yet. */
  downloadFinished: 'shared.download.finished',
} as const;
export type ShareEventName = (typeof SHARE_EVENTS)[keyof typeof SHARE_EVENTS];
/** What a share event's payload holds: ids and kinds only, never a description, a path on this PC or a file's bytes. */
export interface ShareEventPayload {
  sharedProjectId: string;
  artifactId: string;
  versionId: string;
  messageId: string | null;
  kind: 'image' | 'video';
  runId: string;
  by: 'owner' | 'agent';
  auto: boolean;
}

/** A shared project this PC belongs to, as Share to a project… lists it. */
export interface ShareProjectChoice {
  projectId: string;
  name: string;
  /** Whether a share to it can be tried from this PC now; the host still decides. */
  canShare: boolean;
  /** Why not, in a sentence, when it cannot. */
  why?: string;
}

/** Who made what was shared: the owner in Creative Studio, or an agent of his with media_create. */
export type ShareBy = { kind: 'owner' } | { kind: 'agent'; sessionId: string; name: string };

/** One result shared to one project. */
export interface ShareRecordView {
  runId: string;
  /** Which of the run's files. */
  file: number;
  projectId: string;
  projectName: string;
  artifactId: string;
  versionId: string;
  /** The project-relative path of the artifact. */
  path: string;
  /** The room message, or null when the artifact went in and the message did not (messageProblem says why). */
  messageId: string | null;
  messageProblem?: string;
  by: ShareBy;
  /** Shared by the per-project choice, not by a press. */
  auto: boolean;
  at: string;
  /** Where the artifact's command stood when it was answered (accepted by the host, or queued on this PC for it). */
  durability: string;
}

/** The per-project choice: "While I work in <project>, share what I create to it". */
export interface AutoShareView {
  projectId: string;
  name: string;
  /** When it was turned on: a result asked for before this is never shared by it. */
  since: string;
  /** The last time it could not share, in a sentence. */
  problem?: string;
}

export interface StudioShareReport {
  /** Whether Shared projects run in this service. */
  collab: boolean;
  projects: ShareProjectChoice[];
  /** One sentence when there is no project to choose; no button goes with it. */
  none?: string;
  auto: AutoShareView | null;
  shares: ShareRecordView[];
  /** What a shared result's card says about taking a share back. */
  removal: string;
  /** Its file could not be read or written, in sentences. */
  problems?: string[];
}

export const SHARE_NONE_OFF = 'Shared projects are off on this PC, so there is no project to share to.';
export const SHARE_NONE = 'This PC belongs to no shared project yet, so there is nowhere to share it.';
/**
 * Shared projects' artifacts have no removal (their commands are create, propose, accept, reserve, release and comment:
 * shared/collab/artifacts.ts), so a share is not taken back, and the card says so.
 */
export const SHARE_NO_REMOVAL = 'It stays in the project: Shared projects keep every artifact and its versions, and cannot take one out yet.';
/** Beside Create while the per-project choice is on. */
export const autoShareLine = (name: string): string => `What you make here is shared to ${name} when it finishes.`;
