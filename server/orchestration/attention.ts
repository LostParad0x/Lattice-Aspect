import type { AgentSummary, AgentTurn } from '../../shared/types.js';
import { activeMark, type AttentionAction, type AttentionItem, type AttentionKind, type AttentionReport, type DispatchRecord } from '../../shared/orchestration.js';
import type { FileFacts } from '../agents/transcripts.js';
import type { AttentionMark } from './store.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import type { PendingRequest, ManagedAction, ManagedSession } from '../../shared/unified.js';
import { limitWords, runtimeName } from '../../shared/limits.js';

/**
 * What needs the owner, derived on request from what is already recorded: the outbox, Agentic OS's own turns, and the end of
 * each recent transcript. Nothing is launched and no model runs. The rules:
 *  - Each item says what happened, why the owner is needed, the evidence (source, time) and whether it was observed in a
 *    provider record or inferred (from wording or quiet time).
 *  - Quiet is not a stall: a running tool call (a build, a test run) gets an hour, a recent compaction more time, and an
 *    idle session never counts as stuck. "Done" in prose is a claim; a reply is offered for review, nothing more.
 *  - Keys are stable across polls and carry the evidence's own identity (an event id, a turn, a dispatch state), so an
 *    acknowledged item does not come back for the same reason and new evidence makes a new item. This follows Orgtree's
 *    attention feed and dismissals keyed "by the raise's own identity, never by timing" (apps/desktop/renderer/src/
 *    attention/feed.ts, attndismiss.ts; see THIRD_PARTY_NOTICES.md).
 *  - Typed provider fields decide limits and sign-in failures; wording is only a fallback. The vocabularies are adapted
 *    from Orgtree's failure classifier (engine/backend/orgtree/failfix.py, failclass.py).
 *  - A source that could not be read is listed, so "nothing is waiting" is never claimed on partial information.
 */

const MIN = 60_000;
/** A working session with no new record for this long is a suspected stall. */
export const QUIET_MS = 10 * MIN;
/** The same, while a tool call is still running (builds and test runs can be quiet for a long time). */
export const QUIET_TOOL_MS = 60 * MIN;
/** Extra quiet allowed right after a compaction. */
export const COMPACTION_GRACE_MS = 15 * MIN;
/** A Codex turn that never recorded an end and has been quiet this long is reported as disconnected, not stalled. */
export const OPEN_TURN_LOST_MS = 20 * MIN;
const RECENT_MS = 24 * 60 * MIN;
const QUESTION_MS = 7 * 24 * 60 * MIN;

/** Claude Code's typed API error codes (its `error` field) and Codex's error codes, by meaning. */
const LIMIT_CODES = new Set(['rate_limit', 'billing_error', '429', '402', 'usagelimitexceeded', 'ratelimitexceeded', 'usage_limit_reached', 'sessionbudgetexceeded']);
const AUTH_CODES = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', '401', '403', 'unauthorized']);
const LIMIT_WORDS = /usage limit|rate.?limit|session limit|weekly limit|hit your (session |usage |weekly )?limit|limit (reached|exceeded)|quota|resets? (at|in) \d|credit balance/i;
const AUTH_WORDS = /authentication[_ ](failed|error)|invalid api key|oauth|please (log|sign) ?in|\/login\b|token (expired|revoked)|not logged in|unauthori[sz]ed/i;

export type ErrorClass = 'limit' | 'auth' | 'other';

/** Typed first: a provider's own code is never overridden by wording. */
export function classifyError(code: string | undefined, text: string | undefined): ErrorClass {
  const c = code?.toLowerCase();
  if (c && LIMIT_CODES.has(c)) return 'limit';
  if (c && AUTH_CODES.has(c)) return 'auth';
  if (c) return 'other';
  if (text && LIMIT_WORDS.test(text)) return 'limit';
  if (text && AUTH_WORDS.test(text)) return 'auth';
  return 'other';
}

