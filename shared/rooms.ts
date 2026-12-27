import type { Backend } from './unified.js';
import type { AttachmentInfo } from './attachments.js';
import type { OutsideWatchMarker } from './watchers.js';

/**
 * Shared conversations (rooms): one transcript where the user addresses any of its participants. Each participant
 * keeps its own managed conversation and native session; the room only prepares and admits ordinary managed sends.
 * Design: docs/SHARED-CONVERSATIONS-PLAN.md (Parley's addressed messages and per-participant context cursors) and
 * docs/TEAM-WORKSPACE.md (schema 2: any number of participants with @handles; a room may belong to a team).
 */
/** Schema 1's fixed slots. A schema 1 room becomes a schema 2 room whose participant ids are these names. */
export type RoomSlot = 'claude' | 'codex';
export const ROOM_SLOTS: RoomSlot[] = ['claude', 'codex'];
/** A participant's @handle: lower case, starts with a letter, at most 24 characters. */
export const HANDLE_RE = /^[a-z][a-z0-9-]{0,23}$/;
/** Leading words that address every active participant. */
export const EVERYONE = ['all', 'both', 'team', 'everyone'];

export interface RoomParticipant {
  /** Stable id: the team participant's id, or a schema 1 slot name ('claude', 'codex'). */
  id: string;
  handle: string;
  provider: Backend;
  sessionId: string;
  /** Every room message up to here was received by this participant, written by it, or pruned. */
  cursor: number;
  /** Received messages above the cursor (a later request can be delivered before an earlier one's reply). */
  seen?: number[];
  /** Its identity slot in a standalone conversation (shared/identity.ts); a team room shows its teammate's slot. */
  color?: number;
  /** Its conversation was replaced (the team moved to another project): its next delivery quotes its own earlier
   * replies too, since the new conversation has not seen them. Cleared once a delivery reaches it. */
  carry?: boolean;
  /** Left the conversation (removed from its team). Its messages keep their attribution. */
  removedAt?: string;
  /** Lean deliveries (2026-11-13): what this participant's conversation was last told of its team's brief and rules, and
   * of the frame, so a later delivery carries only what changed and a short frame. Absent: the next delivery gives all in full. */
  told?: RoomTold;
}

/**
 * What one participant's conversation holds of its team's brief and rules (lean deliveries, 2026-11-13;
 * server/orchestration/lean.ts), and of the frame every room delivery opens with: a shared room's participant holds only
 * the frame. Written when a delivery that carried them reached its runtime, never before.
 */
export interface RoomTold {
  /** The managed conversation, and the native session within it, that was told. Another one has not been. */
  sessionId: string; nativeId?: string;
  /** When the delivery that told it was composed; a compaction or hand-over its runtime reported after this undoes it. */
  at: string;
  /** The team revision it was told at (0 in a shared room). */
  revision: number;
  /** Deliveries that carried only changes (and the short frame) since the brief, the rules and the frame were last given in full. */
  since: number;
  /** The rules it was given (a hash of the protocol's text): a role change, or new rules, gives them in full again. In a
   * shared room, a hash of what its full header says (the room, who it is, who else is there). */
  rules: string;
  /** The open floor's whole block on how to pass was given since the frame last came in full, so a one-line reminder is
   * enough (2026-11-13). Absent: the next open-floor delivery gives it whole. */
  floor?: boolean;
  /** Per part of the brief, the hash of what it was told (objective, folders, the Orchestrator line…). */
  parts: Record<string, string>;
  /** Per list of the brief (tasks, roster, decisions, context, changes): each item's label and hash, by its id. */
  items: Record<string, Record<string, string>>;
}

export interface Room {
  id: string; version: 2; title: string; cwd: string; projectId?: string; teamId?: string;
  participants: RoomParticipant[];
  /** Participant ids an unaddressed message goes to. */
  defaultRecipients: string[];
  /** How replies run (2026-10-10): 'parallel' (default) delivers to each addressed participant independently and at
   * once; 'sequential' runs one reply at a time in message order, so each participant sees the previous answer. */
  ordering?: RoomOrdering;
  /** Open floor (the owner, 2026-11-07): 'open' (the default) delivers
   * every message to every participant and each decides whether to reply; a settled reply goes to the others the same
   * way. 'addressed' is the earlier behaviour: only the user's addressed messages are delivered. */
  floor?: RoomFloor;
  /** Open floor: agent-to-agent turns allowed since the user's (or an assignment's) last message before the floor
   * pauses until the next one. OPEN_FLOOR.defaultTurns when unset. */
  openTurns?: number;
  revision: number; createdAt: string; updatedAt: string; archivedAt?: string;
}

export type RoomOrdering = 'parallel' | 'sequential';
export type RoomFloor = 'open' | 'addressed';
export const OPEN_FLOOR = { defaultTurns: 24, min: 1, max: 200 } as const;
/** What a participant replies, exactly, when an open-floor message needs nothing from it. Nothing is posted. */
export const NO_REPLY = '(no reply)';
export const NO_REPLY_RE = /^\(?\s*no\s+reply\s*\)?\.?$/i;

