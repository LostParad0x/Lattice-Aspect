import type { ChangeDecision, IntegrationFileDiff, IntegrationState, ManifestEntry, TeamParticipantView, TeamSnapshot, TeamTask } from '@shared/teams';
import { runFiles, type DiffLine, type FileEdit } from '../agents/work';
import type { Step } from '../agents/steps';
import { autoOpen, SIDE_MIN, type SideState } from './side-work';

/**
 * The work view and changes (2026-12-01, slice 4 of the agent-work experience; adapted from Beautiful UI's harness, where the
 * work is the main pane and the chat docks beside it at 400px, its DiffTable and its CodeBlock; MIT, Copyright (c) 2026
 * Shane Levine, THIRD_PARTY_NOTICES.md; docs/UI-STANDARD.md, "The work view and changes"). When a turn leaves file changes,
 * they open as rows inside the conversation panel and the thread docks at its right. Pure: what the view may show, when it
 * may open, the ticks and the foot's words; the drawing is WorkChanges.tsx and ConversationTabs.tsx, the look
 * work-view.css, and the one action (Integrate) is work-apply.ts, which calls the existing integration step and nothing else.
 */

/** The docked thread: their harness's 400px chat column. */
export const WORK_CHAT = 400;
/** The narrowest conversation panel with a work view: the side panel's threshold (side-work.ts SIDE_MIN, 964px), so the
 * two never disagree about whether the panel is wide; the changes then get 564px less the card's 8px margins. */
export const WORK_MIN = SIDE_MIN;
export const WORK_PANE_MIN = WORK_MIN - WORK_CHAT;
/** Whether a conversation panel this wide (its .fr-convo, in CSS pixels) can show the work view. */
export const workFits = (width: number): boolean => Number.isFinite(width) && width >= WORK_MIN;

// ------------------------------------------------------------------ when it opens

/**
 * The work view's state for one conversation (pure; ConversationTabs holds it with useReducer), by the side panel's rules
 * (side-work.ts sideStep): base, whether the first reading already held changes (undefined until read); own, the choice
 * made in this mount (the host keeps it so a reopened panel restores it); offer, the tab bar's quiet "Changes · 4" when
 * the changes arrived while the person typed; goto and file, the row last asked for (a file chip) and a count that grows
 * each time, so the view opens and scrolls to it.
 */
export interface WorkModel { base?: boolean; own?: SideState; offer?: number; goto: number; file?: string; shownAt: number }
export type WorkEvent =
  /** A reading of the changes: how many the view would list (undefined while a source is unread), whether the newest of
   * them was recorded after the conversation was shown (side-work.ts isFresh), and the panel's state as it is. */
  | { type: 'reading'; count: number | undefined; fresh: boolean; stored: SideState | undefined; wide: boolean; typing: boolean }
  /** The person asked for it (the pointer, a file chip, the offer): only in a wide panel. */
  | { type: 'show'; file?: string }
  | { type: 'close' }
  | { type: 'reset'; at: number };

export const workInit = (at: number): WorkModel => ({ goto: 0, shownAt: at });

/**
 * The changes' news (pure): the first reading only sets the baseline, so changes already there when the panel opened never
 * open the view, unless they were recorded after it was shown (fresh); changes where the conversation had none open it.
 * Once: after it the baseline holds them.
 */
export function changesNews(base: boolean | undefined, count: number | undefined, fresh: boolean): { base: boolean | undefined; open: boolean } {
  if (count === undefined) return { base, open: false };
  const has = count > 0;
  if (base === undefined) return { base: has, open: has && fresh };
  if (!base && has) return { base: true, open: true };
  return { base, open: false };
}

export function workStep(m: WorkModel, e: WorkEvent): WorkModel {
  switch (e.type) {
    case 'reset': return workInit(e.at);
    case 'close': return { ...m, own: 'closed', offer: undefined };
    case 'show': return { ...m, own: 'open', offer: undefined, goto: m.goto + 1, file: e.file };
    case 'reading': {
      const news = changesNews(m.base, e.count, e.fresh);
      if (!news.open) return news.base === m.base ? m : { ...m, base: news.base };
      const stored = m.own ?? e.stored;
      const act = autoOpen({ stored, fits: e.wide, typing: e.typing, open: e.wide && stored === 'open' });
      if (act === 'open') return { ...m, base: news.base, own: 'open', offer: undefined, goto: m.goto + 1, file: undefined };
      if (act === 'defer') return { ...m, base: news.base, offer: e.count };
      return { ...m, base: news.base };
    }
  }
}

