/**
 * Windows notifications and task reminders (2026-10-27, gap 5 of the daily-driver plan; docs/NOTIFICATIONS.md). The
 * service decides what deserves a notification and keeps it until the desktop app collects it and shows it as a Windows
 * toast; a click brings the window forward and opens what it is about. A notification never answers, approves, sends
 * or starts anything.
 */

/** health (upgrade plan 1.7, 2026-11-10): something Agentic OS depends on is about to stop working or has (a gateway key's expiry). */
export type NoticeKind = 'needs' | 'reply' | 'run' | 'reminder' | 'health' | 'test';
export const NOTICE_KINDS: readonly NoticeKind[] = ['needs', 'reply', 'run', 'reminder', 'health', 'test'];

/** What a click opens: each is something the page already opens from Needs you, a team, Tasks or the status bar. */
export type NoticeTarget =
  | { kind: 'agent'; key?: string; projectId?: string }
  | { kind: 'conversation'; key: string }
  | { kind: 'room'; roomId: string }
  | { kind: 'agent-context'; sessionId: string }
  | { kind: 'team'; teamId: string }
  | { kind: 'remote' }
  | { kind: 'tasks'; listId: string }
  | { kind: 'needs' }
  /** The Health list at the top of the System panel. */
  | { kind: 'health' }
  /**
   * The window comes forward; with `open` (G1, 2026-11-20) a page that knows it also opens that issue or build. Carried on
   * 'app' rather than as a kind of its own so an installed desktop app from before still shows the notification: its
   * parseTarget keeps { kind: 'app' } and drops what it does not know, where an unknown kind would drop the notification.
   */
  | { kind: 'app'; open?: NoticeRecord };

/**
 * A record a notification opens (Issues and Releases): a layout action that opens or focuses a panel and changes nothing.
 * `issues` (2026-11-20, the issues drop folder): the Issues panel for one project. A desktop app from before it drops the
 * record it does not know and still shows the notification (parseRecord below, compiled into the shell).
 */
export type NoticeRecord =
  | { kind: 'issue'; projectId: string; issueId: string }
  | { kind: 'build'; projectId: string; buildRef: string }
  | { kind: 'releases'; projectId: string }
  | { kind: 'issues'; projectId: string }
  /**
   * Shared projects (2026-11-22, package 3A): the shared project the notice is about (`sp_` and 32 hex), in its panel. The
   * integration pass adds what in it the notice is about, where there is one: an invitation (its id) or a member (a person
   * id). A record with either that does not read as one is dropped whole, like any other unreadable record.
   */
  | { kind: 'shared-project'; projectId: string; invitationId?: string; personId?: string };

export interface Notice {
  id: string;
  kind: NoticeKind;
  title: string;
  body: string;
  target: NoticeTarget;
  at: string;
}

export interface NotificationSettings {
  /** What waits on the owner: approvals, questions, replies to handoffs, failures, network and Orchestrator requests, pairing. */
  needs: boolean;
  /** A reply to a message he sent, and a Team Run or orchestration that finished, paused or reached a limit by itself. */
  replies: boolean;
  /** The reminders he set on checklist items. */
  reminders: boolean;
  /** Health warnings: a gateway key a week and a day before it lapses, and once it has. */
  health: boolean;
  /** Also while an Agentic OS window is in front. Reminders, health warnings and test notifications always show. */
  whenFocused: boolean;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = { needs: true, replies: true, reminders: true, health: true, whenFocused: false };

export interface NotificationStatus {
  settings: NotificationSettings;
  /** When the desktop app last collected notifications; absent until one has, since this start of the service. */
  collectedAt?: string;
  /** Notifications waiting for the desktop app. */
  waiting: number;
}

/** What the desktop app collects: the notifications waiting to be shown, and whether to show them while it is in front. */
export interface PendingNotices {
  items: Notice[];
  whenFocused: boolean;
}

export const NOTICE_LIMITS = { title: 120, body: 300 } as const;

/** One line, at most `max` characters, with an ellipsis when cut. */
export function clipLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

const HEX32 = /^[a-f0-9]{32}$/;
const KEY = /^[A-Za-z0-9_.:@-]{1,240}$/;
const ID = /^[A-Za-z0-9_-]{1,160}$/;
/** A shared project's id (shared/collab/ids.ts SHARED_PROJECT_ID_RE, written out so this file, which the shell also builds, keeps no imports). */
const SHARED_PROJECT = /^sp_[0-9a-f]{32}$/;
/** An invitation's id and a person's id (shared/collab/ids.ts TOKEN_RE and PERSON_ID_RE, written out for the same reason). */
const INVITATION = /^[A-Za-z0-9_.:-]{1,160}$/;
const PERSON = /^pid1_[A-Za-z0-9_-]{43}$/;
const str = (v: unknown, re: RegExp): string | undefined => (typeof v === 'string' && re.test(v) ? v : undefined);

/** A target as the service sent it, checked again before the desktop app hands it to the page (and the page acts on it). */
export function parseTarget(v: unknown): NoticeTarget | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  switch (o.kind) {
    case 'agent': {
      const key = o.key === undefined ? undefined : str(o.key, KEY), projectId = o.projectId === undefined ? undefined : str(o.projectId, ID);
      if ((o.key !== undefined && !key) || (o.projectId !== undefined && !projectId)) return undefined;
      return { kind: 'agent', ...(key ? { key } : {}), ...(projectId ? { projectId } : {}) };
    }
    case 'conversation': {
      const key = str(o.key, KEY);
      return key ? { kind: 'conversation', key } : undefined;
    }
    case 'room': {
      const roomId = str(o.roomId, HEX32);
      return roomId ? { kind: 'room', roomId } : undefined;
    }
    case 'agent-context': {
      const sessionId = str(o.sessionId, HEX32);
      return sessionId ? { kind: 'agent-context', sessionId } : undefined;
    }
    case 'team': {
      const teamId = str(o.teamId, HEX32);
      return teamId ? { kind: 'team', teamId } : undefined;
    }
    case 'tasks': {
      const listId = str(o.listId, ID);
      return listId ? { kind: 'tasks', listId } : undefined;
    }
    case 'app': {
      // a record that does not read as one is left out, and the notification still brings the window forward
      const open = parseRecord(o.open);
      return open ? { kind: 'app', open } : { kind: 'app' };
    }
    case 'remote':
    case 'needs':
    case 'health':
      return { kind: o.kind };
    default:
      return undefined;
  }
}

/** A notification's record, checked the same way as the target that carries it. */
function parseRecord(v: unknown): NoticeRecord | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>, projectId = str(o.projectId, ID);
  if (!projectId) return undefined;
  if (o.kind === 'issue') { const issueId = str(o.issueId, ID); return issueId ? { kind: 'issue', projectId, issueId } : undefined; }
  if (o.kind === 'build') { const buildRef = str(o.buildRef, ID); return buildRef ? { kind: 'build', projectId, buildRef } : undefined; }
  if (o.kind === 'releases') return { kind: 'releases', projectId };
  if (o.kind === 'issues') return { kind: 'issues', projectId };
  if (o.kind === 'shared-project') {
    if (!SHARED_PROJECT.test(projectId)) return undefined;
    const invitationId = o.invitationId === undefined ? undefined : str(o.invitationId, INVITATION), personId = o.personId === undefined ? undefined : str(o.personId, PERSON);
    if ((o.invitationId !== undefined && !invitationId) || (o.personId !== undefined && !personId)) return undefined;
    return { kind: 'shared-project', projectId, ...(invitationId ? { invitationId } : {}), ...(personId ? { personId } : {}) };
  }
  return undefined;
}
