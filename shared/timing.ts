/**
 * When each stage of a managed send happened (send speed, package B, 2026-11-12): milliseconds after the send was recorded
 * (ManagedAction.createdAt), one number for a moment and [start, end] for a check or a wait. Kept on the action
 * (ManagedAction.timing), so it survives its archive, and written with the service's other writes, never on its own.
 * Advice for reading where a turn's start went: nothing decides on it.
 */
export type SendTiming = Record<string, number | [number, number]>;

/** The moments, in the order a turn passes them, with the words a person reads. */
export const TIMING_MOMENTS: ReadonlyArray<readonly [string, string]> = [
  ['journaled', 'recorded and journaled'], ['launch', 'launch begun'], ['admitted', 'slot and writer lock'], ['custody', 'custody reserved'],
  ['start', 'runtime start asked'], ['spawned', 'runtime spawned'], ['initialized', 'runtime initialized'], ['ready', 'runtime ready'],
  ['joined', 'checks joined'], ['submitted', 'message submitted'], ['acknowledged', 'acknowledged'], ['output', 'first output'], ['text', 'first text'], ['ended', 'ended'],
];
/** The checks and waits, with the words a person reads. */
export const TIMING_SPANS: ReadonlyArray<readonly [string, string]> = [
  ['maintenance', 'history maintenance'], ['release', 'wait for a writer to let the folder go'], ['slot', 'wait for a runtime slot'], ['writerRoot', 'writer-root look'],
  ['preflight', 'runtime preflight'], ['writer', 'writer check'], ['repository', 'repository look'], ['shadow', 'copy of the notes'], ['dispatch', 'approved repository look'],
  ['mcpReach', 'look at local MCP servers'],
];
/**
 * The MCP servers a runtime's start waited on (mcp-reach package, 2026-11-13): 'mcp', 'mcp2' and 'mcp3', spans of each wait
 * of one start (Codex lists its servers twice before input), and each server that held one under 'mcp:<name>' (the
 * milliseconds its own start took) or 'mcp!:<name>' (one whose start failed, after that long). A wait shorter than
 * MCP_WAIT_SHOWN_MS is not said.
 */
export const MCP_WAIT_KEYS = ['mcp', 'mcp2', 'mcp3'] as const;
export const MCP_WAIT_SHOWN_MS = 1_000;
/** The servers named for one wait, at most. */
export const MCP_WAIT_NAMED = 4;

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;

/** One line a person can read: when the message was submitted and what each check beside the runtime's start cost. */
export function timingLine(t: SendTiming | undefined): string | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const at = (key: string) => (typeof t[key] === 'number' ? (t[key] as number) : undefined);
  const parts: string[] = [];
  const submitted = at('submitted');
  parts.push(submitted !== undefined ? `submitted ${seconds(submitted)} after it was recorded` : 'not submitted');
  // a runtime started ahead of the send (package C, 2026-11-13): when it was started and when it was ready, before the send
  // was recorded (negative), or that it was still starting when the send came; the moments after it are the send's own
  const warm = Array.isArray(t.warm) ? (t.warm as [number, number]) : undefined;
  if (warm) {
    const when = (ms: number) => (ms <= 0 ? `${seconds(-ms)} before it` : `${seconds(ms)} after it`), ready = at('warmReady');
    parts.push(`runtime started ahead of the send, ${when(warm[0])}${ready !== undefined ? `, ready ${when(ready)}` : ', still starting when it was sent'}`);
  }
  // which way its runtime's process was started (spawn package, 2026-11-13): one word, so real turns can be compared;
  // 'starter' (Agentic OS's starter, the app not held) or 'spawn' (Node's spawn, as before), a moment kept as its key; a
  // turn that started more than one process says how its first one started
  const via = (['starter', 'spawn'] as const).filter((k) => at(k) !== undefined).sort((a, b) => at(a)! - at(b)!)[0];
  if (via) parts.push(`runtime process: ${via}`);
  const moments = (['launch', 'spawned', 'initialized', 'ready', 'joined'] as const).filter((k) => at(k) !== undefined).map((k) => `${TIMING_MOMENTS.find(([m]) => m === k)![1]} ${seconds(at(k)!)}`);
  if (moments.length) parts.push(moments.join(', '));
  const spans = TIMING_SPANS.filter(([k]) => Array.isArray(t[k])).map(([k, words]) => { const [a, b] = t[k] as [number, number]; return `${words} ${seconds(Math.max(0, b - a))}`; });
  if (spans.length) parts.push(`checks and waits: ${spans.join(', ')}`);
  const mcp = mcpWaitWords(t);
  if (mcp) parts.push(mcp);
  const after = (['output', 'text', 'ended'] as const).filter((k) => at(k) !== undefined).map((k) => `${TIMING_MOMENTS.find(([m]) => m === k)![1]} ${seconds(at(k)!)}`);
  if (after.length) parts.push(after.join(', '));
  return `Start timing: ${parts.join('; ')}.`;
}

