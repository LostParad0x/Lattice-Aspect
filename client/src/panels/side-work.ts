import type { ActivityEvent } from '@shared/activity';
import type { AgentPlan, PlanStepStatus } from '@shared/plan';
import { runFiles, sumChanges, type ChangeCount } from '../agents/work';
import { rowParts, type Step } from '../agents/steps';

/**
 * The side panel, tasks and sources (2026-12-01, slice 3 of the agent-work experience; adapted from Beautiful UI's harness
 * side pane, its TaskRows and its ContextCards, MIT, Copyright (c) 2026 Shane Levine, THIRD_PARTY_NOTICES.md): the layout
 * follows the work. When the conversation panel is wide enough for the reading column and the side panel together, the
 * agent's plan and the files its conversation read and changed sit in a panel at the thread's right, and that panel opens
 * by itself, once, when the work first calls for it. Pure: what the panel may show and when it may open; the drawing is
 * WorkSide.tsx and ConversationTabs.tsx, the look side-panel.css. Nothing here sends, starts or grants anything.
 */

/** The reading column (turn.css .tp-column, 720px) with the transcript's and the dock's 18px gutters on each side. */
export const READING_W = 720 + 2 * 18;
/** The side panel (their harness's 360px pane) and the 8px it keeps from the panel's right edge. */
export const SIDE_W = 360;
export const SIDE_TRACK = SIDE_W + 8;
/** The narrowest conversation panel that holds both without narrowing the reading column: 1124px. From here up the thread
 * is exactly as it is without the side panel. */
export const SIDE_FULL = READING_W + SIDE_TRACK;
/** The narrowest reading column beside the side panel (the owner, 2026-12-01): 560px, with its gutters
 * 596px. Between SIDE_MIN and SIDE_FULL the column narrows fluidly (turn.css .tp-column is width 100% up to 720px, and the
 * floating dock follows it); the side panel keeps its 360px. */
export const READING_MIN = 560;
export const READING_MIN_W = READING_MIN + 2 * 18;
/** The narrowest conversation panel that shows the side panel: 596 + 368 = 964px (three panels side by side on a 3440px
 * screen give a conversation of about 1063px). */
export const SIDE_MIN = READING_MIN_W + SIDE_TRACK;
/** The reading column beside the side panel at a panel this wide (pure): 720 from SIDE_FULL up, less below, never under 560. */
export const readingColumn = (width: number): number => Math.max(READING_MIN, Math.min(720, width - SIDE_TRACK - 2 * 18));

/** Whether a conversation panel this wide (its .fr-convo, in CSS pixels) shows the side panel. */
export const sideFits = (width: number): boolean => Number.isFinite(width) && width >= SIDE_MIN;

/** The person's choice for a conversation, kept with its panel; undefined until either the work or the person opened it. */
export type SideState = 'open' | 'closed';
export type SideSection = 'tasks' | 'sources';

/** What the conversation held when it was first read: undefined for a part not read yet. */
export interface WorkBase { plan?: boolean; sources?: boolean }
/** What it holds now: undefined for a part not read (yet, or at all). planFresh, sourcesFresh: that part's newest record
 * is from after the conversation was shown (isFresh), so it is new work even when the first reading already holds it. */
export interface WorkNow { plan?: boolean; sources?: number; planFresh?: boolean; sourcesFresh?: boolean }

/** How long before the conversation was shown a record still counts as new: the polls (plans every 5s, the feed every 3 to
 * 8s, the conversation's snapshot) answer in any order, so a plan written just before or as the panel mounted is the
 * turn's new work, not something it already held. */
export const FRESH_MS = 15_000;
/** Whether a record's time is at or after the conversation was shown, less FRESH_MS (pure). An unreadable time is not. */
export function isFresh(at: string | undefined, shownAt: number): boolean {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t >= shownAt - FRESH_MS;
}

