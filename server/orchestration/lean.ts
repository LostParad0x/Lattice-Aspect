import { createHash } from 'node:crypto';
import type { RoomTold } from '../../shared/rooms.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { localRuntimeOf } from '../../shared/local-runtimes.js';

/**
 * Lean deliveries (2026-11-13; the owner: "Users cannot be burning more usage using Agentic OS than they would using the
 * CLI or native desktop apps", and to this package: "Yes, build it"). Each team delivery used to carry the whole team
 * brief and the whole protocol again, and each one stays in the agent's own history, so twenty deliveries held twenty
 * copies. What an agent has already been told is not told again; what changed is.
 *
 * - The first delivery in a conversation carries the brief and the rules in full, as before.
 * - A later one carries what changed in the brief since that agent's last delivery, part by part (the objective, the
 *   folders and the Orchestrator line whole when they change; the roster, tasks, decisions, selected context and file
 *   changes item by item), and one short line that the rules given earlier still apply.
 * - The whole of both comes again whenever the agent can no longer be assumed to hold them (stillHeld): another managed
 *   conversation or native session, a compaction its runtime reported (Claude, Codex) or turns Agentic OS left out to
 *   fit the model's window (Local · Strata), a hand-over to another front end since, other rules (a role change), and,
 *   as the safe fallback for what the app cannot see, every FULL_EVERY deliveries.
 * - An agent with Agentic OS's tools can read both whole at any time (the team_brief tool).
 *
 * What each participant was told is kept in the room's own state (RoomParticipant.told), written only when a delivery
 * that carried it reached its runtime, so a restart neither repeats everything nor assumes what was never delivered.
 * Nothing here decides who is delivered to, when, or what the room messages say: only how much of the brief and rules
 * a delivery repeats.
 */

/**
 * The fallback (lean.ts): the brief and rules in full again after this many deliveries that carried only changes. A
 * runtime whose shortening of its own history the app sees (Claude's and Codex's compaction reports, the turns Strata's
 * window fitting leaves out) is told again at each, and every 16th delivery as a guard against a report the app missed.
 * One whose history the app cannot see (Gemini, Grok, Local · Hermes keep their own and say nothing when they
 * shorten it) every 8th: at most seven deliveries ever rest on a history the app cannot vouch for, and a run of twenty
 * deliveries pays for three full briefs instead of twenty.
 */
export const FULL_EVERY = { seen: 16, unseen: 8 } as const;

/** Whether the app is told when this runtime shortens its own history (lean.ts). */
export function historySeen(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime'>>): boolean {
  return provider === 'claude' || provider === 'codex' || (provider === 'local' && localRuntimeOf(config) !== 'hermes');
}

export const leanHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** One part of the team brief: a block said whole (`text`), or a list said item by item (`items`). */
export interface BriefPart {
  key: string;
  /** A block: its lines, said whole when it changes. */
  text?: string;
  /** A list: its heading in the full brief, its items, and a line after them (what the full brief leaves out). */
  header?: string; items?: Array<{ id: string; label: string; text: string }>; tail?: string;
  /** A list whose items come and go as a window (the latest file changes): an item that left it is not news. */
  window?: boolean;
  /** Said in a full brief only: the agent's own words back to it (an Orchestrator's last report, which it filed itself in
   * its own conversation), never repeated as a change. */
  fullOnly?: boolean;
}

/** What a full brief told, part by part; the parts that did not fit (the brief's own cap) are not counted as told. */
export function renderFull(parts: BriefPart[], cap: number): { text: string; parts: Record<string, string>; items: Record<string, Record<string, string>> } {
  const segments: Array<{ text: string; part?: string; item?: { list: string; id: string; label: string } }> = [];
  for (const p of parts) {
    if (p.text !== undefined) { segments.push({ text: p.text, part: p.key }); continue; }
    if (!p.items?.length) continue;
    if (p.header) segments.push({ text: p.header });
    for (const i of p.items) segments.push({ text: i.text, item: { list: p.key, id: i.id, label: i.label } });
    if (p.tail) segments.push({ text: p.tail });
  }
  let text = segments.map((s) => s.text).join('\n');
  let kept = text.length;
  if (text.length > cap) {
    const head = text.slice(0, cap); kept = head.lastIndexOf('\n');
    text = `${head.slice(0, kept)}\n[… ${text.length - kept} more characters of the brief omitted to fit]`;
  }
  const told: Record<string, string> = {}, items: Record<string, Record<string, string>> = {};
  let at = 0;
  for (const s of segments) {
    const end = at + s.text.length;
    if (end <= kept) {
      if (s.part) told[s.part] = leanHash(s.text);
      if (s.item) (items[s.item.list] ??= {})[s.item.id] = `${leanHash(s.text)} ${s.item.label}`;
    }
    at = end + 1;
  }
  return { text, parts: told, items };
}

/** Words for something the agent was told of that is no longer in the brief, or undefined to say nothing of it. */
export type Gone = (list: string, id: string, label: string) => string | undefined;

