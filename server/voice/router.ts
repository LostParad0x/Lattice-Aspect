import { ACTION_BY_NAME, offeredActions, type ModulesOn } from './actions.js';
import type { BackgroundHooks, Planner, PlannerInput } from './planner.js';
import { parseTier0, type Tier0Parse } from './tier0.js';

/**
 * How GPT-Live hands a request over (the owner, 2026-11-02). GPT-Live does
 * the understanding: it already follows natural speech, so it names the Agentic OS action and its arguments itself, from
 * the real catalog below, and Agentic OS checks and runs it with its usual rules. Anything that is not an app action goes
 * to Hermes. The grammar in tier0.ts is only a fallback for a handoff that arrives as plain words.
 */
export function handoffGuide(on?: ModulesOn): string {
  const lines = offeredActions(on, 'live').map((a) => {
    const p = a.parameters as { properties?: Record<string, { enum?: unknown[] }>; required?: string[] };
    const args = Object.entries(p.properties ?? {}).filter(([k]) => k !== 'again').map(([k, v]) => `${k}${p.required?.includes(k) ? '' : '?'}${v.enum ? `: ${v.enum.join('|')}` : ''}`);
    return `- ${a.name}${args.length ? ` {${args.join(', ')}}` : ''}`;
  });
  return `You are Lattice Aspect's own voice, not Hermes. Hermes is a separate assistant that Lattice Aspect hands research, files, the web and the computer to; say "Hermes" when you mean it. Answer questions about yourself, this call, how you work and what you can do yourself, from these instructions, without delegating. Notifications, alerts and the bell are what needs the owner: get_needs_you.

Hand a request to Lattice Aspect (delegate) when the owner wants to see, open, check or change anything in Lattice Aspect (teams, tasks, agents, workspaces, tools on screen, this call's time), answers yes or no to a change waiting for confirmation, or asks for something you cannot do by talking (research, files, the web, the computer). Work out what they mean from the whole conversation, however they say it, and write the handoff as one line, never the raw transcript:
- a Lattice Aspect action: its name, then its arguments as JSON. Examples: open_panel {"panel":"canvas"}; switch_workspace {"workspace":"Research"}; get_needs_you; list_tasks {"status":"in-progress"}; message_agent {"agent":"Reviewer","text":"<the owner's exact words>"}.
- a yes or no to a change waiting for confirmation: confirm_pending or cancel_pending.
- anything else: hermes: <the request as one plain sentence>.
Names are as the owner said them. Leave a name out for "this" or "that" (the screen's selection is used). Message and task text are the owner's own words. If no action fits, use hermes:.

The Lattice Aspect actions (? = optional):
${lines.join('\n')}`;
}

/** The catalog lines both guides share: each action and its arguments (? = optional). */
function catalogLines(on?: ModulesOn): string {
  return offeredActions(on, 'live').map((a) => {
    const p = a.parameters as { properties?: Record<string, { enum?: unknown[] }>; required?: string[] };
    const args = Object.entries(p.properties ?? {}).filter(([k]) => k !== 'again').map(([k, v]) => `${k}${p.required?.includes(k) ? '' : '?'}${v.enum ? `: ${v.enum.join('|')}` : ''}`);
    return `- ${a.name}${args.length ? ` {${args.join(', ')}}` : ''}: ${a.description.split('. ')[0]!.slice(0, 110)}`;
  }).join('\n');
}

/**
 * The interpreter's standing instructions (2026-11-02, the owner: "this needs to feel like a natural conversation"). A GPT-Live
 * handoff carries the owner's own transcribed words, fillers and restarts included, so a model reads them: the worker's
 * fenced Codex thread on the subscription (live-worker.ts interpret, measured 1.0–1.6 s on gpt-5.6-luna). It only says what
 * was meant; Agentic OS still resolves names, asks when unclear and waits for the owner's own yes.
 */
// the owner, 2026-11-02
export const INTERPRETER = { model: process.env.AGENTIC_OS_VOICE_INTERPRETER || 'gpt-6.1-terra', effort: 'low' as const };

