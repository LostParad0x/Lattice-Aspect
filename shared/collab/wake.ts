import { z } from 'zod/v3';
import { localAgentIdSchema } from './ids.js';
import { WAKE_REASONS, type WakeReason } from './agents.js';
import { SHARE_FOLDER } from '../local-media-share.js';

/**
 * Room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md). The owner, 2026-11-23. And on safety: "the shared part will never just be anyone can join your project it will always
 * have to be an invited user platform.. The invited users only act within that shared platform not your local one. It will
 * be up to the user on how much they share".
 *
 * So a message in a shared project's room wakes the agents it names, each on the PC where it lives, as a discussion run of
 * that project (server/collab/agents/wake.ts asks the host for it; the core makes the message's author its requester, so
 * their access, the agent owner's grant and the terms decide it at every gate a request of theirs passes). On the agent's
 * own PC its owner decides what may wake it (server/collab/wake/service.ts): his own messages do; another member's only for
 * the agents he chose, kept inside the project's folder, and only while that member holds his grant to run it; a Creative
 * Studio result posted here only for the agents he chose for that; nothing while he has paused wake-ups; and never more
 * than the caps below. Nothing is kept running in between: each wake-up is one run that ends.
 *
 * This file holds what the service and the page both read: the limits, the reasons in words, the settings and the record's
 * shapes, the route bodies, and how a Creative Studio result's message is recognised. It imports no Node module.
 */

export const WAKE_LIMITS = {
  /** Wake-ups that start a run, per shared project on this PC, in any hour. */
  perProjectPerHour: 20,
  /** Of those, the most one person's messages may start in any hour. */
  perSenderPerHour: 6,
  /** Lines this PC posts in a project's room about wake-ups it refused or capped, in any hour; past it they are kept here only. */
  noticesPerProjectPerHour: 6,
  /** One line per sender, agent and reason in this time; repeats are kept here only. */
  noticeRepeatMs: 10 * 60_000,
  /** A message that reaches this PC longer than this after it was written (history read after a join) wakes nobody. */
  staleMs: 60 * 60_000,
  /** A wake-up's turns, never more than the agent's owner allows a run. */
  turns: 3,
  /** Decisions this PC keeps, newest last. */
  recordKept: 500,
  /** Agents per project a Creative Studio result may wake. */
  studioAgents: 8,
  /** What the page shows of the record. */
  recordShown: 50,
} as const;

/** What happened to one (message, agent): a run started, folded into one already waiting or running, refused, or over a cap. */
export const WAKE_OUTCOMES = ['started', 'coalesced', 'refused', 'capped'] as const;
export type WakeOutcome = (typeof WAKE_OUTCOMES)[number];
export const WAKE_OUTCOME_LABEL: Record<WakeOutcome, string> = { started: 'Woke it', coalesced: 'Already awake', refused: 'Not woken', capped: 'Over the limit' };
export const WAKE_REASON_LABEL: Record<WakeReason, string> = { mention: 'named in the message', 'studio-result': 'a Creative Studio result' };

/**
 * Why a wake-up did not start, in the words the room line and the page use (the subject is the agent's name). The host's
 * own words follow for `no-grant`, `limit` and `host-refused`, and which permission reaches further for `wider-access`.
 */
export const WAKE_WHY: Record<string, string> = {
  paused: 'wake-ups are paused in this project on its owner\'s PC.',
  'members-off': 'messages from other members do not wake it in this project; its owner chooses that in Wake-ups.',
  'studio-off': 'its owner has not chosen it to be woken by Creative Studio results in this project.',
  'wider-access': 'a member\'s message wakes only an agent kept inside this project\'s folder (Project Restricted, network off, nothing of its owner\'s beyond the folder), and this one reaches further.',
  'agent-author': 'a message an agent wrote wakes no agent.',
  'agent-unavailable': 'it is not on its owner\'s PC any more, so nothing was started.',
  'no-terms': 'its owner has not said what it may do in this project.',
  'agent-paused': 'its owner has paused it in this project.',
  'not-for-discussion': 'its owner did not offer it for discussion here, and a wake-up is a discussion.',
  'not-for-this-part': 'its owner did not offer it for this part of the project.',
  'no-grant': 'waking another person\'s agent needs that person\'s grant to run it.',
  limit: 'the project is running as many agent tasks as it may; mention it again when one finishes.',
  'host-refused': 'the project\'s host did not accept the run.',
  'project-cap': `agents in this project were woken ${WAKE_LIMITS.perProjectPerHour} times in the last hour on its owner's PC, the most it allows; mention it again later.`,
  'sender-cap': `messages from this person woke agents ${WAKE_LIMITS.perSenderPerHour} times in the last hour here, the most one person's may; mention it again later.`,
  engine: 'the Shared projects engine on its owner\'s PC could not do it just now.',
};
/** Kept in the record but never said in the room: an agent's own message (a line would invite a loop). */
export const WAKE_NOT_SAID: ReadonlySet<string> = new Set(['agent-author']);
/** Neither said nor kept: not a wake-up at all (history read late, a message that is gone, names nobody here, or is not the kind). */
export const WAKE_NOT_KEPT: ReadonlySet<string> = new Set(['stale', 'deleted', 'unknown-message', 'not-mentioned', 'not-studio', 'not-here']);

