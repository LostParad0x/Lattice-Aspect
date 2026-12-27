import { ACTION_FENCE, extractActions } from '@shared/teams';
import { NO_REPLY, NO_REPLY_RE, parseRoomDelivery, USER_REQUEST } from '@shared/rooms';
import { WATCHER_LABEL_RE } from '@shared/watchers';
import { toolKind, type Row } from './steps';

/**
 * What a chat shows of its transcript (the owner, 2026-12-23): what was said and what was done. What the app and an agent say to each other to run the team (the instructions
 * around a delivered message, a reply that only passes, the actions block a teammate reports a task with) is kept in the
 * record and in Runtime activity, and is not part of the conversation. Pure, so the rules are tested without the panels.
 */

/** A message the team or a shared conversation sent this agent, as the person reads it. from: whoever wrote it, when it was
 * not the person. assignment: the task it hands over ("Task T1"). Undefined: the text is not such a message. */
export interface Delivered { text: string; from?: string; assignment?: string }

const lastLine = (lines: string[], is: (l: string) => boolean): number => { for (let i = lines.length - 1; i >= 0; i--) if (is(lines[i]!)) return i; return -1; };
/** The quoted lines ("> …") right after line at. */
function quotedAfter(lines: string[], at: number): string {
  const said: string[] = [];
  for (const l of lines.slice(at + 1)) { if (!l.startsWith('>')) break; said.push(l.replace(/^> ?/, '')); }
  return said.join('\n');
}
/** The person's own message, or one the app labels for the agent: Aura's or Nova's through the MCP gateway, the Watcher's. */
function signed(text: string): Delivered {
  const via = /^\[([^\]\n]{1,80}), via MCP\] /.exec(text);
  if (via) return { from: via[1]!, text: text.slice(via[0].length) };
  const watch = WATCHER_LABEL_RE.exec(text);
  return watch ? { from: 'Watcher', text: text.slice(watch[0].length) } : { text };
}
/** The lines the app adds to a task for the agent alone (server/orchestration/teams.ts assignmentText): where to work, how to report. */
const FOR_THE_AGENT = [/^Work in your own worktree .* do not edit the project folder directly\.$/, /^This is assignment round \d+ of T\d+\.$/, /^When you finish, end your reply with the agentic-os-actions block for /];
/** A task as it was written: its title, its details and what it must meet. */
export const briefOf = (text: string): string => text.split('\n').filter((l) => !FOR_THE_AGENT.some((re) => re.test(l))).join('\n').trimEnd();
const OUTSIDE_EVENT = 'External event data from the Watcher.';

/** What a delivery carries (server/orchestration/rooms.ts compose), without the brief, the quotes and the instructions around it. */
export function deliveredMessage(text: string): Delivered | undefined {
  const room = parseRoomDelivery(text), lines = text.split('\n');
  if (!room) {
    const at = /^\[Lattice Aspect (?:shared room|team) /.test(text) ? lastLine(lines, (l) => l.startsWith(OUTSIDE_EVENT)) : -1;
    return at < 0 ? undefined : { from: 'Watcher', text: quotedAfter(lines, at) };
  }
  if (room.assignment) {
    const label = room.assignment, task = /^task (T\d+)/.exec(label)?.[1];
    return task || label.startsWith('task ') ? { assignment: task ? `Task ${task}` : 'Task', text: briefOf(room.request) } : { from: label.includes('Orchestrator') ? 'Orchestrator' : 'Lattice Aspect', text: room.request };
  }
  if (!room.open) return signed(room.request);
  const peer = /^room message (\d+) above, from (.+?), went to everyone in this conversation/.exec(room.request);
  if (peer) {
    const at = lastLine(lines, (l) => l.startsWith(`--- room message ${peer[1]} · `) && l.endsWith(' ---'));
    return { from: peer[2]!, text: at < 0 ? '' : agentProse(quotedAfter(lines, at)).text };
  }
  // the person's message to everyone: theirs ends where the app's note on answering it begins
  const marker = `\n${USER_REQUEST}\n`, at = text.lastIndexOf(marker);
  if (at < 0) return undefined;
  return signed(text.slice(at + marker.length, text.length - room.request.length).replace(/\n+Open floor \(from [^)\n]+\): $/, ''));
}

