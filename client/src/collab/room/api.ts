import { request } from '../../api';
import { collabChange as change } from '../api';
import type {
  EntityRef, Mentions, RoomConversationView, RoomDecisionView, RoomMessageView, RoomPresenceView, RoomSettings, RoomTaskView, TaskOwner, TaskPriority,
  TaskReview, TaskStatus,
} from '@shared/collab/room';
import type { AgentRef } from '@shared/collab/ids';
import type { CollabDurabilityState } from '@shared/collab/api';

/**
 * The shared room's client (package 3E) over 3B's routes under /api/collab/projects/:id/room (docs/collab/progress/3B.md,
 * "Routes"). Reads are the app's ordinary GETs; every change carries this start's approval token through 3A's `change`,
 * and a change that makes or moves something carries a request key, so sending it again after a lost answer makes nothing
 * twice. Nothing here keeps what it sends or gets back.
 */

const e = encodeURIComponent;
const room = (projectId: string) => `/api/collab/projects/${e(projectId)}/room`;
const qs = (q: Record<string, string | number | undefined>) => {
  const parts = Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${e(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
};

/** What every change answers: the command's key and where it stands now. */
export interface Written { commandKey: string; durability: CollabDurabilityState; code: string | null }
export interface TaskWritten extends Written { current: RoomTaskView | null }
export interface DecisionWritten extends Written { current: RoomDecisionView | null }

export interface RoomConversationsAnswer { conversations: RoomConversationView[]; history: 'complete' | 'partial'; settings: RoomSettings }
export interface MessagesPage { messages: RoomMessageView[]; next: string | null }
export interface ThreadPage { root: RoomMessageView; replies: RoomMessageView[]; next: string | null }
export interface TasksPage { tasks: RoomTaskView[]; next: string | null }
export interface DecisionsPage { decisions: RoomDecisionView[]; next: string | null }

export interface NewTask { scopeId: string; title: string; body: string; status: TaskStatus; priority: TaskPriority; owner: TaskOwner | null; dependsOn: string[]; criteria: string[]; links: EntityRef[] }
export type TaskFields = Partial<Pick<NewTask, 'title' | 'body' | 'status' | 'priority' | 'dependsOn' | 'criteria' | 'links'>>;

export const roomApi = {
  // ---------------------------------------------------------------- reads
  conversations: (projectId: string) => request<RoomConversationsAnswer>('GET', room(projectId)),
  messages: (projectId: string, conversationId: string, before?: string) => request<MessagesPage>('GET', `${room(projectId)}/conversations/${e(conversationId)}/messages${qs({ before, limit: 50 })}`),
  thread: (projectId: string, messageId: string, after?: string) => request<ThreadPage>('GET', `${room(projectId)}/messages/${e(messageId)}/thread${qs({ after, limit: 100 })}`),
  presence: (projectId: string) => request<RoomPresenceView>('GET', `${room(projectId)}/presence`),
  tasks: (projectId: string, after?: string) => request<TasksPage>('GET', `${room(projectId)}/tasks${qs({ after, limit: 100 })}`),
  decisions: (projectId: string, after?: string) => request<DecisionsPage>('GET', `${room(projectId)}/decisions${qs({ after, limit: 100 })}`),

  // ---------------------------------------------------------------- conversation
  createConversation: (projectId: string, input: { scopeId: string; title: string; requestKey: string }) => change<Written & { conversationId: string }>('POST', `${room(projectId)}/conversations`, input),
  post: (projectId: string, conversationId: string, input: { parentId: string | null; body: string; mentions: Mentions; refs: EntityRef[]; requestKey: string }) =>
    change<Written & { messageId: string }>('POST', `${room(projectId)}/conversations/${e(conversationId)}/messages`, input),
  read: (projectId: string, conversationId: string, messageId: string) => change<{ shared: boolean; unread: number }>('POST', `${room(projectId)}/conversations/${e(conversationId)}/read`, { messageId }),
  edit: (projectId: string, messageId: string, input: { body: string; people: string[]; refs: EntityRef[]; requestKey: string }) => change<Written>('POST', `${room(projectId)}/messages/${e(messageId)}/edit`, input),
  remove: (projectId: string, messageId: string, requestKey: string) => change<Written>('POST', `${room(projectId)}/messages/${e(messageId)}/delete`, { requestKey }),
  react: (projectId: string, messageId: string, emoji: string, on: boolean, requestKey: string) => change<Written>('POST', `${room(projectId)}/messages/${e(messageId)}/reactions`, { emoji, on, requestKey }),
  presenceSet: (projectId: string, state: 'active' | 'away') => change<{ sent: boolean; focusSent: boolean; note: string | null }>('POST', `${room(projectId)}/presence`, { state, focus: null }),
  settings: (projectId: string, input: Partial<RoomSettings> & { requestKey: string }) => change<Written>('POST', `${room(projectId)}/settings`, input),

  // ---------------------------------------------------------------- tasks
  createTask: (projectId: string, input: NewTask & { requestKey: string }) => change<Written & { taskId: string }>('POST', `${room(projectId)}/tasks`, input),
  updateTask: (projectId: string, taskId: string, expectedRevision: number, set: TaskFields, requestKey: string) => change<TaskWritten>('POST', `${room(projectId)}/tasks/${e(taskId)}/update`, { expectedRevision, set, requestKey }),
  reviewTask: (projectId: string, taskId: string, expectedRevision: number, review: TaskReview, requestKey: string) => change<TaskWritten>('POST', `${room(projectId)}/tasks/${e(taskId)}/review`, { expectedRevision, review, requestKey }),
  assignTask: (projectId: string, taskId: string, expectedRevision: number, owner: TaskOwner | null, requestKey: string) => change<TaskWritten>('POST', `${room(projectId)}/tasks/${e(taskId)}/assign`, { expectedRevision, owner, requestKey }),
  claimTask: (projectId: string, taskId: string, expectedRevision: number, agent: AgentRef | null, requestKey: string) => change<TaskWritten>('POST', `${room(projectId)}/tasks/${e(taskId)}/claim`, { expectedRevision, agent, requestKey }),
  releaseTask: (projectId: string, taskId: string, expectedRevision: number, requestKey: string) => change<TaskWritten>('POST', `${room(projectId)}/tasks/${e(taskId)}/release`, { expectedRevision, requestKey }),

  // ---------------------------------------------------------------- decisions
  propose: (projectId: string, input: { scopeId: string; statement: string; links: EntityRef[]; requestKey: string }) => change<Written & { decisionId: string }>('POST', `${room(projectId)}/decisions`, input),
  accept: (projectId: string, decisionId: string, requestKey: string) => change<DecisionWritten>('POST', `${room(projectId)}/decisions/${e(decisionId)}/accept`, { requestKey }),
  supersede: (projectId: string, decisionId: string, by: string, requestKey: string) => change<DecisionWritten>('POST', `${room(projectId)}/decisions/${e(decisionId)}/supersede`, { by, requestKey }),
};

export type RoomApi = typeof roomApi;