/** How long the start waited on its MCP servers and which held it, slowest first ("MCP servers held the start 9.52 s and
 * 9.49 s (fusion_360 failed after 9.40 s)"), and a listing that ran beside the turn ('mcpBeside', 'mcpBesideAsked';
 * 2026-11-14), which held nothing, and the servers a message did not wait for (mcpLateWords, 2026-11-16); undefined when
 * there is none of these. */
export function mcpWaitWords(t: SendTiming): string | undefined {
  const waits = MCP_WAIT_KEYS.map((k) => t[k]).filter((v): v is [number, number] => Array.isArray(v)).map(([a, b]) => Math.max(0, b - a)).filter((ms) => ms >= MCP_WAIT_SHOWN_MS);
  const named = Object.entries(t).filter(([k, v]) => /^mcp!?:/.test(k) && typeof v === 'number').map(([k, v]) => ({ name: k.replace(/^mcp!?:/, ''), ms: v as number, failed: k.startsWith('mcp!:') }))
    .sort((a, b) => b.ms - a.ms).slice(0, MCP_WAIT_NAMED);
  const who = named.map((x) => `${x.name} ${x.failed ? 'failed after ' : ''}${seconds(x.ms)}`).join(', ');
  const held = waits.length ? `MCP servers held the start ${waits.map(seconds).join(' and ')}${who ? ` (${who})` : ''}` : undefined;
  const span = Array.isArray(t.mcpBeside) ? (t.mcpBeside as [number, number]) : undefined;
  const beside = span ? `MCP servers listed beside the turn in ${seconds(Math.max(0, span[1] - span[0]))}, holding nothing` : typeof t.mcpBesideAsked === 'number' ? 'MCP servers listed beside the turn, not finished when it ended' : undefined;
  return [held, beside, mcpLateWords(t)].filter(Boolean).join('; ') || undefined;
}

/** The MCP servers a turn's message did not wait for (2026-11-16, a Trusted Claude turn with tool search): 'mcpLeft' when
 * it went in with them still connecting, and each one's outcome after it under 'mcpLate:<name>' (connected), 'mcpLate!:'
 * (failed, or anything but connected) or 'mcpLate?:' (still connecting: 0 while not known, the watch's length when it gave
 * up), in milliseconds after the message ("MCP servers not waited for, still connecting as the message went in: maya
 * connected 3.04 s after it"); undefined when there were none. */
export function mcpLateWords(t: SendTiming): string | undefined {
  if (typeof t.mcpLeft !== 'number') return undefined;
  const late = new Map<string, { how: string; ms: number }>();
  for (const [k, v] of Object.entries(t)) {
    const m = /^mcpLate([!?]?):(.+)$/.exec(k);
    if (!m || typeof v !== 'number') continue;
    // a known outcome stands over the 'still connecting' mark it replaced
    if (m[1] === '?' && late.has(m[2]!)) continue;
    late.set(m[2]!, { how: m[1]!, ms: v });
  }
  const words = [...late].slice(0, MCP_WAIT_NAMED).map(([name, x]) => (x.how === '' ? `${name} connected ${seconds(x.ms)} after it` : x.how === '!' ? `${name} failed ${seconds(x.ms)} after it` : x.ms ? `${name} still connecting ${seconds(x.ms)} after it` : `${name} not seen to connect before the turn ended`));
  return `MCP servers not waited for, still connecting as the message went in${words.length ? `: ${words.join(', ')}` : ''}`;
}