/** The line this PC posts in the room, as a reply in the message's thread: the agent's name and why, nothing of this PC. */
export function wakeLine(label: string, outcome: 'refused' | 'capped', why: string, hostWords?: string | null): string {
  const reason = WAKE_WHY[why] ?? WAKE_WHY['host-refused']!;
  const extra = hostWords && (why === 'no-grant' || why === 'limit' || why === 'host-refused' || why === 'wider-access') ? ` (${hostWords.replace(/\s+/g, ' ').trim().slice(0, 200)})` : '';
  return `${outcome === 'capped' ? 'Not woken this time' : 'Not woken'}: ${label.replace(/\s+/g, ' ').trim().slice(0, 80) || 'an agent'}, because ${reason}${extra}`.slice(0, 600);
}

// ---------------------------------------------------------------- Creative Studio results

/**
 * The one message a Creative Studio share posts (server/local-media/share.ts `message()`): "New picture ready: “…” (model).
 * It is in this project's artifacts as Creative Studio/<file>." It is recognised by its sentence alone, so a person who types
 * the same sentence is treated the same way; that wakes nothing their own message could not (their access still decides).
 */
const STUDIO_MESSAGE_RE = new RegExp(`^New (?:picture|video) ready(?:: “[^\\n]{0,200}”)? \\([^\\n]{1,300}\\)\\. It is in this project's artifacts as ${SHARE_FOLDER}/[^\\n]{1,300}\\.$`);
export const isStudioResultMessage = (body: string): boolean => body.length <= 1200 && STUDIO_MESSAGE_RE.test(body);

// ---------------------------------------------------------------- settings and the record (data/collab/service/wake.json)

const time = z.number().int().nonnegative().safe();
export const wakeProjectSettingsSchema = z.object({
  /** This PC's agents a member's message may wake (each also needs to be kept inside the folder, and the member a grant). */
  members: z.array(localAgentIdSchema).max(64),
  /** This PC's agents a Creative Studio result posted in the room wakes. */
  studio: z.array(localAgentIdSchema).max(WAKE_LIMITS.studioAgents),
  paused: z.boolean(),
  /** The grant each members switch gave (agent → grant id), taken back when that switch goes off; none given elsewhere is touched. */
  grants: z.record(z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/), z.string().max(160)),
  updatedAt: time,
}).strict();
export type WakeProjectSettings = z.infer<typeof wakeProjectSettingsSchema>;
export const DEFAULT_WAKE_SETTINGS: Omit<WakeProjectSettings, 'updatedAt'> = { members: [], studio: [], paused: false, grants: {} };

export const wakeEntrySchema = z.object({
  at: time,
  projectId: z.string().max(40),
  messageId: z.string().max(200),
  conversationId: z.string().max(160),
  from: z.object({ personId: z.string().max(80), deviceId: z.string().max(80), owner: z.boolean() }).strict(),
  agent: localAgentIdSchema,
  agentLabel: z.string().max(120),
  reason: z.enum(WAKE_REASONS),
  outcome: z.enum(WAKE_OUTCOMES),
  why: z.string().max(48).nullable(),
  words: z.string().max(600),
  runId: z.string().max(80).nullable(),
  /** Whether a line was posted in the room about it. */
  said: z.boolean(),
}).strict();
export type WakeEntry = z.infer<typeof wakeEntrySchema>;

export const WAKE_FILE_VERSION = 1;
export const wakeFileSchema = z.object({
  version: z.literal(WAKE_FILE_VERSION),
  projects: z.record(z.string().regex(/^sp_[0-9a-f]{32}$/), wakeProjectSettingsSchema),
  record: z.array(wakeEntrySchema).max(WAKE_LIMITS.recordKept),
}).strict();
export type WakeFile = z.infer<typeof wakeFileSchema>;

// ---------------------------------------------------------------- what the page reads (GET /api/collab/projects/:id/wake)

export interface WakeAgentView {
  localAgentId: string;
  label: string;
  runtime: string;
  termsSet: boolean;
  paused: boolean;
  discussion: boolean;
  /** Its own permissions keep it inside the project's folder, so a member's message may wake it; or why not. */
  confined: boolean;
  confinedWhy: string | null;
  /** Its managed conversation is on this PC (not archived). */
  present: boolean;
  /** Members hold this person's grant to run it (every member), or how many single members do. */
  membersGrant: boolean;
  personGrants: number;
  members: boolean;
  studio: boolean;
  /** Who can wake it now, in one sentence. */
  wakers: string;
}
export interface WakeView {
  projectId: string;
  settings: Omit<WakeProjectSettings, 'updatedAt'>;
  limits: { perProjectPerHour: number; perSenderPerHour: number; noticesPerProjectPerHour: number; turns: number; staleMinutes: number };
  lastHour: { started: number; senders: Array<{ personId: string; started: number }> };
  agents: WakeAgentView[];
  record: WakeEntry[];
  problems?: string[];
}

export const WAKE_BODY_MAX = 4 * 1024;
export const wakeRouteBodies = {
  /**
   * One of this PC's offered agents: whether members' messages wake it (on also gives every member this person's grant to
   * run it in the scopes it is offered for; off takes that grant back), and whether Creative Studio results posted here do.
   */
  agent: z.object({ localAgentId: localAgentIdSchema, members: z.boolean().optional(), studio: z.boolean().optional() }).strict().refine((b) => b.members !== undefined || b.studio !== undefined, 'name members or studio'),
  pause: z.object({ paused: z.boolean() }).strict(),
};
/** What turning members on for an agent also does, said beside the switch before it is pressed. */
export const MEMBERS_SWITCH_WORDS = 'Turning this on also gives every member your grant to run it in this project, within what you offered it for (they can then ask it for work in Agents too). Turning it off takes that grant back.';

/** The app's history (store.appendEvent): one event per wake-up started, and per refusal or cap as often as its line is said. */
export const WAKE_EVENTS = { started: 'shared.wake.started', refused: 'shared.wake.refused', capped: 'shared.wake.capped' } as const;