/** Why Agentic OS sent an assignment: the user's own click, or the Team Run the user started (and what caused it). */
/** 'orchestrator' (2026-10-11): sent by the team's Orchestrator through its tools, or a wake-up to the Orchestrator
 * itself, inside the orchestration run the user started (runId). */
export interface RoomVia { kind: 'user' | 'team-run' | 'orchestrator'; runId?: string; cause?: { participantId: string; seq: number; action: string }; by?: string }

export interface RoomMessage {
  /** App-only provenance, also carried by replies so they remain visible in the room without entering other prompts. */
  outsideWatcher?: OutsideWatchMarker;
  /** author: 'user', 'system' (Agentic OS: assignments and notices) or a participant id. */
  seq: number; roomId: string; author: string; text: string; at: string;
  /** An outside agent's message through the MCP gateway (Aura, Nova; the owner’s rule 2 exception, 2026-10-25). The author stays
   * 'user' so it is delivered like his own; the text keeps a "[Name (Platform), via MCP]" label for the agents. */
  sender?: { id: string; name: string; platform: string };
  /** Explicitly addressed external agents; separate from managed participant delivery IDs. */
  externalMentions?: string[];
  /** User messages and assignments: participant ids it was addressed to, and the idempotency key. */
  recipients?: string[]; key?: string;
  /** Participant replies: the message answered and the delivery that produced it. */
  replyTo?: number; deliveryId?: string; outcome?: 'finished' | 'failed' | 'interrupted' | 'unknown';
  kind?: 'message' | 'assignment' | 'notice';
  taskId?: string; via?: RoomVia;
  /** Files the user attached (2026-11-07, server/attachments): kept in the room's attachments folder; every addressed
   * participant receives the same framed block naming their paths. Never part of the MCP gateway's projections. */
  attachments?: AttachmentInfo[];
}

export type DeliveryWait = 'participant' | 'capacity' | 'conflict' | 'sequence' | 'blocked' | 'paused' | 'refresh' | 'release';
export const DELIVERY_WAIT_LABEL: Record<DeliveryWait, string> = { participant: 'waits for its turn', capacity: 'capacity-queued', conflict: 'file conflict', sequence: 'sequential', blocked: 'blocked', paused: 'paused', refresh: 'updating worktree', release: 'releasing folder' };

export type RoomDeliveryState = 'queued' | 'sending' | 'finished' | 'failed' | 'held' | 'cancelled' | 'unknown';

export interface RoomDelivery {
  outsideWatcher?: OutsideWatchMarker;
  id: string; roomId: string; messageSeq: number; participantId: string; sessionId: string;
  /** Managed idempotency key: a retried or duplicated request never creates a second managed action. */
  key: string;
  state: RoomDeliveryState; actionId?: string;
  /** Frozen context: the exact room messages delivered (quoted or stated as omitted), its span and its hash. */
  contextSeqs?: number[]; contextFrom?: number; contextTo?: number; contextHash?: string; omitted?: number;
  submitted?: boolean; error?: string; replySeq?: number;
  /** Why a queued delivery is not admitted yet (participant paused, folder busy…). Display only. */
  waiting?: string;
  /** What kind of wait: its own participant is busy, a capacity limit, another writer in the same folder, a sequential
   * conversation, a blocked or paused participant, a worktree being brought up to date, or a folder being released. */
  waitKind?: DeliveryWait;
  /** Team deliveries: the task, whether the Team Run sent it, its causal depth, and the team revision it carried. */
  taskId?: string; automated?: boolean; depth?: number; teamRevision?: number;
  /** Open floor (2026-11-07): the participant may answer "(no reply)" (choice); the message is another participant's
   * settled reply, quoted as data, not a request (peer); and it did pass (passed: finished, nothing posted). */
  choice?: boolean; peer?: boolean; passed?: boolean;
  /** Lean deliveries (2026-11-13): whether this team delivery gave the brief and rules in full or only what changed in
   * them ('changes'), and what it will have told once it reaches the runtime (kept only until it settles; a shared room's
   * delivery keeps what it told of the frame). */
  brief?: 'full' | 'changes'; told?: RoomTold;
  /** Shared projects (package 5B): a shared run's turn, whose text the collaboration module composed; sent as it is. */
  shared?: true;
  /** Display only (snapshots): the model, reasoning and policy this turn was sent with, and whether it ran Trusted in
   * Standard Local, with every tool whatever its role (2026-11-12). Never stored. */
  runtime?: { model: string; effort?: string; policy?: 'review' | 'workspace'; allTools?: true };
  createdAt: string; updatedAt: string;
}

export interface RoomParticipantView extends RoomParticipant {
  title: string; model: string; effort?: string; policy?: 'review' | 'workspace'; configVersion?: number;
  nativeId?: string; execution: string; available: boolean; role?: string; paused?: boolean;
  /** Its identity slot (always set in views) and where its conversation works. */
  color: number; cwd?: string;
}

export interface RoomSnapshot {
  room: Room; participants: RoomParticipantView[]; messages: RoomMessage[]; deliveries: RoomDelivery[];
  hasEarlier: boolean; draft: { text: string; version: string; attachments?: AttachmentInfo[] }; team?: { id: string; name: string };
}