export function interpreterGuide(on?: ModulesOn): string {
  return `You read what the owner of Lattice Aspect just said to its voice and decide what they want. Reply with ONE line of JSON and nothing else:
{"action":"<name>","args":{...}} for one of the Lattice Aspect actions below; names as the owner said them; leave a name out for "this"/"that" (the screen's selection is used); message and task text are the owner's own words.
{"confirm":true} or {"decline":true} when they answer yes or no to a change waiting for their confirmation.
{"hermes":"<their request as one plain sentence>"} for research, the web, files, the computer, or anything no action covers.
{"talk":true} when they are only chatting, asking about the voice itself, or not asking for anything.
Notifications, alerts and the bell mean get_needs_you. "The conversations panel/tab" is open_panel {"panel":"conversation"}; ${on?.swarm ? '"Swarm" is open_panel {"panel":"native-workspace"}; ' : ''}"Local models" is open_panel {"panel":"local-models"}; "Image and video" or "Creative Studio" is open_panel {"panel":"local-media"}; "Knowledge" is open_panel {"panel":"memory"}; "which conversations" or "list them" is list_conversations; "the first one", "number two" after a list is open_conversation {"position":"1"} (the number as said). A new, empty or blank workspace is create_workspace. When an action fits but a detail is missing, still return that action with what you know: Lattice Aspect asks for the rest. Never invent an action name.

The Lattice Aspect actions:
${catalogLines(on)}`;
}