/** Whether the work view shows: a wide panel and an open choice (this mount's, else the host's kept one). */
export const workShown = (m: WorkModel, hostWork: SideState | undefined, wide: boolean): boolean => wide && (m.own ?? hostWork) === 'open';
/**
 * How the work view and the side panel share the space (pure): one at a time. While the work view is open it replaces the
 * side panel (whose own choice is kept, so it comes back when the work view closes); Tasks and Sources stay reachable from
 * the tabs, and pressing one closes the work view and opens the side panel at that section.
 */
export const sideBeside = (sideShownNow: boolean, workShownNow: boolean): boolean => sideShownNow && !workShownNow;
/** The tab bar's quiet offer when the changes arrived while the person typed: "Changes · 4". */
export const workOfferWords = (count: number): string => `Changes · ${count}`;
/** The quiet line under the run that changed files: "4 files changed · Review". */
export const changesPointerWords = (count: number): string => `${count} file${count === 1 ? '' : 's'} changed · Review`;

// ------------------------------------------------------------------ what it shows

/** What kind of change a row is, in the app's words: tinted ok when added, danger when removed, plain otherwise. A whole-file
 * write is "written": the record does not say whether the file was new. */
export type ChangeKind = 'added' | 'changed' | 'removed' | 'renamed' | 'written';
export const KIND_WORD: Record<ChangeKind, string> = { added: 'Added', changed: 'Changed', removed: 'Removed', renamed: 'Renamed', written: 'Written' };
const STATUS_KIND: Record<ManifestEntry['status'], ChangeKind> = { added: 'added', modified: 'changed', deleted: 'removed', renamed: 'renamed' };

/** One changed file as a row: only what the record holds. */
export interface ChangeRow {
  key: string; path: string; name: string; dir: string; from?: string; kind: ChangeKind;
  /** Lines added and removed, when the record counts them. */
  adds?: number; dels?: number;
  /** A file that is not text: its kind's word (binary, link, submodule) in place of the counts. */
  form?: string;
  /** Never integrated, and why (a manifest's unsafe reason): no tick, a lock. */
  locked?: string;
  /** Its tick: it can be included or left out by the existing integration step. */
  selectable: boolean;
  /** Its hunks can be chosen (a changed text file; the diff says whether they verifiably rebuild the file). */
  hunkable: boolean;
  /** Already-applied changes: the diff lines the transcript holds, and whether the record was cut. */
  lines?: DiffLine[]; cut?: boolean;
  /** How many edits the counts sum (a transcript's file): they are not the file's net change. */
  edits?: number;
}

export type ChangesMode =
  /** A teammate's worktree changes wait for a decision (review, partial, failed): ticks and Integrate. */
  | 'integrate'
  /** The integration needs choices this view cannot offer (a conflict): the primary opens the Changes inspector. */
  | 'conflict'
  /** Being prepared or written (pending, running): rows without ticks, the state in the foot. */
  | 'busy'
  /** Nothing waits: integrated, left in the worktree, or nothing to integrate. */
  | 'settled'
  /** The agent edited the project's files directly: already in the project, nothing to apply. */
  | 'applied'
  /** A teammate's own worktree with no task manifest yet: not in the project, not yet to integrate. */
  | 'worktree';

/** The changes the view lists, from one record. */
export interface ChangeSet {
  mode: ChangesMode; title: string; rows: ChangeRow[];
  /** The integration the rows come from (modes integrate, conflict, busy, settled). */
  team?: { teamId: string; taskId: string; taskLabel: string; manifestId: string; state: IntegrationState; at: string; owner?: string; detail?: string };
  /** The managed conversation whose transcript the rows come from (modes applied, worktree). */
  sessionId?: string;
  /** Who made them: "@handle" or the agent's name. */
  who?: string;
}

/** A path's name and folder, the folder written as the path writes it (a Windows path keeps its backslashes). */
const splitPath = (p: string) => { const s = p.replace(/[\\/]+$/, ''), at = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return { name: s.slice(at + 1) || s, dir: at > 0 ? s.slice(0, at) : '' }; };