/**
 * The work's news since the conversation was first read (pure): a part's first reading only sets its baseline, so a plan
 * or sources that were already there when the panel opened never open the side panel; a plan where the first reading had
 * none opens it at Tasks, and sources where the first reading had none at Sources (the plan wins when both arrive in the
 * same reading). A first reading whose part was recorded after the conversation was shown (fresh) also opens it: the
 * polls arrive in any order. Each fires once: after it the baseline holds it.
 */
export function workNews(base: WorkBase, now: WorkNow): { base: WorkBase; open?: SideSection } {
  const next: WorkBase = { ...base };
  let open: SideSection | undefined;
  if (now.plan !== undefined) {
    if (next.plan === undefined) { next.plan = now.plan; if (now.plan && now.planFresh) open = 'tasks'; }
    else if (!next.plan && now.plan) { next.plan = true; open = 'tasks'; }
  }
  if (now.sources !== undefined) {
    const has = now.sources > 0;
    if (next.sources === undefined) { next.sources = has; if (has && now.sourcesFresh) open ??= 'sources'; }
    else if (!next.sources && has) { next.sources = true; open ??= 'sources'; }
  }
  return { base: next, open };
}

/**
 * What the work's news does (pure). 'open': the side panel opens. 'defer': the person is typing in the conversation, so it
 * stays shut and the conversation's header offers it instead. 'none': it is open already, the panel is too narrow for it
 * (the tabs work as before) or the person closed it for this conversation.
 */
export function autoOpen(o: { stored: SideState | undefined; fits: boolean; typing: boolean; open: boolean }): 'open' | 'defer' | 'none' {
  if (o.open || !o.fits || o.stored === 'closed') return 'none';
  return o.typing ? 'defer' : 'open';
}

/**
 * The side panel's whole state for one conversation, stepped by events (pure; ConversationTabs holds it with useReducer).
 * own: the choice made in this mount, which wins at once over the host's kept choice (the host is told, and keeps it so a
 * reopened panel restores it). section and goto: the section last asked for (by the person, or the work's first news) and a
 * count that grows each time, so the panel scrolls to it; the header names what is in view, never this. unseen: sections
 * whose news came while the panel was open, marked with a quiet dot until the person reaches them; the panel is neither
 * retitled nor scrolled for them.
 * offer: the header's quiet "Tasks · 3" when the work's news came while the person typed. pointer: the line under a turn.
 */
export interface SideModel { base: WorkBase; own?: SideState; section: SideSection; goto: number; unseen: SideSection[]; offer?: { section: SideSection; count: number }; pointer?: { section: SideSection; at: number; label: string }; shownAt: number }
export type SideEvent =
  /** A reading of the plans or the feed: what the work holds now, the plan's step count, and the panel's state as it is. */
  | { type: 'reading'; now: WorkNow; planSteps: number; stored: SideState | undefined; wide: boolean; typing: boolean; at: number }
  /** The person asked for a section (a tab, the offer, the pointer). Only in a wide panel; narrower the tab itself shows. */
  | { type: 'show'; section: SideSection }
  | { type: 'close' }
  /** The person reached a section in the side panel (it came into view): its dot goes. */
  | { type: 'seen'; section: SideSection }
  /** Another conversation in the same tabs (a team panel showing another room). */
  | { type: 'reset'; at: number };

export const sideInit = (at: number): SideModel => ({ base: {}, section: 'tasks', goto: 0, unseen: [], shownAt: at });