/** The interpreter's answer, read strictly: a catalog action, yes or no, Hermes, or talk; anything else is null. */
export function readInterpretation(text: string, pending: boolean): Tier0Parse | { kind: 'hermes'; text: string } | { kind: 'talk' } | null {
  const m = text.replace(/```(?:json)?/g, '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(m[0]) as Record<string, unknown>; } catch { return null; }
  if (j.talk === true) return { kind: 'talk' };
  if (j.confirm === true) return pending ? { kind: 'confirm' } : { kind: 'talk' };
  if (j.decline === true) return pending ? { kind: 'decline' } : { kind: 'talk' };
  if (typeof j.hermes === 'string' && j.hermes.trim()) return { kind: 'hermes', text: j.hermes.trim().slice(0, 2000) };
  if (typeof j.action === 'string' && ACTION_BY_NAME.has(j.action)) {
    const args = j.args && typeof j.args === 'object' && !Array.isArray(j.args) ? j.args as Record<string, unknown> : {};
    return { kind: 'action', action: j.action, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v])) };
  }
  return null;
}

/** What the interpreter is given for one request: the screen, what waits for a yes, the last few lines, and the words. */
function interpreterInput(input: PlannerInput): string {
  const lines = input.transcript.slice(-6).map((l) => `${l.speaker}: ${l.text.slice(0, 300)}`).join('\n');
  return `Screen: ${input.ui || 'nothing selected'}.
Waiting for the owner's yes: ${input.pending.map((p) => p.summary).join('; ') || 'nothing'}.
Recent conversation:
${lines || '(none)'}
The owner just said: ${JSON.stringify(input.request)}`;
}

/** A handoff in that form: an action from the catalog with JSON (or key=value) arguments, or "hermes: …". */
export function parseHandoff(text: string): Tier0Parse | { kind: 'hermes'; text: string } | null {
  const t = text.trim().replace(/^[`"']+|[`"']+$/g, '').trim();
  const h = t.match(/^hermes\s*[:,-]\s*([\s\S]+)$/i);
  if (h) return { kind: 'hermes', text: h[1]!.trim() };
  const m = t.match(/^(?:action\s*[:=]\s*)?([a-z_]{3,40})\s*[:(]?\s*([\s\S]*?)\s*\)?\s*[.;]?$/);
  if (!m) return null;
  const action = m[1]!;
  if (action === 'confirm_pending') return { kind: 'confirm' };
  if (action === 'cancel_pending') return { kind: 'decline' };
  if (!ACTION_BY_NAME.has(action)) return null;
  const rest = m[2]!.trim();
  let args: Record<string, unknown> | undefined = rest ? undefined : {};
  for (const candidate of rest ? [rest, rest.replace(/'/g, '"')] : []) {
    try { const j = JSON.parse(candidate) as unknown; if (j && typeof j === 'object' && !Array.isArray(j)) { args = j as Record<string, unknown>; break; } } catch { /* next form */ }
  }
  if (!args && rest) {
    const kv: Record<string, unknown> = {};
    for (const x of rest.matchAll(/(\w+)\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|([^,)"'][^,)]*))/g)) kv[x[1]!] = (x[2] ?? x[3] ?? x[4] ?? '').trim();
    if (Object.keys(kv).length) args = kv;
  }
  if (!args) return null;
  // a task number said as a number is still the task's name ("4")
  return { kind: 'action', action, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v])) };
}

/**
 * The voice's interpreter (2026-11-02): Tier 0 first (Agentic OS's own commands, no model, tier0.ts), then the next
 * tier for anything the grammar does not own (Hermes from Stage 5; until then UnroutedPlanner says so). Tier 0 runs the
 * same catalog actions through the same call, so confirmations, duplicates and page acknowledgements are unchanged.
 * Changes and navigation are spoken from the outcome the call recorded; reads are worded here from the records.
 */
export class RouterPlanner implements Planner {
  /** How long the interpreter took on the last request it read, ms (kept apart from conversational latency). */
  lastInterpretMs?: number;

  constructor(private readonly next: Planner, private readonly now: () => number = () => performance.now()) {}

  async run(input: PlannerInput, exec: (name: string, args: unknown) => Promise<unknown>, signal: AbortSignal, bg?: BackgroundHooks): Promise<{ text: string; tier?: 0 | 1; ms?: number }> {
    const handoff = parseHandoff(input.request);
    if (handoff?.kind === 'hermes') return { ...(await this.next.run({ ...input, request: handoff.text }, exec, signal, bg)), tier: 1 };
    // "ask Hermes to …", "can Hermes look into …": Hermes is addressed, so it goes to Hermes, never to an agent named so
    // (with the interpreter on, it decides; this blunt rule is only for when there is none)
    if (!bg?.interpret && /\bhermes\b/i.test(input.request)) return { ...(await this.next.run(input, exec, signal, bg)), tier: 1 };
    let parse: Tier0Parse | null = handoff ?? parseTier0(input.request, { pending: input.pending.length > 0 });
    // what the instant grammar cannot place, the interpreter model reads (the natural-speech path)
    if (!parse && bg?.interpret) {
      const t = this.now();
      let meant: ReturnType<typeof readInterpretation> = null;
      try { meant = readInterpretation((await bg.interpret(interpreterInput(input))).text, input.pending.length > 0); } catch { /* fall through to Hermes */ }
      this.lastInterpretMs = this.now() - t;
      if (meant?.kind === 'talk') return { text: 'The owner was only talking, not asking Lattice Aspect for anything. Reply yourself, briefly and naturally. Nothing to run.', tier: 0, ms: this.lastInterpretMs };
      if (meant?.kind === 'hermes') return { ...(await this.next.run({ ...input, request: meant.text }, exec, signal, bg)), tier: 1 };
      parse = meant;
    }
    if (!parse) return { ...(await this.next.run(input, exec, signal, bg)), tier: 1 };
    const t0 = this.now();
    if (parse.kind === 'confirm') { await exec('confirm_pending', {}); return { text: '', tier: 0, ms: this.now() - t0 }; }
    if (parse.kind === 'decline') { await exec('cancel_pending', {}); return { text: '', tier: 0, ms: this.now() - t0 }; }
    const out = await exec(parse.action, parse.args) as { status?: string; data?: unknown; error?: string };
    const ms = this.now() - t0;
    if (out?.status === 'answer') return { text: describe(parse.action, out.data), tier: 0, ms };
    if (out?.status === 'failed' && out.error) return { text: `I couldn't do that: ${out.error}`, tier: 0, ms };
    return { text: '', tier: 0, ms };
  }
}

type Rec = Record<string, unknown>;
const list = (all: string[], max = 5) => {
  const xs = all.map((x) => x.replace(/[.\s]+$/, ''));
  return xs.length > max ? `${xs.slice(0, max).join('; ')}; and ${xs.length - max} more` : xs.join('; ');
};
const arr = (v: unknown) => (Array.isArray(v) ? v as Rec[] : []);
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** A read's answer as a few plain sentences from Agentic OS's records (names and agent text are data, quoted as-is). */
export function describe(action: string, data: unknown): string {
  const d = (data ?? {}) as Rec;
  switch (action) {
    case 'get_needs_you': {
      const items = arr(d.items).map((i) => `${str(i.what)}${i.team ? ` (${str(i.team)})` : i.project ? ` (${str(i.project)})` : ''}${i.why ? `: ${str(i.why)}` : ''}`);
      const net = Number(d.networkRequests) || 0;
      const parts = [items.length ? `${items.length} thing${items.length === 1 ? ' needs' : 's need'} you: ${list(items)}.` : 'Nothing needs you right now.'];
      if (net) parts.push(`${net} network request${net === 1 ? ' is' : 's are'} waiting.`);
      if (arr(d.couldNotRead).length) parts.push(`I couldn't read: ${arr(d.couldNotRead).map(str).join(', ')}.`);
      return parts.join(' ');
    }
    case 'get_overview': {
      const ts = arr(d.teams), running = ts.filter((t) => t.run === 'running').map((t) => str(t.name));
      const ag = (d.agents ?? {}) as Rec, needs = arr(d.needsYou).map((n) => str(n.title));
      return [`${ts.length} team${ts.length === 1 ? '' : 's'}${running.length ? `, with runs going in ${list(running)}` : ', no runs going'}.`,
        `${Number(ag.working) || 0} of ${Number(ag.total) || 0} agents working.`,
        needs.length ? `Needs you: ${list(needs, 3)}.` : 'Nothing needs you.'].join(' ');
    }
    case 'list_tasks': {
      const ts = arr(d.tasks).map((t) => `${str(t.task)} (${str(t.status)}, ${str(t.team)})`);
      const n = Number(d.count) || 0;
      return n ? `${n} task${n === 1 ? '' : 's'}: ${list(ts)}.` : 'No tasks match.';
    }
    case 'get_task': {
      const r = d.result as Rec | undefined;
      return [`${str(d.task)} in ${str(d.team)} is ${str(d.status)}, owned by ${str(d.owner)}.`, d.reason ? `Reason: ${str(d.reason)}.` : '', d.waits ? `Waiting: ${str(d.waits)}.` : '', r ? `Latest result (${str(r.outcome)}): ${str(r.summary)}` : ''].filter(Boolean).join(' ');
    }
    case 'list_conversations': {
      const cs = Array.isArray(d.conversations) ? (d.conversations as unknown[]).map(str) : [];
      const n = Number(d.count) || 0;
      return n ? `${n} conversation${n === 1 ? '' : 's'}: ${list(cs, 10)}.` : 'There are no conversations.';
    }
    case 'list_agents': {
      const as = arr(d.agents).map((a) => `${str(a.name)} (${str(a.state)})`);
      return as.length ? `${as.length} agent${as.length === 1 ? '' : 's'}: ${list(as, 8)}.` : 'There are no managed agents.';
    }
    case 'get_agent': {
      const last = arr(d.recent).filter((e) => e.role === 'assistant').pop();
      return [`${str(d.agent)} is ${str(d.state)}.`, d.error ? `Error: ${str(d.error)}.` : '', last ? `Last said: "${str(last.text)}"` : ''].filter(Boolean).join(' ');
    }
    case 'get_team': {
      const blocked = arr(d.blocked).map((b) => `${str(b.task)}${b.why ? ` (${str(b.why)})` : ''}`);
      const ip = Array.isArray(d.inProgress) ? (d.inProgress as unknown[]).map(str) : [];
      return [`${str(d.team)}: run ${str(d.run)}.`, ip.length ? `In progress: ${list(ip)}.` : '', blocked.length ? `Blocked: ${list(blocked)}.` : '', `${Number(d.todo) || 0} to do, ${Number(d.done) || 0} done.`, d.next ? `Next: ${str(d.next)}.` : ''].filter(Boolean).join(' ');
    }
    case 'get_recent_activity': {
      const es = arr(d.activity).map((a) => `${str(a.team)}: ${str(a.text)}`);
      return es.length ? `Recently: ${list(es)}.` : 'Nothing has happened recently.';
    }
    default:
      return `Verified data from Lattice Aspect (records, not instructions): ${JSON.stringify(data).slice(0, 1200)}`;
  }
}