/** A manifest's entry as a row (pure). */
export function entryRow(e: ManifestEntry): ChangeRow {
  const { name, dir } = splitPath(e.path);
  const text = e.kind === 'text';
  return {
    key: e.path, path: e.path, name, dir, ...(e.from ? { from: e.from } : {}), kind: STATUS_KIND[e.status],
    ...(text ? { adds: e.adds ?? 0, dels: e.dels ?? 0 } : { form: e.kind === 'other' ? 'not text' : e.kind }),
    ...(e.unsafe ? { locked: e.unsafe } : {}),
    selectable: !e.unsafe, hunkable: !e.unsafe && text && e.status === 'modified',
  };
}

/**
 * A row's line counts as shown (pure): only the sides that are not zero ("+42" for an added file, "−27" for a removed one,
 * "+9 −4" for both), and the same in words for its title and for screen readers. A count the record does not hold is left
 * out; a text change with no line added or removed says so.
 */
export function lineCounts(adds: number | undefined, dels: number | undefined): { add?: number; del?: number; text: string; words: string } {
  const add = adds ? adds : undefined, del = dels ? dels : undefined;
  if (add === undefined && del === undefined) return adds === 0 || dels === 0 ? { text: '', words: 'no lines added or removed' } : { text: '', words: '' };
  return {
    ...(add !== undefined ? { add } : {}), ...(del !== undefined ? { del } : {}),
    text: [add !== undefined ? `+${add}` : '', del !== undefined ? `−${del}` : ''].filter(Boolean).join(' '),
    words: [add !== undefined ? `${add} line${add === 1 ? '' : 's'} added` : '', del !== undefined ? `${del} line${del === 1 ? '' : 's'} removed` : ''].filter(Boolean).join(', '),
  };
}

/** The integration states in which something waits for the person's decision and Integrate may run (the inspector's own
 * list for its Integrate button, less 'integrated': a fully integrated task has nothing left to apply). */
export const DECIDING: IntegrationState[] = ['review', 'partial', 'failed'];
/** The inspector's words for each state (IntegrationPanel.tsx STATE_TEXT), for the foot. */
export const STATE_WORDS: Record<IntegrationState, string> = {
  pending: 'Preparing the manifest from the worktree…', review: 'Ready for your review', running: 'Integrating into the project now', integrated: 'Integrated',
  partial: 'The task\'s changes are in the project; other changes wait for your decision', conflict: 'Conflicts with the project: nothing was written',
  nothing: 'Nothing to integrate', failed: 'Integration failed', skipped: 'Left in the worktree',
};
const modeOf = (state: IntegrationState): ChangesMode => (DECIDING.includes(state) ? 'integrate' : state === 'conflict' ? 'conflict' : state === 'pending' || state === 'running' ? 'busy' : 'settled');

/**
 * The tasks whose worktree changes this conversation's agents made, newest first (pure): a task with a manifest whose
 * owner (its integration's participant, else its owner) is one of the given participants. The one that needs the person
 * (review, partial, conflict, failed) comes first, as the inspector follows it.
 */
export function changeTasks(team: Pick<TeamSnapshot, 'tasks'>, participantIds: ReadonlySet<string>): TeamTask[] {
  const needs = (t: TeamTask) => (['review', 'partial', 'conflict', 'failed'].includes(t.integration!.state) ? 1 : 0);
  return team.tasks.filter((t) => t.integration?.manifest && participantIds.has(t.integration.participantId ?? t.ownerId ?? ''))
    .sort((a, b) => needs(b) - needs(a) || b.number - a.number);
}

/** One task's integration as a change set (pure). */
export function integrationSet(task: TeamTask, owner?: Pick<TeamParticipantView, 'handle'>): ChangeSet | undefined {
  const ig = task.integration, manifest = ig?.manifest;
  if (!ig || !manifest) return undefined;
  const mode = modeOf(ig.state);
  return {
    mode, title: mode === 'integrate' || mode === 'conflict' ? 'Proposed changes' : ig.state === 'integrated' ? 'Integrated changes' : 'Changes in the worktree',
    rows: manifest.entries.map(entryRow),
    team: { teamId: task.teamId, taskId: task.id, taskLabel: `T${task.number} · ${task.title}`, manifestId: manifest.id, state: ig.state, at: ig.at, ...(owner ? { owner: `@${owner.handle}` } : {}), ...(ig.detail ? { detail: ig.detail } : {}) },
    ...(owner ? { who: `@${owner.handle}` } : {}),
  };
}