export function sideStep(m: SideModel, e: SideEvent): SideModel {
  switch (e.type) {
    case 'reset': return sideInit(e.at);
    case 'close': return { ...m, own: 'closed', offer: undefined };
    case 'seen': return m.unseen.includes(e.section) ? { ...m, unseen: m.unseen.filter((s) => s !== e.section) } : m;
    case 'show': return { ...m, own: 'open', section: e.section, offer: undefined, goto: m.goto + 1, unseen: m.unseen.filter((s) => s !== e.section) };
    case 'reading': {
      const news = workNews(m.base, e.now);
      if (!news.open) return news.base === m.base || sameBase(news.base, m.base) ? m : { ...m, base: news.base };
      const stored = m.own ?? e.stored, open = e.wide && stored === 'open';
      const count = news.open === 'tasks' ? e.planSteps : e.now.sources ?? 0;
      const pointer = { section: news.open, at: e.at, label: pointerWords(news.open, count) };
      const act = autoOpen({ stored, fits: e.wide, typing: e.typing, open });
      if (act === 'open') return { ...m, base: news.base, own: 'open', section: news.open, goto: m.goto + 1, offer: undefined, pointer };
      if (act === 'defer') return { ...m, base: news.base, offer: { section: news.open, count } };
      // already open: the work went into it, the turn says so, and its section is marked until the person reaches it; the
      // panel keeps its title and its place
      // too narrow for the panel when the work came (2026-12-01, a real Gemini turn ran in a panel beside another, 833px wide):
      // nothing opens, but the turn keeps its pointer, shown once the panel is wide enough (sidePointer), so a conversation
      // widened afterwards says where its sources are as every other does
      return open ? { ...m, base: news.base, pointer, unseen: m.unseen.includes(news.open) ? m.unseen : [...m.unseen, news.open] } : !e.wide ? { ...m, base: news.base, pointer } : { ...m, base: news.base };
    }
  }
}
const sameBase = (a: WorkBase, b: WorkBase) => a.plan === b.plan && a.sources === b.sources;

/** The choice in force: this mount's, else the host's kept one. */
export const sideStored = (m: SideModel, hostSide: SideState | undefined): SideState | undefined => m.own ?? hostSide;
/** Whether the side panel shows: a wide panel and an open choice. */
export const sideShown = (m: SideModel, hostSide: SideState | undefined, wide: boolean): boolean => wide && sideStored(m, hostSide) === 'open';
/** The pointer under a turn, only where a side panel can show (a wide panel, where pressing it opens the panel). */
export const sidePointer = (m: SideModel, wide: boolean): SideModel['pointer'] => (wide ? m.pointer : undefined);

/** Whether focus is in a place where the person types, inside the conversation. */
export function isTyping(active: Element | null | undefined, root: Element | null | undefined): boolean {
  if (!active || !root || !root.contains(active)) return false;
  const tag = active.tagName.toLowerCase();
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    const type = (active.getAttribute('type') ?? 'text').toLowerCase();
    return ['text', 'search', 'url', 'email', 'number', 'password', 'tel', ''].includes(type);
  }
  return (active as HTMLElement).isContentEditable === true;
}

/** How a capsule marks its step: a check disc, the live ring, a waiting ring, or the danger mark. */
export type CapsuleMark = 'done' | 'live' | 'waiting' | 'failed';
export type PillTone = 'ok' | 'accent' | 'neutral' | 'warn' | 'danger';
export interface Capsule { key: string; n: number; text: string; mark: CapsuleMark; word: string; tone: PillTone }

/** A plan step's mark and the app's words for its state. A plan records three states, so no step is ever marked failed. */
export const STEP_MARK: Record<PlanStepStatus, { mark: CapsuleMark; word: string; tone: PillTone }> = {
  completed: { mark: 'done', word: 'Done', tone: 'ok' },
  in_progress: { mark: 'live', word: 'In progress', tone: 'accent' },
  pending: { mark: 'waiting', word: 'To do', tone: 'neutral' },
};

/**
 * An agent's plan as capsules (pure): one per step in its order, keyed by position so a plan written again updates in
 * place, numbered from 1, with the step's text as recorded and nothing the plan does not hold (no figure, no sub-steps).
 */
export function planCapsules(plan: AgentPlan): Capsule[] {
  return plan.steps.map((s, i) => ({ key: String(i), n: i + 1, text: s.text, ...STEP_MARK[s.status] }));
}