/** Whether a reply ends by asking the user something (inferred from wording, so reported as inferred). */
export function asksUser(text: string): boolean {
  const tail = text.trim().split(/\n\s*\n/).pop() ?? '';
  return /\?\s*(\*\*)?\s*$/.test(tail) || /\b(should I|do you want|would you like|shall I|which (one|option) do you|let me know (if|whether|which)|can you confirm|please confirm|waiting for your)\b/i.test(tail);
}

export interface AttentionInput {
  now: number;
  bootId: string;
  agents: AgentSummary[];
  facts: Map<string, FileFacts>;
  /** absent: Claude Code is not on this PC (no alarm for that). */
  claudeLive: { ok: boolean; error?: string; absent?: boolean };
  /** Agentic OS's logged turns, the latest record of each. */
  turns: AgentTurn[];
  /** Turns running now. */
  running: AgentTurn[];
  dispatches: DispatchRecord[];
  marks: Record<string, AttentionMark>;
  managed?: { requests: PendingRequest[]; sessions: ManagedSession[]; actions?: ManagedAction[] };
}

const PRIORITY: Record<AttentionKind, number> = { 'approval-needed': 0, 'auth-failure': 1, 'provider-limit': 2, 'unexpected-stop': 3, 'delivery-unknown': 4, 'review-ready': 5, question: 6, 'suspected-stall': 7, disconnected: 8 };