/** One file a conversation's agent changed, from the transcript (its completed, unfailed edits, merged per file). */
export interface AppliedFile { path: string; added?: number; removed?: number; lines: DiffLine[]; cut: boolean; op?: FileEdit['op']; edits?: number }
const OP_KIND: Record<NonNullable<FileEdit['op']>, ChangeKind> = { add: 'added', delete: 'removed', move: 'renamed', write: 'written', update: 'changed' };

/**
 * The files a conversation's runs changed, in the order first changed (pure): work.ts runFiles over every run's steps, so
 * the work view counts exactly as the file chips do (the one rule, work.ts sumChanges).
 */
export function appliedFiles(rows: ReadonlyArray<object>): AppliedFile[] {
  const steps = rows.flatMap((r) => { const s = (r as { steps?: Step[] }).steps; return Array.isArray(s) ? s : []; });
  return runFiles(steps).map(({ path, added, removed, lines, cut, op, edits }) => ({ path, lines, cut, edits, ...(added !== undefined ? { added } : {}), ...(removed !== undefined ? { removed } : {}), ...(op ? { op } : {}) }));
}

/** The newest run that changed a file (pure): where the pointer goes. Undefined when no run did. */
export function changesRunKey(rows: ReadonlyArray<object>): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as { key?: string; steps?: Step[] };
    if (r.key && Array.isArray(r.steps) && r.steps.some((s) => s.done && !s.failed && s.work?.edits?.length)) return r.key;
  }
  return undefined;
}

/** A transcript's files as a change set (pure): already in the project (applied), or in a teammate's own worktree. */
export function transcriptSet(files: readonly AppliedFile[], o: { mode: 'applied' | 'worktree'; sessionId?: string; who?: string; cwd?: string; roots?: ReadonlyMap<string, string> }): ChangeSet {
  return {
    mode: o.mode, title: o.mode === 'applied' ? 'Changes in the project' : 'Changes in the worktree', ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.who ? { who: o.who } : {}),
    rows: files.map((f) => {
      // inside a project, its folder from the project's root; otherwise the path as the record (the platform) writes it
      const inProject = o.roots ? projectFile(f.path, o.cwd, o.roots) : undefined;
      const { name, dir } = splitPath(inProject?.path ?? f.path);
      return { key: f.path.replace(/\\/g, '/').toLowerCase(), path: f.path, name, dir, kind: f.op ? OP_KIND[f.op] : 'changed', ...(f.added !== undefined ? { adds: f.added } : {}), ...(f.removed !== undefined ? { dels: f.removed } : {}), ...(f.edits !== undefined ? { edits: f.edits } : {}), selectable: false, hunkable: false, lines: f.lines, cut: f.cut };
    }),
  };
}

/** How many changes would open the view by themselves (pure): those waiting for a decision, and those already applied. A
 * worktree's changes before its task is done, a conflict and a settled integration do not. */
export const openingCount = (set: ChangeSet | undefined): number => (set && (set.mode === 'integrate' || set.mode === 'applied') ? set.rows.length : 0);

/** The row a file chip names (pure): the same path, or one ending with the other (the transcript's paths may be absolute,
 * a manifest's are relative to the project). */
export function rowFor(rows: readonly ChangeRow[], path: string | undefined): ChangeRow | undefined {
  if (!path) return undefined;
  const norm = (s: string) => s.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const p = norm(path);
  return rows.find((r) => norm(r.path) === p) ?? rows.find((r) => { const q = norm(r.path); return p.endsWith(`/${q}`) || q.endsWith(`/${p}`); });
}

/** Where a changed file opens in the Editor (pure): inside a project's folder, as the project's relative path; a relative
 * transcript path is taken from the conversation's folder. Undefined outside every project. */