/** The plan's count line: "1 of 3 done". */
export const planCount = (plan: AgentPlan): string => `${plan.steps.filter((s) => s.status === 'completed').length} of ${plan.steps.length} done`;

/** One file the conversation's agents read or changed, as Live Activity recorded it (the Sources tab's rows, one per file).
 * changed and edits: completed changes only; proposed: changes asked for that have no result yet. */
export interface Source { key: string; event?: ActivityEvent; label: string; dir: string; changed: boolean; reads: number; edits: number; proposed: number; at: string; lines?: { add: number; del: number };
  /** The file's whole path, and the project it is in when the record names one (a source chip opens it in the Editor). */
  path: string; projectId?: string }

/** An edit Live Activity holds as proposed and not yet answered: the call is recorded (or running) and its change is
 * pending, so nothing says yet whether it will be applied (an approval it waits on, or a tool still running). */
const proposedOnly = (e: ActivityEvent): boolean => e.change?.applied === 'pending' && (e.status === 'requested' || e.status === 'running');

/**
 * Files only, one each (pure; the Sources tab's reading since 2026-10-30): changed only by a change that completed (the
 * provider confirmed it applied: the one rule for counts, work.ts sumChanges, after the second real turn of 2026-12-01
 * counted an edit still waiting for its approval as "changed 1×"), with how often it was read and changed and how many
 * changes are proposed and not answered yet, newest first, changed ones before the others, at most 80. Lines added and
 * removed only when every completed change to the file recorded them (Live Activity counts them from the provider's own
 * record of the applied change). An event is counted once, at its newest revision: a proposed edit and its completion are
 * the same event (normalize.ts merges a result into its call), so a feed holding both revisions does not count it twice.
 */
export function collectSources(events: readonly ActivityEvent[]): Source[] {
  const newest = new Map<string, ActivityEvent>();
  for (const e of events) { const was = newest.get(e.id); if (!was || e.rev > was.rev || (e.rev === was.rev && (e.updatedAt ?? '') >= (was.updatedAt ?? ''))) newest.set(e.id, e); }
  const by = new Map<string, Source>(), changes = new Map<string, ChangeCount[]>();
  for (const e of newest.values()) {
    if (e.target.kind !== 'file' || !e.target.path || (e.category !== 'read' && e.category !== 'edit')) continue;
    const key = e.target.path.toLowerCase();
    const rel = (e.target.rel ?? e.target.path).replace(/\\/g, '/');
    const at = rel.lastIndexOf('/');
    const s: Source = by.get(key) ?? { key, event: e, path: e.target.path, ...(e.target.projectId ? { projectId: e.target.projectId } : {}), label: rel.slice(at + 1), dir: at > 0 ? rel.slice(0, at) : '', changed: false, reads: 0, edits: 0, proposed: 0, at: e.at };
    if (e.category === 'edit') {
      // the one rule for counts (work.ts sumChanges): only a change the provider confirmed applied counts
      const completed = e.change?.applied === 'confirmed';
      if (completed) { s.changed = true; s.edits++; } else if (proposedOnly(e)) s.proposed++;
      const l = e.change?.lines, list = changes.get(key) ?? [];
      list.push({ completed, ...(l ? { added: l.add, removed: l.del } : {}) });
      changes.set(key, list);
    } else s.reads++;
    if (e.at > s.at) { s.at = e.at; s.event = e; }
    by.set(key, s);
  }
  for (const [key, list] of changes) {
    const s = by.get(key)!, sum = sumChanges(list);
    if (sum.added !== undefined && sum.removed !== undefined) s.lines = { add: sum.added, del: sum.removed };
  }
  return [...by.values()].sort((a, b) => Number(b.changed) - Number(a.changed) || b.at.localeCompare(a.at)).slice(0, 80);
}