function ago(now: number, at: string | undefined): string {
  if (!at) return 'at an unknown time';
  const m = Math.max(0, Math.round((now - Date.parse(at)) / MIN));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

function who(a: Pick<AgentSummary, 'provider' | 'title'>): string {
  return `${RUNTIME_NAME[a.provider]} · ${a.title.slice(0, 80)}`;
}

export function deriveAttention(input: AttentionInput): AttentionReport {
  const { now } = input;
  const items: AttentionItem[] = [];
  const unread: string[] = [];
  const iso = new Date(now).toISOString();
  const push = (it: Omit<AttentionItem, 'observedAt' | 'mark'> & { observedAt?: string }) => {
    if (items.some((x) => x.key === it.key)) return;
    const mark = activeMark(input.marks[it.key], now);
    items.push({ ...it, observedAt: it.observedAt ?? iso, ...(mark ? { mark } : {}) });
  };
  const byKey = new Map(input.agents.map((a) => [a.key, a]));
  for (const r of input.managed?.requests ?? []) {
    if (!['pending', 'responding', 'sent', 'unknown'].includes(r.state)) continue;
    const session = input.managed?.sessions.find((s) => s.id === r.sessionId); if (!session || session.archivedAt) continue;
    push({ key: `managed:${r.id}:${r.state}`, kind: r.kind === 'input' ? 'question' : 'approval-needed', title: r.title, why: r.state === 'pending' ? 'The owned runtime is waiting for your decision.' : 'A response was attempted; native acceptance remains unconfirmed.', projectId: session.projectId, agentKey: session.key, confidence: 'observed', evidence: [{ source: 'Managed runtime request', at: r.createdAt, detail: `${r.scope}; policy ${r.policyVersion}; ${r.state}` }], actions: ['open-conversation'] });
  }

  // ---------------- a managed turn that stopped at a limit (upgrade plan addition A): its newest send carries the finding
  // until a newer send is made, the task is handed on, or the reset it named has passed (24 hours when it named none)
  // each session's newest send, from one pass over the actions per read (not one pass per session)
  const latestSend = new Map<string, ManagedAction>();
  for (const a of input.managed?.actions ?? []) {
    if (a.kind !== 'send') continue;
    const had = latestSend.get(a.sessionId);
    if (!had || a.createdAt >= had.createdAt) latestSend.set(a.sessionId, a);
  }
  for (const s of input.managed?.sessions ?? []) {
    if (s.archivedAt) continue;
    const latest = latestSend.get(s.id);
    const f = latest?.limit;
    if (!latest || !f || f.handedTo?.length) continue;
    if (f.resetsAt ? Date.parse(f.resetsAt) <= now : now - Date.parse(f.observedAt) > RECENT_MS) continue;
    const said = limitWords(f, { name: `${runtimeName(f.runtime)} · ${s.title.slice(0, 80)}`, now });
    push({ key: `managed-limit:${latest.id}`, kind: f.kind === 'context' ? 'unexpected-stop' : 'provider-limit', projectId: s.projectId, agentKey: s.key, title: said.title, why: `${said.detail}${said.reset ? ` ${said.reset}` : ''}`, observedAt: f.observedAt, evidence: [{ source: f.basis === 'reading' ? 'the app\'s usage reading' : f.basis === 'words' ? 'the provider\'s own words' : `${runtimeName(f.runtime)}'s own report`, at: f.observedAt, detail: f.words ? `“${f.words.slice(0, 220)}”` : f.evidence }], confidence: f.basis === 'code' ? 'observed' : 'inferred', actions: ['open-conversation', 'carry-on'] });
  }

  // ---------------- the outbox
  for (const d of input.dispatches) {
    if (d.resolution || now - Date.parse(d.updatedAt) > 3 * 24 * 60 * MIN) continue;
    const to = `${RUNTIME_NAME[d.target.provider] ?? d.target.provider} · ${d.target.title.slice(0, 80)}`;
    // a review request and a handoff are both sent as kind "handoff"; a review request's drafted body opens with
    // "Review request" (handoff.ts), the same check the page's Outbox makes (client/src/orchestration/confirm.ts)
    const what = d.kind !== 'handoff' ? 'Follow-up' : /^\s*Review request\b/m.test(d.text.slice(0, 2000)) ? 'Review request' : 'Handoff';
    const base = { projectId: d.projectId, agentKey: d.target.key, dispatchId: d.id };
    if (d.state === 'pending-approval') {
      const restarted = d.approval.bootId !== input.bootId;
      push({ ...base, key: `dispatch:${d.id}:pending:${d.rev}`, kind: 'approval-needed', title: `${what} to ${to} is waiting for your confirmation`, why: restarted ? 'Lattice Aspect restarted since it was prepared, so it needs your confirmation again. Nothing is sent until you confirm.' : 'Nothing is sent until you confirm it.', evidence: [{ source: 'Lattice Aspect outbox', at: d.createdAt, detail: `Runs with ${d.permissions}.` }], confidence: 'observed', actions: ['approve', 'inspect', 'resolve'] });
    } else if (d.state === 'held') {
      push({ ...base, key: `dispatch:${d.id}:held:${d.rev}`, kind: 'approval-needed', title: `${what} to ${to} is on hold`, why: d.stateReason ?? 'It needs your confirmation again before anything is sent.', evidence: [{ source: 'Lattice Aspect outbox', at: d.updatedAt, detail: d.stateReason ?? 'held' }], confidence: 'observed', actions: ['inspect', 'resolve'] });
    } else if (d.state === 'delivery-unknown') {
      push({ ...base, key: `dispatch:${d.id}:unknown`, kind: 'delivery-unknown', title: `${what} to ${to} may or may not have arrived`, why: `${d.stateReason ?? 'The delivery was interrupted before the provider answered.'} Lattice Aspect will not send it again by itself.`, evidence: [{ source: 'Lattice Aspect outbox', at: d.updatedAt, detail: d.attempts.at(-1)?.detail ?? 'no answer from the provider' }], confidence: 'observed', actions: ['reconcile', 'open-conversation', 'inspect'] });
    } else if (d.state === 'failed') {
      push({ ...base, key: `dispatch:${d.id}:failed`, kind: 'unexpected-stop', title: `${what} to ${to} was not delivered`, why: d.stateReason ?? 'The provider refused it.', evidence: [{ source: d.receipts.at(-1)?.source ?? 'Lattice Aspect outbox', at: d.updatedAt, detail: d.receipts.at(-1)?.detail ?? d.stateReason ?? 'refused' }], confidence: 'observed', actions: ['inspect', 'resolve'] });
    } else if (d.work.state === 'replied') {
      push({ ...base, key: `dispatch:${d.id}:replied`, kind: 'review-ready', title: `${to} replied to your ${what.toLowerCase()}`, why: 'The reply is ready for your review. A reply is the agent’s account, not verified completion.', evidence: [{ source: "the session's transcript", at: d.work.observedAt, detail: d.work.replyExcerpt ? `“${d.work.replyExcerpt.slice(0, 220)}”` : 'a reply after the message' }], confidence: 'observed', actions: ['open-conversation', 'resolve'] });
    } else if (d.work.state === 'stopped') {
      push({ ...base, key: `dispatch:${d.id}:stopped`, kind: 'unexpected-stop', title: `${to} stopped after your ${what.toLowerCase()}`, why: d.work.detail ?? 'Its transcript shows the turn stopping.', evidence: [{ source: "the session's transcript", at: d.work.observedAt, detail: d.work.detail ?? 'stopped' }], confidence: 'observed', actions: ['open-conversation', 'follow-up', 'resolve'] });
    }
  }

  // ---------------- Agentic OS's own turns
  const latestBySession = new Map<string, AgentTurn>();
  for (const t of input.turns) {
    const k = `${t.provider}:${(t.sessionId ?? t.targetSessionId ?? t.id).toLowerCase()}`;
    const prev = latestBySession.get(k);
    if (!prev || prev.startedAt < t.startedAt) latestBySession.set(k, t);
  }
  for (const [k, t] of latestBySession) {
    if (t.state !== 'failed' || !t.endedAt || now - Date.parse(t.endedAt) > RECENT_MS || t.kind === 'queue') continue;
    const a = byKey.get(k);
    const name = a ? who(a) : `${RUNTIME_NAME[t.provider]} session ${(t.sessionId ?? t.id).slice(0, 8)}`;
    if (/Outcome not observed|Result unknown/i.test(t.error ?? '')) {
      push({ key: `turn:${t.id}:unknown`, kind: 'disconnected', projectId: t.projectId, agentKey: k, title: `${name}: outcome unknown`, why: 'Lattice Aspect stopped while this reply was running, so it isn’t known whether it finished. Check the conversation.', evidence: [{ source: 'Lattice Aspect turn log', at: t.startedAt, detail: 'no end recorded' }], confidence: 'observed', actions: ['open-conversation', 'inspect'] });
      continue;
    }
    const cls = classifyError(undefined, t.error);
    push({ key: `turn:${t.id}:failed`, kind: cls === 'limit' ? 'provider-limit' : cls === 'auth' ? 'auth-failure' : 'unexpected-stop', projectId: t.projectId, agentKey: k, title: `${name}: ${cls === 'limit' ? 'hit a usage limit' : cls === 'auth' ? 'sign-in failed' : 'turn failed'}`, why: cls === 'auth' ? 'The provider refused the sign-in. Sign in again in its own app or CLI; Lattice Aspect never handles credentials.' : cls === 'limit' ? 'The provider stopped the turn at a usage limit.' : 'A turn Lattice Aspect started ended with an error.', evidence: [{ source: 'Lattice Aspect turn log', at: t.endedAt, detail: (t.error ?? 'failed').slice(0, 240) }], confidence: 'observed', actions: ['open-conversation', 'inspect'] });
  }

  // ---------------- each recent session's transcript
  const runningByKey = new Map(input.running.map((t) => [`${t.provider}:${(t.sessionId ?? t.id).toLowerCase()}`, t]));
  for (const a of input.agents) {
    const f = input.facts.get(a.key);
    const tail = f?.tail;
    const last = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
    if (!tail || (a.state === 'ended' && now - last > RECENT_MS)) continue;
    const base = { projectId: a.projectId, agentKey: a.key };
    const quiet = now - last;
    const ownTurn = runningByKey.get(a.key) ?? a.turn;
    // stall: only for sessions observed working, with grace for running tools and compaction
    const allowed = (tail.openTool ? QUIET_TOOL_MS : QUIET_MS) + (tail.compactedAt && now - Date.parse(tail.compactedAt) < 30 * MIN ? COMPACTION_GRACE_MS : 0);
    if (a.state === 'working' && quiet > allowed && !(a.provider === 'codex' && a.stateSource === 'file-activity')) {
      const src = ownTurn ? 'Lattice Aspect turn and the transcript' : a.stateSource === 'claude-cli' ? 'claude agents (busy) and the transcript' : "the thread's rollout (a turn is open)";
      push({ ...base, key: `stall:${a.key}:${a.lastActivityAt ?? 'never'}`, kind: 'suspected-stall', title: `${who(a)}: no new output for ${ago(now, a.lastActivityAt).replace(' ago', '')}`, why: `It is marked working but has written nothing since${tail.openTool ? ` its ${tail.openTool.name} call began` : ''}. This is suspected, not certain: a long build or test can be quiet.`, evidence: [{ source: src, at: a.lastActivityAt, detail: tail.openTool ? `open tool call: ${tail.openTool.name}` : 'no open tool call' }], confidence: 'inferred', actions: ownTurn ? ['open-conversation', 'stop'] : ['open-conversation', 'open-native', 'follow-up'] });
    }
    // a Codex turn that never recorded an end, and has gone quiet: the process may be gone
    if (a.provider === 'codex' && f?.meta.turnOpen && a.state !== 'working' && quiet > OPEN_TURN_LOST_MS && quiet < RECENT_MS) {
      push({ ...base, key: `open:${a.key}:${f.meta.lastTurnEventAt ?? a.lastActivityAt}`, kind: 'disconnected', title: `${who(a)}: its last reply never finished`, why: 'Its saved history shows a reply that started but never finished or stopped. The program may have stopped. Nothing more is known.', evidence: [{ source: "the conversation's saved history", at: f.meta.lastTurnEventAt, detail: 'reply started, never finished' }], confidence: 'observed', actions: ['open-conversation', 'open-native'] });
    }
    // approvals and input the provider recorded as pending
    if (f?.meta.approvalRequest && a.state !== 'ended') push({ ...base, key: `approval:${a.key}:${f.meta.approvalRequest.at}`, kind: 'approval-needed', title: `${who(a)} is waiting for an approval`, why: 'The thread asked for an approval or input in its own app.', evidence: [{ source: "the thread's rollout", at: f.meta.approvalRequest.at, detail: f.meta.approvalRequest.type }], confidence: 'observed', actions: ['open-native', 'open-conversation'] });
    // errors after the last user message, typed codes first
    if (tail.error && a.state !== 'working') {
      const cls = classifyError(tail.error.code, tail.error.text);
      const resets = f?.meta.quota?.resetsAt && f.meta.quota.resetsAt * 1000 > now ? ` Resets ${new Date(f.meta.quota.resetsAt * 1000).toLocaleString()}.` : '';
      push({ ...base, key: `error:${a.key}:${tail.error.id}`, kind: cls === 'limit' ? 'provider-limit' : cls === 'auth' ? 'auth-failure' : 'unexpected-stop', title: `${who(a)}: ${cls === 'limit' ? 'stopped at a usage limit' : cls === 'auth' ? 'sign-in failed' : 'stopped on an error'}`, why: cls === 'auth' ? 'The provider refused the sign-in. Sign in again in its own app or CLI; Lattice Aspect never handles credentials.' : cls === 'limit' ? `The provider stopped it at a usage limit.${resets}` : 'Its last record is an error, with nothing after it.', evidence: [{ source: tail.error.code ? `provider error code ${tail.error.code}` : 'the transcript', at: tail.error.at, detail: tail.error.text.slice(0, 220) }], confidence: 'observed', actions: ['open-conversation', 'open-native'] });
    }
    // an aborted turn the user did not ask for
    if (tail.stopped && /aborted/i.test(tail.stopped.text) && a.state !== 'working' && (!tail.lastAssistantText || (tail.stopped.at ?? '') >= (tail.lastAssistantText.at ?? ''))) {
      push({ ...base, key: `stop:${a.key}:${tail.stopped.id}`, kind: 'unexpected-stop', title: `${who(a)}: turn aborted`, why: 'The transcript records the turn as aborted, not finished.', evidence: [{ source: 'the transcript', at: tail.stopped.at, detail: tail.stopped.text }], confidence: 'observed', actions: ['open-conversation', 'open-native'] });
    }
    // a question in the Claude desktop app's next-step box that the session marked as stopping its work (a typed field:
    // observed). Its routine "What next?" boxes are not marked so and do not count (2026-11-03).
    const blocked = tail.blockedAsk;
    if (blocked && a.state !== 'working' && now - Date.parse(blocked.at ?? a.lastActivityAt ?? iso) < QUESTION_MS)
      push({ ...base, key: `asked:${a.key}:${blocked.id}`, kind: 'question', title: `${who(a)} is waiting for your answer`, why: 'It asked you in its next-step box and marked its work as stopped until you answer.', evidence: [{ source: 'the transcript', at: blocked.at, detail: `“${blocked.text.replace(/\s+/g, ' ').slice(0, 220)}”` }], confidence: 'observed', actions: ['open-conversation', 'open-native', 'follow-up', 'resolve'] });
    // a question to the user at the end of a reply (wording: inferred), unless the next-step box already says so
    const lastWords = tail.lastAssistantText;
    if (!blocked && lastWords && a.state !== 'working' && tail.lastEvent?.kind === 'text' && tail.lastEvent.role === 'assistant' && (!tail.lastUser?.at || (lastWords.at ?? '') >= tail.lastUser.at) && now - Date.parse(lastWords.at ?? a.lastActivityAt ?? iso) < QUESTION_MS && asksUser(lastWords.text)) {
      push({ ...base, key: `question:${a.key}:${lastWords.id}`, kind: 'question', title: `${who(a)} may be asking you something`, why: 'Its last reply ends with a question for you (read from the wording, so it may not need you).', evidence: [{ source: 'the transcript', at: lastWords.at, detail: `“${lastWords.text.replace(/\s+/g, ' ').slice(-220)}”` }], confidence: 'inferred', actions: ['open-conversation', 'open-native', 'follow-up', 'resolve'] });
    }
  }

  // ---------------- sources that could not be read
  if (!input.claudeLive.ok) unread.push('live Claude sessions');
  // Claude Code not installed at all needs nobody (2026-11-26: a new install showed it as an alarm in Needs you)
  if (!input.claudeLive.ok && !input.claudeLive.absent) {
    push({ key: `source:claude-live:${(input.claudeLive.error ?? '').slice(0, 40)}`, kind: 'disconnected', title: 'Live Claude sessions could not be listed', why: 'Which Claude sessions are running is unknown right now, so nothing is shown as idle or safe on that basis.', evidence: [{ source: 'claude agents', at: iso, detail: (input.claudeLive.error ?? 'failed').slice(0, 200) }], confidence: 'observed', actions: ['inspect'] });
  }

  items.sort((x, y) => PRIORITY[x.kind] - PRIORITY[y.kind] || (y.evidence[0]?.at ?? '').localeCompare(x.evidence[0]?.at ?? ''));
  return { checkedAt: iso, items, unread };
}

/** Whether an item counts toward "needs you" (not acknowledged, snoozed or resolved). */
export function isOpen(item: AttentionItem): boolean {
  return !item.mark;
}

export const ACTIONS: readonly AttentionAction[] = ['inspect', 'open-conversation', 'open-native', 'approve', 'follow-up', 'stop', 'reconcile', 'resolve', 'carry-on'];