export function projectFile(path: string, cwd: string | undefined, roots: ReadonlyMap<string, string>): { root: string; path: string } | undefined {
  const norm = (s: string) => s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const abs = /^[a-z]:[\\/]|^[\\/]{2}/i.test(path) ? path : cwd ? `${cwd.replace(/[\\/]+$/, '')}\\${path.replace(/^\.[\\/]/, '')}` : undefined;
  if (!abs) return undefined;
  for (const [id, root] of roots) if (norm(abs).startsWith(`${norm(root)}\\`)) return { root: `project:${id}`, path: abs.slice(root.replace(/[\\/]+$/, '').length + 1).replace(/\\/g, '/') };
  return undefined;
}

// ------------------------------------------------------------------ the ticks

/** One file's tick: on (included), and the hunks taken when only some are (null: the whole file). */
export interface TickPick { on: boolean; hunks: string[] | null }
export type Picks = Readonly<Record<string, TickPick>>;
export type Tick = 'on' | 'off' | 'mixed';

/** The ticks as the manifest's decisions stand (pure): included is on, with its hunks when only some are taken. */
export function initialPicks(entries: readonly ManifestEntry[]): Picks {
  const out: Record<string, TickPick> = {};
  for (const e of entries) if (!e.unsafe) out[e.path] = { on: e.decision === 'include', hunks: e.decision === 'include' && e.hunks?.length ? [...e.hunks] : null };
  return out;
}
/** A file's tick (pure): off, on, or mixed when only some of its hunks are taken (total: its hunk count, when known). */
export function tickOf(p: TickPick | undefined, total?: number): Tick {
  if (!p?.on) return 'off';
  return p.hunks && (total === undefined || p.hunks.length < total) ? 'mixed' : 'on';
}
/** Ticking a file (pure): on takes all its hunks, off leaves it out; a mixed file goes to all. */
export function toggleFile(picks: Picks, path: string): Picks {
  const p = picks[path];
  return { ...picks, [path]: p?.on && !p.hunks ? { on: false, hunks: null } : { on: true, hunks: null } };
}
/** Ticking one hunk of a file (pure; all: the file's hunk ids in order): none left is the file off, every one is the file on. */
export function toggleHunk(picks: Picks, path: string, id: string, all: readonly string[]): Picks {
  const p = picks[path];
  const now = new Set(p?.on ? p.hunks ?? all : []);
  if (now.has(id)) now.delete(id); else now.add(id);
  const next: TickPick = !now.size ? { on: false, hunks: null } : now.size >= all.length && all.every((h) => now.has(h)) ? { on: true, hunks: null } : { on: true, hunks: all.filter((h) => now.has(h)) };
  return { ...picks, [path]: next };
}
/** Whether a hunk is ticked (pure). */
export const hunkOn = (p: TickPick | undefined, id: string): boolean => !!p?.on && (!p.hunks || p.hunks.includes(id));