/**
 * A managed conversation's sources from its own transcript (2026-12-01, after a Gemini turn's Sources said 0 though it read
 * two files and changed two, and a Hermes turn's said "read 1×" only for the files it changed): the same reader table as its
 * rows (agents/work.ts), so a file a row reads or changes is a source on every runtime alike. Reads: each completed read of a
 * file (a row of kind read whose target is a path, a skill aside). Changes: the files its rows changed by the one rule for
 * counts (work.ts runFiles, sumChanges), with their lines when every change recorded them. cwd: the folder a file's folder is
 * shown from. Newest first, changed ones before the others, at most 80. Pure.
 */
export function transcriptSources(steps: readonly Step[], cwd?: string, projectId?: string): Source[] {
  const by = new Map<string, Source>();
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const root = cwd ? norm(cwd).replace(/\/+$/, '') : undefined;
  const entry = (p: string, at: string): Source => {
    const key = norm(p), had = by.get(key);
    if (had) { if (at > had.at) had.at = at; return had; }
    const rel = root && key.startsWith(`${root}/`) ? p.replace(/\\/g, '/').slice(root.length + 1) : p.replace(/\\/g, '/');
    const cut = rel.lastIndexOf('/');
    const s: Source = { key, path: p, ...(projectId ? { projectId } : {}), label: rel.slice(cut + 1), dir: cut > 0 ? rel.slice(0, cut) : '', changed: false, reads: 0, edits: 0, proposed: 0, at };
    by.set(key, s);
    return s;
  };
  for (const s of steps) {
    if (!s.done || s.failed) continue;
    const w = s.work ?? {}, { facts } = rowParts(s);
    if (facts.kind === 'read' && !w.skill && w.targetPath && w.target) entry(w.target, w.endedAt ?? '').reads++;
  }
  for (const f of runFiles(steps)) {
    const s = entry(f.path, steps.filter((x) => x.work?.edits?.some((e) => norm(e.path) === norm(f.path))).map((x) => x.work?.endedAt ?? '').sort().at(-1) ?? '');
    s.changed = true; s.edits = f.edits;
    if (f.added !== undefined && f.removed !== undefined) s.lines = { add: f.added, del: f.removed };
  }
  return [...by.values()].sort((a, b) => Number(b.changed) - Number(a.changed) || b.at.localeCompare(a.at)).slice(0, 80);
}

/** What a source card may show (pure): its name, folder, a type badge, how often it was read and changed (completed changes
 * only), a change proposed and not answered yet in quiet words ("1 change proposed", never "changed"), and the lines added
 * and removed only when recorded. Live Activity keeps no excerpt and no size of a file, so a card has neither. */
export interface SourceCard { title: string; dir: string; badge: string; changed: boolean; what: string; lines?: { add: number; del: number } }
export function sourceCard(s: Source): SourceCard {
  const dot = s.label.lastIndexOf('.');
  const ext = dot > 0 ? s.label.slice(dot + 1) : '';
  const badge = ext && /^[a-z0-9]{1,4}$/i.test(ext) ? ext.toUpperCase() : 'FILE';
  const proposed = s.proposed ?? 0;
  const what = [s.edits ? `changed ${s.edits}×` : '', s.reads ? `read ${s.reads}×` : '', proposed ? `${proposed} change${proposed === 1 ? '' : 's'} proposed` : ''].filter(Boolean).join(', ');
  return { title: s.label, dir: s.dir, badge, changed: s.changed, what, ...(s.lines ? { lines: s.lines } : {}) };
}

/**
 * The side panel's sections in its order, as there are any: Tasks, then Sources while Live Activity is on. When the Tasks
 * section holds nothing but its note (the conversation has no plan, and no team board with tasks: tasksEmpty), Sources
 * comes first and the note after it, so the work there is at the top and a block of explanation does not push it down
 * (after the second real turn of 2026-12-01). The header names whichever is at the top.
 */