export interface RoomSummary { id: string; title: string; cwd: string; teamId?: string; ordering?: RoomOrdering; floor?: RoomFloor; participants: Array<{ id: string; handle: string; provider: Backend; sessionId: string; color?: number }>; updatedAt: string; busy: boolean }

export interface Addressable { id: string; handle: string; removedAt?: string; paused?: boolean }

/**
 * Leading @handle tokens of the user's own message choose recipients; nothing else does. Turns run in mention order
 * (`@codex @claude` asks Codex first); `@all` (or `@both`) adds every active, unpaused participant in roster order.
 * An unknown leading handle is reported, never guessed.
 */
export function parseRecipients(text: string, participants: Addressable[], fallback: string[], externalHandles?: readonly string[]): { recipients: string[]; body: string; addressed: boolean; unknown: string[]; externalRecipients?: string[] } {
  const active = participants.filter(p => !p.removedAt);
  const found: string[] = [], unknown: string[] = [], externalRecipients: string[] = []; let rest = text, addressed = false;
  const add = (id: string) => { if (!found.includes(id)) found.push(id); };
  for (;;) {
    const m = /^\s*@([a-z][a-z0-9-]{0,23})\b[\s,:]*/i.exec(rest);
    if (!m) break;
    addressed = true; rest = rest.slice(m[0].length);
    const name = (m[1] ?? '').toLowerCase();
    const p = active.find(x => x.handle === name);
    if (p) add(p.id);
    else if (EVERYONE.includes(name)) for (const x of active) { if (!x.paused) add(x.id); }
    else if (externalHandles?.includes(name)) { if (!externalRecipients.includes(name)) externalRecipients.push(name); }
    else unknown.push(name);
  }
  const recipients = addressed ? found : fallback.filter(id => active.some(p => p.id === id));
  return { recipients, body: rest.trim(), addressed, unknown, ...(externalHandles ? { externalRecipients } : {}) };
}

export const USER_REQUEST = "The user's request to you now:";
export const ASSIGNMENT_RE = /\nYour assignment now \(([^\n]{1,300})\):\n/g;
/** The server's own closing block of an open-floor delivery whose message is another participant's (2026-11-07). */
export const PEER_REQUEST = 'Open floor (from Lattice Aspect):';
/**
 * The same block, and a delivery's opening words, as they were written until 2026-11-21, when the app was Agentic OS
 * (shared/brand.ts). A conversation keeps every delivery it was sent, so both are read; only the new ones are written.
 */
const FORMER_PEER_REQUEST = 'Open floor (from Agentic OS):';
const DELIVERY_NAMES = '(?:Lattice Aspect|Agentic OS)';
const DELIVERY_START = new RegExp(`^\\[${DELIVERY_NAMES} (?:shared room|team) `);
const DELIVERY_ROOM = new RegExp(`^\\[${DELIVERY_NAMES} shared room ("(?:[^"\\\\\\n]|\\\\.)*")`);
const DELIVERY_TEAM_ROOM = new RegExp(`^\\[${DELIVERY_NAMES} team "(?:[^"\\\\\\n]|\\\\.)*" · conversation ("(?:[^"\\\\\\n]|\\\\.)*")`);
const DELIVERY_TEAM = new RegExp(`^\\[${DELIVERY_NAMES} team ("(?:[^"\\\\\\n]|\\\\.)*")`);

/** Display only: a delivered room message shown in a single conversation as its room and the request it carried.
 * Quoted lines start with "> ", so only the server's own final request line can match. */
export function parseRoomDelivery(text: string): { title?: string; team?: string; request: string; assignment?: string; open?: true } | undefined {
  if (!DELIVERY_START.test(text)) return undefined;
  const marker = `\n${USER_REQUEST}\n`, at = text.lastIndexOf(marker);
  // the open-floor block under either name: the last one in the text is the server's own
  const peerNew = `\n${PEER_REQUEST} `, peerOld = `\n${FORMER_PEER_REQUEST} `;
  const peerMarker = text.lastIndexOf(peerOld) > text.lastIndexOf(peerNew) ? peerOld : peerNew, peerAt = text.lastIndexOf(peerMarker);
  let assigned: { index: number; label: string; length: number } | undefined;
  for (const m of text.matchAll(ASSIGNMENT_RE)) assigned = { index: m.index ?? 0, label: m[1] ?? '', length: m[0].length };
  if (at < 0 && peerAt < 0 && !assigned) return undefined;
  const json = (pattern: RegExp) => { const quoted = pattern.exec(text)?.[1]; try { return quoted ? JSON.parse(quoted) as string : undefined; } catch { return undefined; } };
  const title = json(DELIVERY_ROOM) ?? json(DELIVERY_TEAM_ROOM);
  const team = json(DELIVERY_TEAM);
  if (peerAt > at && peerAt > (assigned?.index ?? -1)) return { title, team, request: text.slice(peerAt + peerMarker.length), open: true };
  if (assigned && assigned.index > at) return { title, team, request: text.slice(assigned.index + assigned.length), assignment: assigned.label };
  return { title, team, request: text.slice(at + marker.length) };
}
