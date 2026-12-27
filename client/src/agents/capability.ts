import type { AgentProvider, AgentSummary } from '@shared/types';
import type { Backend, RuntimeCatalog } from '@shared/unified';
import type { LocalRuntime } from '@shared/local-runtimes';
import type { RealTurn } from '@shared/runtimes';
import { runtimeOption } from '@shared/identity';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';

/**
 * What a list row says about a session (2026-11-03, daily-use audit): where it lives and what Agentic OS can do with it.
 * Both come only from what the server already sends (`app`, `origin`, `managedId`, `send`, `sendBlockedReason`); nothing
 * here decides whether a message may be sent.
 */

export const providerName = (p: AgentProvider): string => (p === 'claude' ? 'Claude' : p === 'antigravity' ? 'Gemini' : p === 'grok' ? 'Grok' : p === 'cursor' ? 'Cursor (removed)' : p === 'opencode' ? 'OpenCode' : p === 'local' ? 'Local' : 'Codex');

/** A runtime as a choice is written (wave 5 P3): "Grok · Vega" with the crew on, as the conversations and usage rows name
 * it; Local has no callsign of its own, so it stays "Local". */
export const runtimeChoice = (p: Backend): string => (p === 'local' ? providerName(p) : runtimeOption(p));

/** The runtime's CLI as a person names it (2026-11-06, names sweep): "Claude Code" for Claude, the runtime's name otherwise. */
export const cliName = (p: AgentProvider): string => (p === 'claude' ? 'Claude Code' : providerName(p));

/** The runtime's desktop app: "Claude app", "Codex app". Only rows the server marks with `app` (or a desktop origin) use it. */
export const appName = (p: AgentProvider): `${string} app` => `${providerName(p)} app`;

/** The runtime a session key ("grok:…", "codex:…") names, or undefined when its prefix is not a runtime. */
export function providerOfKey(key: string | undefined): AgentProvider | undefined {
  const prefix = key?.split(':')[0];
  return prefix === 'cursor' || (MANAGED_RUNTIMES as readonly string[]).includes(prefix ?? '') ? (prefix as AgentProvider) : undefined;
}

/** A list of runtimes in prose: "Claude, Codex, Gemini, Grok or a local model". */
export function runtimeList(list: readonly AgentProvider[] = MANAGED_RUNTIMES, join = 'or'): string {
  const names = list.map((p) => (p === 'local' ? 'a local model' : providerName(p)));
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} ${join} ${names.at(-1)}`;
}

export type SessionHome = `${string} app` | 'CLI' | 'Lattice Aspect';

/** Where the session lives: the provider's app when its index lists it (or it started there), Agentic OS, else a CLI. */
export function sessionHome(a: Pick<AgentSummary, 'app' | 'origin' | 'provider' | 'managedId'>): SessionHome {
  if (a.app) return appName(a.provider);
  if (a.managedId || a.origin === 'agentic-os') return 'Lattice Aspect';
  if (a.origin === 'claude-desktop') return appName('claude');
  if (a.origin === 'codex-desktop') return appName('codex');
  if (a.origin === 'antigravity-desktop') return 'Antigravity app';
  if (a.origin === 'cursor-desktop') return appName('cursor');
  return 'CLI';
}

export type SendBadge = { label: 'Message here' | 'Relay' | 'Fork only' | 'Read only'; title: string };

/**
 * The row's badge, from the server's send options: an unblocked `continue` (or a managed conversation, whose own composer
 * sends) is "Message here"; a `queue` into a live session is "Relay"; only `fork` is "Fork only"; nothing is "Read only".
 * The tooltip is the server's own wording: the default option's detail, or the blocked reason.
 */
export function sendBadge(a: Pick<AgentSummary, 'send' | 'sendBlockedReason' | 'managedId' | 'turn'>): SendBadge {
  const reason = a.sendBlockedReason;
  const of = (mode: string) => a.send.find((o) => o.mode === mode);
  const cont = of('continue'), queue = of('queue'), fork = of('fork');
  // a managed conversation mid-turn still takes a message for its next turn; one the server blocked otherwise does not
  if (a.managedId && (a.send.length || a.turn)) return { label: 'Message here', title: 'An agent you started here. What you type goes to it, or waits for its next reply.' };
  if (cont && !reason) return { label: 'Message here', title: cont.detail };
  if (queue) return { label: 'Relay', title: [queue.detail, reason].filter(Boolean).join('\n\n') };
  if (fork) return { label: 'Fork only', title: [reason, fork.detail].filter(Boolean).join('\n\n') };
  return { label: 'Read only', title: reason ?? 'The app can\'t send messages to this conversation.' };
}

/**
 * What stops New agent's Start, in one plain line (2026-11-03), or undefined when it can start. Starting needs a model the
 * runtime offers, a runtime that is not blocked, and a first message, since Start sends it.
 */
export function startMissing(s: { providerLabel: string; catalogLoaded: boolean; unavailable?: string; model: string; message: string }): string | undefined {
  if (!s.catalogLoaded) return `Checking ${s.providerLabel}’s models…`;
  if (s.unavailable) return `${s.providerLabel} can't run here right now: ${s.unavailable}`;
  if (!s.model.trim()) return 'Choose a model.';
  if (!s.message.trim()) return 'Write the first message.';
  return undefined;
}