export const sideSections = (sourcesOn: boolean, tasksEmpty = false): SideSection[] => (sourcesOn ? (tasksEmpty ? ['sources', 'tasks'] : ['tasks', 'sources']) : ['tasks']);
export const SECTION_TITLE: Record<SideSection, string> = { tasks: 'Tasks', sources: 'Sources' };

/**
 * The note in the Tasks section when an agent has written no plan in its conversation (pure). The permission is named only
 * when this conversation's own configuration is known not to hold it: a managed Claude agent whose grants lack "planning"
 * (shared/tools.ts; "Plan and task list" in its permissions). With the grant, for an agent that always keeps a plan (Codex),
 * for a conversation the app has no configuration of (a native one) or while the configuration is still being read, it
 * says only that no plan has been written (after the second real turn of 2026-12-01, which named the permission although
 * it was granted). With the grant, when its latest turn recorded that the Claude Code it ran on offered no tool that
 * writes a task list (noTaskList: shared/tools.ts claudeOffersNoTaskList, from the session's effective policy), it says
 * that plainly instead (2026-12-01: the second real turn's Claude Code offered neither TodoWrite nor the task tools).
 */
export function noPlanWords(config?: { provider: string; grants?: readonly string[]; noTaskList?: boolean }): string {
  const plain = 'It hasn’t written a plan in this conversation.';
  if (config?.provider !== 'claude') return plain;
  if (config.grants?.includes('planning')) return config.noTaskList ? `${plain} The Claude Code it last ran on offers no task-list tool, so it cannot keep one here, although “Plan and task list” is on in its permissions.` : plain;
  return `${plain} Agents keep one when a job has several steps; a managed Claude agent needs “Plan and task list” in its permissions.`;
}

/**
 * The section the side panel's header names (pure). Normally the section at the top of its body (sectionAt). While a
 * section the person or the work asked for (asked: its index and the scroll position it was sent to) is being scrolled to,
 * the header names it at once, before the scroll arrives, so the pointer's "Sources" never opens a panel titled "Tasks";
 * once the body is there (or as near as it can go: maxTop, its scrollHeight less its height) it is settled and the section
 * at the top names the panel again. tops: each section's offset in the body, in its order.
 */
export function sideTitle(o: { tops: readonly number[]; scrollTop: number; maxTop: number; asked?: { at: number; top: number } }): { at: number; settled: boolean } {
  if (o.asked) {
    const target = Math.max(0, Math.min(o.asked.top, o.maxTop));
    if (Math.abs(o.scrollTop - target) > 2) return { at: o.asked.at, settled: false };
  }
  return { at: sectionAt(o.tops, o.scrollTop), settled: true };
}

/** Which section a scrolled side panel is reading (pure): the last whose top is at or above the scroller's top plus a
 * little, else the first. tops: each section's offset in the scroller, in its order. */
export function sectionAt(tops: readonly number[], scrollTop: number, slack = 24): number {
  let at = 0;
  tops.forEach((t, i) => { if (t <= scrollTop + slack) at = i; });
  return at;
}

/** The sections a scrolled side panel shows any of (pure): each whose top is above the body's foot, less a little.
 * tops: each section's offset in the scroller, in its order. */
export function sectionsVisible(tops: readonly number[], scrollTop: number, height: number, slack = 24): number[] {
  return tops.flatMap((t, i) => (t < scrollTop + height - slack ? [i] : []));
}

/** The quiet line under a turn when the side panel opened by itself for it: "Plan in the side panel · 3 steps". */
export function pointerWords(section: SideSection, count: number): string {
  return section === 'tasks' ? `Plan in the side panel · ${count} step${count === 1 ? '' : 's'}` : `Sources in the side panel · ${count} file${count === 1 ? '' : 's'}`;
}

/** The header's quiet offer when the work's news came while the person was typing: "Tasks · 3". */
export const offerWords = (section: SideSection, count: number): string => `${SECTION_TITLE[section]} · ${count}`;