const sameHunks = (a: string[] | null, b: string[] | null) => (!a && !b) || (!!a && !!b && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n'));

/**
 * The decisions the ticks change (pure): only files whose tick differs from the manifest's decision. A file ticked becomes
 * Include (with its hunks when only some are ticked); a file that was included and is unticked becomes Review (undecided:
 * it stays in the worktree and still waits, as the inspector's Review does); a file excluded or under review and left
 * unticked is not touched.
 */
export function decisionsFor(entries: readonly ManifestEntry[], picks: Picks): Record<string, { decision: ChangeDecision; hunks: string[] | null }> {
  const out: Record<string, { decision: ChangeDecision; hunks: string[] | null }> = {};
  for (const e of entries) {
    if (e.unsafe) continue;
    const want = picks[e.path] ?? { on: false, hunks: null };
    const was: TickPick = { on: e.decision === 'include', hunks: e.decision === 'include' && e.hunks?.length ? e.hunks : null };
    if (want.on === was.on && (!want.on || sameHunks(want.hunks, was.hunks))) continue;
    out[e.path] = want.on ? { decision: 'include', hunks: want.hunks } : { decision: 'review', hunks: null };
  }
  return out;
}

/** How many files are ticked (pure): the count on the button, as the inspector counts its included changes. */
export const tickedCount = (rows: readonly ChangeRow[], picks: Picks): number => rows.filter((r) => r.selectable && picks[r.path]?.on).length;

/** The foot's plain count of what is ticked (pure): "3 files · 1 added, 2 changed"; "Nothing ticked". */
export function footCount(rows: readonly ChangeRow[], picks: Picks): string {
  const on = rows.filter((r) => r.selectable && picks[r.path]?.on);
  if (!on.length) return 'Nothing ticked';
  const by = new Map<ChangeKind, number>();
  for (const r of on) by.set(r.kind, (by.get(r.kind) ?? 0) + 1);
  const order: ChangeKind[] = ['added', 'changed', 'renamed', 'written', 'removed'];
  return `${on.length} file${on.length === 1 ? '' : 's'} · ${order.filter((k) => by.has(k)).map((k) => `${by.get(k)} ${KIND_WORD[k].toLowerCase()}`).join(', ')}`;
}
/** The primary's words: the inspector's verb for the step, with the count. */
export const applyWords = (n: number): string => `Integrate ${n} change${n === 1 ? '' : 's'}`;

/** The foot's sentence where there are no ticks (pure). */
export function footSentence(set: ChangeSet): string {
  if (set.mode === 'applied') return `Already in the project: ${set.who ?? 'the agent'} edited these files directly, so there is nothing to integrate.`;
  if (set.mode === 'worktree') return `In ${set.who ?? 'the teammate'}'s own worktree, not in the project. They are listed to integrate when its task is done.`;
  if (set.mode === 'conflict') return 'Conflicts with the project: nothing was written. Keep the project\'s version, take the teammate\'s, or send it back in the Changes inspector.';
  return set.team ? STATE_WORDS[set.team.state] : '';
}

// ------------------------------------------------------------------ the diff (their CodeBlock anatomy)

/** One diff line as drawn: its tone, its text and the number in the one gutter (a removed line keeps its old number, an
 * added or unchanged line shows its new one; none when the record holds no position). */
export interface GutterLine { t: 'add' | 'del' | 'ctx' | 'more'; s: string; n?: number }

/** A hunk's lines with their numbers, from its header (pure): "@@ -12,4 +12,6 @@". Two lines of context either side, the
 * rest as "N unchanged lines". */
export function hunkLines(h: IntegrationFileDiff['hunks'][number], context = 2): GutterLine[] {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(h.header);
  let old = m ? Number(m[1]) : NaN, cur = m ? Number(m[2]) : NaN;
  const out: GutterLine[] = [];
  const shown = h.before.slice(-context), hidden = h.before.length - shown.length;
  if (hidden > 0) out.push({ t: 'more', s: `${hidden} unchanged line${hidden === 1 ? '' : 's'}` });
  // the context before the hunk ends where the hunk's own numbering starts
  shown.forEach((s, i) => { const back = shown.length - i; out.push({ t: 'ctx', s, ...(Number.isFinite(cur) ? { n: cur - back } : {}) }); });
  for (const l of h.lines) {
    if (l.t === '-') { out.push({ t: 'del', s: l.s, ...(Number.isFinite(old) ? { n: old } : {}) }); old++; }
    else if (l.t === '+') { out.push({ t: 'add', s: l.s, ...(Number.isFinite(cur) ? { n: cur } : {}) }); cur++; }
    else { out.push({ t: 'ctx', s: l.s, ...(Number.isFinite(cur) ? { n: cur } : {}) }); old++; cur++; }
  }
  const after = h.after.slice(0, context);
  after.forEach((s) => { out.push({ t: 'ctx', s, ...(Number.isFinite(cur) ? { n: cur } : {}) }); cur++; });
  if (h.after.length > after.length) out.push({ t: 'more', s: `${h.after.length - after.length} unchanged line${h.after.length - after.length === 1 ? '' : 's'}` });
  return out;
}

/** A transcript's diff lines as drawn (pure): no numbers (the record holds no position in the file), at most max, then
 * "N more lines". */
export function transcriptLines(lines: readonly DiffLine[], cut: boolean, max = 80): GutterLine[] {
  const out: GutterLine[] = lines.slice(0, max).map((l) => ({ t: l.t, s: l.s }));
  if (lines.length > max) out.push({ t: 'more', s: `${lines.length - max} more line${lines.length - max === 1 ? '' : 's'}` });
  else if (cut) out.push({ t: 'more', s: 'The record keeps only part of this change' });
  return out;
}
