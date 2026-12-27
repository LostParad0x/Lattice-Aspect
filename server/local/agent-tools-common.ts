import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../app.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import type { ToolPicture } from '../agents/managed/contract.js';
import { TOOL_PICTURES } from '../agents/managed/tool-pictures.js';
import { coded, type ErrWithCode } from '../lib/http.js';
import { redactMcpText } from '../lib/mcp-text.js';
import { writeDurable } from '../orchestration/store.js';
import { takesAppTools } from '../vault/agent-tools.js';
import { effectiveNetwork } from '../../shared/access.js';
import {
  LOCAL_TOOL_DESCRIPTIONS, LOCAL_TOOL_INPUTS, LOCAL_TOOL_NEEDS, LOCAL_TOOL_NOTICE, changesThePc, needMet, needWhy,
  type LocalToolInput, type LocalToolName,
} from '../../shared/local-agent-tools.js';
import type { ManagedAction, ManagedSession } from '../../shared/unified.js';

/**
 * What the Image and video and the Local models tools for agents share (2026-11-23; shared/local-agent-tools.ts has the rule
 * and the words, server/local-media/agent-tools.ts and server/local/agent-tools.ts the tools): which of them a turn is
 * handed, the wrapper every tool runs in (the live session checked at each call, the answer with its notice, a refusal in
 * the service's own sentence with its code), the record of every call that changes something in the app's history, and the
 * runs, downloads and setups each agent started (only those may it follow by id, or cancel).
 */

export type Turn = Pick<ManagedAction, 'id' | 'scope'>;

/** The two facts the rule reads for a turn: whether its permissions change things on this PC, and whether its network is on
 * (On, or Ask when needed with a grant covering this turn, as its runtime has it from that turn on). */
export function gateOf(ctx: Pick<AppContext, 'grants'>, s: ManagedSession, a: Turn): { pc: boolean; network: boolean } {
  const n = effectiveNetwork(s.config);
  let granted = false;
  if (n === 'ask') { try { granted = !!ctx.grants.covering(s.id, a.scope ?? {}); } catch { granted = false; } }
  return { pc: changesThePc(s.provider, s.config), network: n === 'on' || granted };
}

/** Whether a runtime takes the app's own tools at all, and the session is live. */
export const takesLocalTools = (s: ManagedSession): boolean => takesAppTools(s) && !s.archivedAt;

/** The tools of `names` this turn is handed, and the ones it is not with why (said in the reading tools' answers). */
export function handedOf<N extends LocalToolName>(names: readonly N[], gate: { pc: boolean; network: boolean }): { handed: N[]; notHanded: Array<{ tools: N[]; why: string }> } {
  const handed = names.filter((n) => needMet(LOCAL_TOOL_NEEDS[n], gate.pc, gate.network));
  const by = new Map<string, N[]>();
  for (const n of names) { const why = needWhy(LOCAL_TOOL_NEEDS[n], gate.pc, gate.network); if (why) by.set(why, [...(by.get(why) ?? []), n]); }
  return { handed, notHanded: [...by.entries()].map(([why, tools]) => ({ tools, why })) };
}

