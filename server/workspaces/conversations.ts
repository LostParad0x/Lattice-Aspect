import type { AgentSummary } from '../../shared/types.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { createHash } from 'node:crypto';
import { APP_ACTION_TYPE, appActionBody, type AppActionBody } from '../../shared/components-app-action.js';
import { recordText } from '../agents/managed/record-text.js';
import { redactSecrets } from '../agents/redact.js';

export const sameSessionSend = (a: AgentSummary) => a.provider === 'claude' || a.provider === 'codex'
  ? a.send.find(o => (o.mode === 'queue' || o.mode === 'continue') && (!o.permissions.length || o.permissions.includes('read-only')))
  : a.nativeResume;

const hour = 60 * 60 * 1000;
export function canShareNative(a: AgentSummary): boolean {
  return !a.managedId && ['claude', 'codex', 'grok', 'antigravity'].includes(a.provider);
}

/** Only the owner's selection supplies a target. A request by name discloses no matches to the calling agent. */
export function conversationAccess(caller: ManagedSession, request: string, a?: AgentSummary): AppActionBody {
  if (!request.trim() || recordText(request) !== request || (a && !canShareNative(a))) throw coded('Choose a shareable native conversation.', 'BAD_REQUEST');
  const body = { operation: 'conversation_access' as const, targetId: a?.key ?? 'choose',
    targetName: a ? recordText(a.title).slice(0, 175) + ' (' + a.provider + ')' : 'Requested conversation', value: request,
    detail: a ? 'Shares the redacted transcript with this agent for one hour. A reply requires a separate approval showing the exact text.' : 'Choose the conversation on this PC, then review access.' };
  return { ...body, fingerprint: createHash('sha256').update(JSON.stringify([caller.id, caller.projectId, body, a?.sessionId, a?.origin, a?.projectId, a?.cwd])).digest('hex') };
}

export async function selectedAccess(ctx: AppContext, caller: ManagedSession, request: string, key: string) {
  const target = (await ctx.agents.list()).agents.find(a => a.key === key && canShareNative(a));
  if (!target) throw coded('Choose a current native conversation.', 'STALE');
  return conversationAccess(caller, request, target);
}

function activeGrants(ctx: AppContext, caller: ManagedSession) {
  const grants = new Map<string, AppActionBody[]>(), managed = ctx.agents.managed!;
  let before: string | undefined;
  do {
    const page = managed.components(caller.id, before);
    for (const c of page.components) {
      if (!c.drawable || c.type !== APP_ACTION_TYPE || c.sessionId !== caller.id || c.scope?.projectId !== caller.projectId ||
          c.origin.kind !== 'agent' || c.origin.tool !== 'lattice_app' || c.origin.sessionId !== caller.id) continue;
      const data = appActionBody.safeParse(c.body);
      if (!data.success || data.data.operation !== 'conversation_access' || !c.interactions.some(i => i.by === 'person' && i.kind === 'action' &&
          i.action === 'approve' && i.status === 'done' && i.outcome?.grant === data.data.fingerprint && Date.parse(i.at) + hour > Date.now())) continue;
      grants.set(data.data.targetId, [...(grants.get(data.data.targetId) ?? []), data.data]);
    }
    before = page.next;
  } while (before);
  return grants;
}

export function mayReadNative(ctx: AppContext, caller: ManagedSession, target: AgentSummary, grants?: ReturnType<typeof activeGrants>) {
  if (caller.archivedAt || target.managedId) return false;
  if (caller.projectId && target.projectId === caller.projectId) return true;
  return canShareNative(target) && !!(grants ?? activeGrants(ctx, caller)).get(target.key)?.some(g => conversationAccess(caller, g.value, target).fingerprint === g.fingerprint);
}

export async function projectConversations(ctx: AppContext, caller: ManagedSession) {
  const projectId = caller.projectId;
  const { agents } = await ctx.agents.list();
  const current = ctx.agents.managed?.get(caller.id);
  if (!current || current.archivedAt || current.projectId !== projectId) throw coded('The calling conversation changed.', 'STALE');
  const active = new Set(ctx.agents.managed!.list().filter(s => !s.archivedAt).map(s => s.id));
  const grants = activeGrants(ctx, current);
  return agents.filter(a => a.provider !== 'cursor').filter(a => a.managedId ? active.has(a.managedId) && (a.managedId === caller.id || (!!current.projectId && a.projectId === current.projectId)) : mayReadNative(ctx, current, a, grants));
}

export async function projectConversation(ctx: AppContext, caller: ManagedSession, id?: string) {
  const visible = await projectConversations(ctx, caller);
  const target = visible.find(a => (a.managedId ?? a.key) === id);
  if (!target) throw coded('Use a listed conversation ID. For a named outside session, call request_conversation_access with its name in target.', 'FORBIDDEN');
  return target;
}

/** The first cursor field selects a page from the normal reader. The second covers long messages on that page. */
export function readConversation(ctx: AppContext, a: AgentSummary, cursor?: string) {
  if (cursor && !/^(last(?:\.\d{1,15})?|\d{1,15}):\d{1,12}$/.test(cursor)) throw coded('Use the cursor returned by read_conversation.', 'BAD_REQUEST');
  const [window, offset] = (cursor ?? 'last:0').split(':');
  const page = ctx.agents.transcript(a.provider, a.sessionId, window!.startsWith('last') ? {} : { before: Number(window) });
  if (window!.startsWith('last.') && Number(window!.slice(5)) !== page.end) throw coded('The transcript grew. Read again from the latest page.', 'STALE');
  const content = page.events.map(e => e.role + ' · ' + e.kind + ': ' + redactSecrets([e.text, e.tool?.name, e.tool?.summary, e.tool?.ask].filter(Boolean).join(' '))).join('\n');
  const start = Number(offset), end = start + 6500;
  return JSON.stringify({ id: a.managedId ?? a.key, text: content.slice(start, end),
    next: end < content.length ? (window === 'last' ? 'last.' + page.end : window) + ':' + end : page.hasEarlier && page.start > 0 ? page.start + ':0' : null });
}