/** One action a teammate reported, in a few words: the task board and the reply beside it hold the rest. */
export function actionWords(a: { action: string; [k: string]: unknown }): string | undefined {
  const s = (k: string) => typeof a[k] === 'string' ? a[k] as string : '';
  const to = s('to') ? `@${s('to').replace(/^@/, '')}` : '';
  switch (a.action) {
    case 'complete': return `Reported ${s('task')} as done`;
    case 'blocked': return `Blocked on ${s('task')}: ${s('reason')}`;
    case 'request_review': return `Asked ${to} to review ${s('task')}`;
    case 'request_changes': return `Asked${to ? ` ${to}` : ''} for changes to ${s('task')}`;
    case 'handoff': return `Handed ${s('task')} to ${to}`;
    case 'propose_task': return `Proposed a task: ${s('title')}`;
    default: return undefined;
  }
}

const FENCE_OPEN = new RegExp(`(?:^|\\n)\`\`\`\\s*${ACTION_FENCE}\\b[\\s\\S]*$`);
/** An agent's text as the chat shows it: its words, and what it reported with them. A block still being written is held back. */
export function agentProse(text: string): { text: string; actions: string[] } {
  const found = extractActions(text);
  const actions = found.items.map((a) => (a && typeof a === 'object' && typeof (a as { action?: unknown }).action === 'string' ? actionWords(a as { action: string }) : undefined)).filter((w): w is string => !!w);
  // a report the team could not read either is said, never an empty message
  if (found.error && !actions.length) actions.push('Its report to the team couldn’t be read');
  return { text: (found.found ? found.prose : text).replace(FENCE_OPEN, '').trimEnd(), actions };
}

export const isPass = (text: string): boolean => NO_REPLY_RE.test(text.trim());
/** The same words while they are still arriving, so they never flash past. */
const passing = (text: string): boolean => { const t = text.trim().toLowerCase(); return t.length > 0 && NO_REPLY.startsWith(t); };

/** Whether the person typed this message in this chat; kept by row, since a stream asks about the same rows many times. */
const typed = new WeakMap<object, boolean>();
function isTypedHere(r: Row & { text: string }): boolean {
  let is = typed.get(r);
  if (is === undefined) typed.set(r, (is = !deliveredMessage(r.text)));
  return is;
}
/**
 * The rows without the turns in which the agent read a teammate's message and had nothing to add: the message, what it
 * looked at and its "(no reply)" go together. As the team counts it (server/orchestration/rooms.ts), a turn passed only when
 * that is all it said. One that said anything else stays, and so does one that changed a file, ran a command or had a step
 * fail, and every message the person typed in this chat, with whatever came of it.
 */
export function chatRows(rows: readonly Row[]): Row[] {
  const passed = new Set<string>(), changed = new Set<string>(), typedHere = new Set<string>();
  const words = (text: string) => !!text.trim() && !isPass(text) && !passing(text);
  for (const r of rows) {
    if (!r.actionId) continue;
    if ('steps' in r) { if (r.steps.some((s) => s.failed || s.work?.edits?.length || ['edit', 'command'].includes(toolKind(s))) || r.notes?.some((n) => words(n.text))) changed.add(r.actionId); }
    else if (r.kind === 'text') { if (isPass(r.text)) passed.add(r.actionId); else if (words(r.text)) changed.add(r.actionId); }
    else if (r.kind === 'user' && isTypedHere(r)) typedHere.add(r.actionId);
  }
  return rows.filter((r) => r.actionId && typedHere.has(r.actionId) ? true : !('steps' in r) && r.kind === 'text' && (isPass(r.text) || passing(r.text)) ? false
    : !(r.actionId && passed.has(r.actionId) && !changed.has(r.actionId) && ('steps' in r || r.kind === 'text' || r.kind === 'user')));
}