const CHANGED: Record<string, string> = {
  roster: 'Teammates that changed (as the team is now):',
  tasks: 'Tasks that changed (as the board shows them now):',
  decisions: 'Decisions that changed:',
  context: 'Selected context that changed (read the files yourself with your own tools):',
  changes: 'Recent file changes since then (repository evidence and teammate reports):',
};
const GONE_PART: Record<string, string> = { lead: 'Orchestrator: the team has none now.' };

/**
 * What changed in the brief since the agent was told it: each block that changed, whole; each list's new and changed
 * items, and the ones that left it (in the words `gone` gives). `next` is what the agent holds once this reaches it.
 */
export function renderChanges(parts: BriefPart[], told: RoomTold, gone: Gone, cap: number): { lines: string[]; parts: Record<string, string>; items: Record<string, Record<string, string>> } {
  const lines: string[] = [], nextParts: Record<string, string> = { ...told.parts }, nextItems: Record<string, Record<string, string>> = {};
  for (const [list, map] of Object.entries(told.items ?? {})) nextItems[list] = { ...map };
  const seen = new Set<string>();
  let used = 0, full = false;
  const add = (block: string[]): boolean => {
    const size = block.reduce((n, l) => n + l.length + 1, 0);
    if (full || used + size > cap) { full = true; return false; }
    lines.push(...block); used += size; return true;
  };
  for (const p of parts) {
    seen.add(p.key);
    if (p.fullOnly) continue;
    if (p.text !== undefined) {
      const h = leanHash(p.text);
      if (told.parts[p.key] !== h && add([p.text])) nextParts[p.key] = h;
      continue;
    }
    const before = told.items?.[p.key] ?? {}, now = new Map((p.items ?? []).map((i) => [i.id, i]));
    const block: string[] = [], taken: Array<() => void> = [];
    for (const i of p.items ?? []) {
      const h = leanHash(i.text), was = before[i.id];
      if (was?.split(' ')[0] === h) continue;
      block.push(was === undefined && !p.window ? `${i.text} (new since)` : i.text);
      taken.push(() => { (nextItems[p.key] ??= {})[i.id] = `${h} ${i.label}`; });
    }
    for (const [id, value] of Object.entries(before)) {
      if (now.has(id)) continue;
      const label = value.slice(value.indexOf(' ') + 1);
      const words = p.window ? undefined : gone(p.key, id, label);
      if (words) block.push(`- ${words}`);
      taken.push(() => { delete nextItems[p.key]?.[id]; });
    }
    if (!block.length) { for (const t of taken) t(); continue; }
    if (add([CHANGED[p.key] ?? `${p.key}:`, ...block])) for (const t of taken) t();
  }
  // a block the agent was told of that the brief no longer has (the team's Orchestrator was removed)
  for (const key of Object.keys(told.parts)) {
    if (seen.has(key) || parts.some((p) => p.key === key)) continue;
    const words = GONE_PART[key];
    if (!words || add([words])) delete nextParts[key];
  }
  // a list that is empty now (every task cancelled): its items left it
  for (const list of Object.keys(told.items ?? {})) {
    if (seen.has(list)) continue;
    const block = Object.entries(told.items[list]!).map(([id, value]) => gone(list, id, value.slice(value.indexOf(' ') + 1))).filter((w): w is string => !!w).map((w) => `- ${w}`);
    if (!block.length || add([CHANGED[list] ?? `${list}:`, ...block])) delete nextItems[list];
  }
  if (full) lines.push('[… more changes than fit here; the rest come in your next delivery]');
  return { lines, parts: nextParts, items: nextItems };
}

/**
 * Whether the conversation can still be assumed to hold the brief and rules it was told (lean.ts), and if not, why.
 * `mark`: the latest time the app knows its runtime shortened its history or another front end held it.
 */
export function stillHeld(told: RoomTold | undefined, now: { sessionId: string; nativeId?: string; mark?: string; rules: string; seen: boolean }): { held: true } | { held: false; why: string } {
  if (!told) return { held: false, why: 'first' };
  if (told.sessionId !== now.sessionId) return { held: false, why: 'another conversation' };
  if (told.nativeId && now.nativeId && told.nativeId !== now.nativeId) return { held: false, why: 'a new native session' };
  if (now.mark && now.mark > told.at) return { held: false, why: 'its history was shortened or handed over' };
  if (told.rules !== now.rules) return { held: false, why: 'other rules' };
  if (told.since + 1 >= (now.seen ? FULL_EVERY.seen : FULL_EVERY.unseen)) return { held: false, why: 'the refresh' };
  return { held: true };
}

/** The line a delivery that carries only changes ends its rules with (lean.ts). */
export function rulesLine(orchestrator: boolean, tools: boolean, seen: boolean): string {
  const rules = orchestrator
    ? 'Orchestrator protocol (from Lattice Aspect): as given in full earlier in this conversation, unchanged: act through your tools, start with team_status, end each turn with report.'
    : 'Team protocol (from Lattice Aspect): as given in full earlier in this conversation, unchanged: report on a task you own with one agentic-os-actions block at the end of your reply.';
  return `${rules} ${tools ? 'team_brief gives the whole brief and protocol as they are now.' : `Both come again in full within ${seen ? FULL_EVERY.seen : FULL_EVERY.unseen} deliveries.`}`;
}