/**
 * Where New agent starts (wave 5 P3, 2026-11-05; audit F7: it opened on Codex in the scratch folder whatever the owner used).
 * The runtime: the one asked for, else the last one started from the form, else Codex. The project: the one asked for,
 * else the workspace's, else the last one used while it is still listed, else the scratch folder. Remembered per PC in
 * this browser's storage as a convenience only; without it the form opens as before.
 */
export interface NewAgentLast { provider: Backend; localRuntime?: LocalRuntime; projectId?: string }
const LAST_KEY = 'agentic-os:new-agent-last';
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const store = (): Store | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };

export function readNewAgentLast(runtimes: readonly Backend[], s: Store | undefined = store()): NewAgentLast | undefined {
  try {
    const v = JSON.parse(s?.getItem(LAST_KEY) ?? 'null') as Partial<NewAgentLast> | null;
    if (!v || (v.provider !== 'cursor' && !runtimes.includes(v.provider as Backend))) return undefined;
    return { provider: v.provider as Backend, ...(v.localRuntime === 'hermes' || v.localRuntime === 'strata' ? { localRuntime: v.localRuntime } : {}), ...(typeof v.projectId === 'string' && v.projectId ? { projectId: v.projectId } : {}) };
  } catch { return undefined; }
}
export function rememberNewAgent(last: NewAgentLast, s: Store | undefined = store()): void {
  try { s?.setItem(LAST_KEY, JSON.stringify(last)); } catch { /* storage refused: the next form opens as before */ }
}

export function newAgentStart(input: { runtimes: readonly Backend[]; installed?: readonly string[]; provider?: unknown; localRuntime?: unknown; projectId?: unknown; workspaceProject?: string; last?: NewAgentLast; projects?: ReadonlyArray<{ id: string }> }): { provider: Backend; localRuntime?: LocalRuntime; projectId: string } {
  const asked = typeof input.provider === 'string' && (input.provider === 'cursor' || input.runtimes.includes(input.provider as Backend)) ? input.provider as Backend : undefined;
  const installed = input.installed ?? [];
  const first = input.runtimes.find(r => r === 'local' ? installed.includes('local-strata') || installed.includes('local-hermes') : installed.includes(r));
  const provider = asked ?? input.last?.provider ?? first ?? 'codex';
  // Local's sub-runtime: the one asked for with it (the beginner's first screen names Strata or Hermes), else the last used
  const askedLocal = input.localRuntime === 'hermes' || input.localRuntime === 'strata' ? input.localRuntime : undefined;
  const localRuntime = provider !== 'local' ? undefined : asked ? askedLocal : input.last ? input.last.localRuntime
    : installed.includes('local-hermes') && !installed.includes('local-strata') ? 'hermes' : undefined;
  // a remembered project counts only while it is still offered (unknown list: kept, checked again once it loads)
  const lastProject = input.last?.projectId && (!input.projects || input.projects.some(p => p.id === input.last!.projectId)) ? input.last.projectId : '';
  const projectId = typeof input.projectId === 'string' ? input.projectId : input.workspaceProject || lastProject;
  return { provider, ...(localRuntime ? { localRuntime } : {}), projectId };
}

/** Why Nebula cannot start with the agy settings as they are, short enough for the line beside Start (undefined: it can). */
export function nebulaRulesBlock(rules: { ok: boolean; missing: string[]; problems: string[] } | undefined): string | undefined {
  if (!rules || rules.ok) return undefined;
  return rules.missing.length ? `its block rules (${rules.missing.join(', ')}) are missing from your Gemini settings.` : rules.problems.join(' ');
}

/**
 * The faint line under Start (wave 5 P3): shown only when the catalog proves this runtime on stand-ins alone (no
 * capability live-verified) and Agentic OS's records hold no turn the runtime itself confirmed on this PC. Says what is
 * recorded, never that no turn ever ran. Undefined while the report has not loaded.
 */
export function realTurnLine(input: { capabilities?: RuntimeCatalog['capabilities']; realTurn?: RealTurn; reportLoaded: boolean; localRuntime?: LocalRuntime; provider: Backend }): string | undefined {
  if (!input.reportLoaded || input.realTurn || !input.capabilities) return undefined;
  const own = Object.entries(input.capabilities).filter(([k]) => input.provider !== 'local' || (input.localRuntime === 'hermes' ? k === 'hermes' : k !== 'hermes')).map(([, c]) => c.state);
  if (own.includes('live-verified') || !own.includes('fixture-tested')) return undefined;
  return 'You haven\'t used this AI tool on this PC yet.';
}