/** Redacted (credentials, control characters) and cut to `max` characters. Paths and names stay: they are the owner's. */
export function clip(value: unknown, max = 600): string {
  const s = redactMcpText(String(value ?? ''));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The live session: an archived or removed agent can do nothing with these tools. */
export function liveSession(ctx: Pick<AppContext, 'agents'>, id: string): ManagedSession {
  let s: ManagedSession | undefined;
  try { s = ctx.agents.managed?.get(id); } catch { s = undefined; }
  if (!s || s.archivedAt) throw coded('This agent is archived or no longer exists, so it has no Lattice Aspect tools now. Nothing was read or changed.', 'FORBIDDEN');
  return s;
}

/** What a tool's run is handed: the arguments its strict input took, the live session, and the call's id. */
export interface ToolCall<N extends LocalToolName> { args: LocalToolInput<N>; session: ManagedSession; callId: string }

/**
 * One tool, as Lattice Aspect's own tool (host-tools.ts parses its strict input first). Its answer goes out as JSON with the
 * notice; a refusal goes out as the service's own sentence with its code in brackets ("… Nothing was started. [PAUSED]"),
 * the same sentence the panel shows.
 */
export function localTool<N extends LocalToolName>(ctx: Pick<AppContext, 'agents'>, sessionId: string, name: N, run: (call: ToolCall<N>) => Promise<unknown> | unknown, input: HostTool['input'] = LOCAL_TOOL_INPUTS[name]): HostTool {
  return {
    name, description: LOCAL_TOOL_DESCRIPTIONS[name], input,
    run: async (args, c) => {
      const session = liveSession(ctx, sessionId);
      try {
        const out = await run({ args: args as LocalToolInput<N>, session, callId: c.callId });
        // a picture the tool returns (2026-11-23, tool-pictures.ts) rides beside its words, never in them
        const pictures = (out as { [TOOL_PICTURES]?: ToolPicture[] } | undefined)?.[TOOL_PICTURES];
        const text = JSON.stringify({ ...(out as object), notice: LOCAL_TOOL_NOTICE });
        return pictures?.length ? { text, pictures } : text;
      } catch (error) {
        const e = error as ErrWithCode;
        throw new Error(`${clip(e?.message || 'It did not work, and gave no reason.', 1800)}${e?.code ? ` [${e.code}]` : ''}`);
      }
    },
  };
}

/** Refused while Lattice Aspect is paused, in the pause's own words (the routes' `held`). */
export function refusePaused(ctx: Pick<AppContext, 'pause'>, what: string): void {
  const h = ctx.pause.holding();
  if (h) throw coded(`${h} ${what}`, 'PAUSED');
}

/**
 * Every call that changes something, recorded in the app's history with its outcome, as the agent's own (the actor is the
 * agent by its title; the session its entity). A refusal is recorded too, with its sentence. Never a reason to fail the call.
 */
export function recordCall(ctx: Pick<AppContext, 'store'>, s: ManagedSession, tool: LocalToolName, outcome: 'done' | 'refused', summary: string, payload: Record<string, unknown> = {}): void {
  try {
    const name = clip(s.title || 'An agent', 120);
    ctx.store.appendEvent({ type: `agent.tool.${tool}`, entityType: 'session', entityId: s.id, ...(s.projectId ? { projectId: s.projectId } : {}), actor: { kind: 'agent', name }, summary: clip(`${name}, ${tool}: ${summary}`, 1500), payload: { tool, outcome, runtime: s.provider, ...payload } });
  } catch { /* the history never undoes or refuses a call */ }
}

/** Run an action that changes something, recording what came of it either way. */
export async function recorded<T>(ctx: Pick<AppContext, 'store'>, s: ManagedSession, tool: LocalToolName, run: () => Promise<T> | T, said: (value: T) => { summary: string; payload?: Record<string, unknown> }): Promise<T> {
  try {
    const value = await run();
    const r = said(value);
    recordCall(ctx, s, tool, 'done', r.summary, r.payload);
    return value;
  } catch (error) {
    recordCall(ctx, s, tool, 'refused', (error as Error).message);
    throw error;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait up to `seconds` (0 to 15) while `going()` says it is still under way, looking every half second. */
export async function waitWhile(going: () => boolean, seconds: number, everyMs = 500): Promise<void> {
  const until = Date.now() + Math.max(0, Math.min(15, seconds)) * 1000;
  while (going() && Date.now() < until) await sleep(Math.min(everyMs, Math.max(1, until - Date.now())));
}

// ------------------------------------------------------------------------------------------------ whose runs and jobs

/**
 * The media runs each agent started, so media_result and media_cancel answer only for its own: kept in
 * <data>/local-media/agent-runs.json (the newest 200), so a restart keeps them. A downloads' or setups' id is kept in memory
 * only, since a restart stops every one of those anyway.
 */
const MEDIA_KEEP = 200;
interface OwnFile { version: 1; runs: Array<{ id: string; sessionId: string; at: string }> }
const mediaOwners = new Map<string, Map<string, string>>();
const jobOwners = new Map<string, Map<string, string>>();
const ownFile = (dataDir: string) => path.join(dataDir, 'local-media', 'agent-runs.json');

function mediaMap(dataDir: string): Map<string, string> {
  let m = mediaOwners.get(dataDir);
  if (m) return m;
  m = new Map();
  try {
    const v = JSON.parse(fs.readFileSync(ownFile(dataDir), 'utf8')) as Partial<OwnFile>;
    if (v?.version === 1 && Array.isArray(v.runs)) for (const r of v.runs) if (r && /^[a-f0-9]{8}$/.test(r.id) && typeof r.sessionId === 'string') m.set(r.id, r.sessionId);
  } catch { /* none yet, or unreadable: the next run writes a new one */ }
  mediaOwners.set(dataDir, m);
  return m;
}

export function ownMediaRun(dataDir: string, runId: string, sessionId: string): void {
  const m = mediaMap(dataDir);
  m.delete(runId); m.set(runId, sessionId);
  while (m.size > MEDIA_KEEP) m.delete(m.keys().next().value!);
  try { writeDurable(ownFile(dataDir), JSON.stringify({ version: 1, runs: [...m.entries()].map(([id, sid]) => ({ id, sessionId: sid, at: new Date().toISOString() })) } satisfies OwnFile, null, 2)); } catch { /* kept in memory for this run of the service */ }
}
export const mediaRunOf = (dataDir: string, runId: string): string | undefined => mediaMap(dataDir).get(runId);

export function ownJob(dataDir: string, id: string, sessionId: string): void {
  let m = jobOwners.get(dataDir);
  if (!m) { m = new Map(); jobOwners.set(dataDir, m); }
  m.delete(id); m.set(id, sessionId);
  while (m.size > 100) m.delete(m.keys().next().value!);
}
export const jobOf = (dataDir: string, id: string): string | undefined => jobOwners.get(dataDir)?.get(id);
