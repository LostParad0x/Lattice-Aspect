import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v3';
import { writeJsonAtomic } from '../store.js';
import { newId, nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';
import { SAFE_ID_RE } from '../lib/paths.js';

/**
 * App-owned notes and checklists (data/notes/). They belong to Agentic OS: they are not the Obsidian vault, they never
 * become canonical memory or agent instructions by themselves, and nothing here sends or runs anything. Each note is
 * its own file (data/notes/notes/<id>.json); checklists share data/notes/tasks.json. Every change carries the revision
 * it was based on, so a stale window cannot silently overwrite a newer edit.
 */
export const NOTE_LIMITS = { notes: 5000, body: 200_000, title: 200, tags: 20, tagChars: 40, lists: 500, items: 500, itemText: 2000 } as const;

const refSchema = z.object({ kind: z.enum(['project', 'file', 'session', 'note', 'url']), id: z.string().min(1).max(600), label: z.string().max(200).optional() });
export type TaskRef = z.infer<typeof refSchema>;

export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  projectId: string | null;
  workspaceId: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface TaskItem {
  id: string;
  text: string;
  done: boolean;
  ref?: TaskRef;
  createdAt: string;
  doneAt?: string;
  /** When to remind the owner with a Windows notification (2026-10-27; docs/NOTIFICATIONS.md); never once it is done. */
  remindAt?: string;
}

export interface TaskList {
  id: string;
  title: string;
  projectId: string | null;
  workspaceId: string | null;
  items: TaskItem[];
  createdAt: string;
  updatedAt: string;
  revision: number;
}

const tagList = z.array(z.string().trim().min(1).max(NOTE_LIMITS.tagChars)).max(NOTE_LIMITS.tags);
const ownerId = z.string().max(200).nullable();

export const noteCreateSchema = z.object({
  title: z.string().max(NOTE_LIMITS.title).default(''),
  body: z.string().max(NOTE_LIMITS.body).default(''),
  tags: tagList.default([]),
  projectId: ownerId.default(null),
  workspaceId: ownerId.default(null),
  pinned: z.boolean().default(false),
});
export const noteUpdateSchema = z.object({
  baseRevision: z.number().int().min(0),
  title: z.string().max(NOTE_LIMITS.title).optional(),
  body: z.string().max(NOTE_LIMITS.body).optional(),
  tags: tagList.optional(),
  projectId: ownerId.optional(),
  workspaceId: ownerId.optional(),
  pinned: z.boolean().optional(),
});

// remindAt: null clears a reminder; leaving it out keeps the item's own, so a page from before reminders cannot drop one
const itemInput = z.object({ id: z.string().regex(SAFE_ID_RE).optional(), text: z.string().trim().min(1).max(NOTE_LIMITS.itemText), done: z.boolean().default(false), ref: refSchema.optional(), createdAt: z.string().max(40).optional(), doneAt: z.string().max(40).optional(), remindAt: z.string().max(40).datetime({ offset: true }).nullable().optional() });
export const listCreateSchema = z.object({ title: z.string().trim().min(1).max(NOTE_LIMITS.title), projectId: ownerId.default(null), workspaceId: ownerId.default(null), items: z.array(itemInput).max(NOTE_LIMITS.items).default([]) });
export const listUpdateSchema = z.object({ baseRevision: z.number().int().min(0), title: z.string().trim().min(1).max(NOTE_LIMITS.title).optional(), projectId: ownerId.optional(), workspaceId: ownerId.optional(), items: z.array(itemInput).max(NOTE_LIMITS.items).optional() });

function cleanTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.replace(/[\p{Cc}#]/gu, '').trim().toLowerCase()).filter(Boolean))].slice(0, NOTE_LIMITS.tags);
}

export class NotesStore {
  readonly dir: string;
  private readonly notesDir: string;
  private readonly tasksFile: string;
  private notes = new Map<string, Note>();
  private lists: TaskList[] = [];

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'notes');
    this.notesDir = path.join(this.dir, 'notes');
    this.tasksFile = path.join(this.dir, 'tasks.json');
    fs.mkdirSync(this.notesDir, { recursive: true });
    for (const name of fs.readdirSync(this.notesDir)) {
      const m = /^([A-Za-z0-9_-]{1,160})\.json$/.exec(name);
      if (!m) continue;
      try {
        const n = JSON.parse(fs.readFileSync(path.join(this.notesDir, name), 'utf8')) as Note;
        if (n.id === m[1] && typeof n.body === 'string' && typeof n.title === 'string') this.notes.set(n.id, { ...n, tags: Array.isArray(n.tags) ? n.tags : [], projectId: n.projectId ?? null, workspaceId: n.workspaceId ?? null, pinned: !!n.pinned, revision: n.revision ?? 1 });
      } catch {
        // an unreadable note file is left on disk and not listed
      }
    }
    try {
      const t = JSON.parse(fs.readFileSync(this.tasksFile, 'utf8'));
      if (Array.isArray(t?.lists)) this.lists = (t.lists as TaskList[]).filter((l) => l && typeof l.id === 'string' && Array.isArray(l.items));
    } catch {
      this.lists = [];
    }
  }

  // ---------------------------------------------------------------- notes

  listNotes(q: { query?: string; projectId?: string; workspaceId?: string; tag?: string } = {}): Array<Omit<Note, 'body'> & { snippet: string }> {
    const needle = q.query?.trim().toLowerCase();
    const out: Array<Omit<Note, 'body'> & { snippet: string }> = [];
    for (const n of this.notes.values()) {
      if (q.projectId && n.projectId !== q.projectId) continue;
      if (q.workspaceId && n.workspaceId !== q.workspaceId) continue;
      if (q.tag && !n.tags.includes(q.tag.toLowerCase())) continue;
      let snippet = n.body.slice(0, 160);
      if (needle) {
        const inTitle = n.title.toLowerCase().includes(needle);
        const at = n.body.toLowerCase().indexOf(needle);
        if (!inTitle && at < 0 && !n.tags.some((t) => t.includes(needle))) continue;
        if (at >= 0) snippet = n.body.slice(Math.max(0, at - 60), at + 100);
      }
      const { body: _body, ...meta } = n;
      out.push({ ...meta, snippet: snippet.replace(/\s+/g, ' ').trim() });
    }
    return out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }

  getNote(id: string): Note {
    const n = this.notes.get(id);
    if (!n) throw coded('We couldn’t find this note. Check the notes list and try again.', 'NOT_FOUND');
    return n;
  }

  createNote(input: z.infer<typeof noteCreateSchema>): Note {
    if (this.notes.size >= NOTE_LIMITS.notes) throw coded(`You can keep up to ${NOTE_LIMITS.notes} notes. Remove a note before adding another.`, 'BAD_REQUEST');
    const now = nowIso();
    const n: Note = { id: newId('note'), title: input.title.trim(), body: input.body, tags: cleanTags(input.tags), projectId: input.projectId, workspaceId: input.workspaceId, pinned: input.pinned, createdAt: now, updatedAt: now, revision: 1 };
    this.writeNote(n);
    return n;
  }

  updateNote(id: string, input: z.infer<typeof noteUpdateSchema>): Note {
    const cur = this.getNote(id);
    if (cur.revision !== input.baseRevision) throw coded('This note changed elsewhere. Copy any edits you want to keep before reopening it.', 'CONFLICT', { current: cur });
    const next: Note = {
      ...cur,
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.tags !== undefined ? { tags: cleanTags(input.tags) } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      updatedAt: nowIso(),
      revision: cur.revision + 1,
    };
    this.writeNote(next);
    return next;
  }

  deleteNote(id: string, baseRevision: number): void {
    const cur = this.getNote(id);
    if (cur.revision !== baseRevision) throw coded('This note changed elsewhere. Copy any edits you want to keep before reopening it.', 'CONFLICT', { current: cur });
    fs.rmSync(path.join(this.notesDir, `${id}.json`), { force: true });
    this.notes.delete(id);
  }

  tags(): Array<{ tag: string; count: number }> {
    const counts = new Map<string, number>();
    for (const n of this.notes.values()) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  private writeNote(n: Note): void {
    writeJsonAtomic(path.join(this.notesDir, `${n.id}.json`), n);
    this.notes.set(n.id, n);
  }

  // ---------------------------------------------------------------- checklists

  listLists(q: { projectId?: string; workspaceId?: string } = {}): TaskList[] {
    return this.lists.filter((l) => (!q.projectId || l.projectId === q.projectId) && (!q.workspaceId || l.workspaceId === q.workspaceId)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getList(id: string): TaskList {
    const l = this.lists.find((x) => x.id === id);
    if (!l) throw coded('We couldn’t find this checklist. Check the list and try again.', 'NOT_FOUND');
    return l;
  }

  createList(input: z.infer<typeof listCreateSchema>): TaskList {
    if (this.lists.length >= NOTE_LIMITS.lists) throw coded(`You can keep up to ${NOTE_LIMITS.lists} checklists. Remove a checklist before adding another.`, 'BAD_REQUEST');
    const now = nowIso();
    const l: TaskList = { id: newId('list'), title: input.title, projectId: input.projectId, workspaceId: input.workspaceId, items: input.items.map((i) => this.item(i, now)), createdAt: now, updatedAt: now, revision: 1 };
    this.lists.push(l);
    this.saveLists();
    return l;
  }

  updateList(id: string, input: z.infer<typeof listUpdateSchema>): TaskList {
    const i = this.lists.findIndex((x) => x.id === id);
    if (i < 0) throw coded('We couldn’t find this checklist. Check the list and try again.', 'NOT_FOUND');
    const cur = this.lists[i]!;
    if (cur.revision !== input.baseRevision) throw coded('This checklist changed elsewhere. Check the latest version before trying again.', 'CONFLICT', { current: cur });
    const now = nowIso();
    const next: TaskList = {
      ...cur,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.items !== undefined ? { items: input.items.map((it) => this.item(it, now, cur.items.find((x) => x.id === it.id))) } : {}),
      updatedAt: now,
      revision: cur.revision + 1,
    };
    this.lists[i] = next;
    this.saveLists();
    return next;
  }

  deleteList(id: string, baseRevision: number): void {
    const cur = this.getList(id);
    if (cur.revision !== baseRevision) throw coded('This checklist changed elsewhere. Check the latest version before trying again.', 'CONFLICT', { current: cur });
    this.lists = this.lists.filter((l) => l.id !== id);
    this.saveLists();
  }

  private item(i: z.infer<typeof itemInput>, now: string, prev?: TaskItem): TaskItem {
    const done = i.done;
    const remindAt = i.remindAt === null ? undefined : (i.remindAt ?? prev?.remindAt);
    return {
      id: i.id ?? newId('item'),
      text: i.text,
      done,
      ...(i.ref ? { ref: i.ref } : {}),
      createdAt: prev?.createdAt ?? i.createdAt ?? now,
      ...(done ? { doneAt: prev?.done ? (prev.doneAt ?? now) : now } : {}),
      ...(remindAt ? { remindAt: new Date(remindAt).toISOString() } : {}),
    };
  }

  private saveLists(): void {
    writeJsonAtomic(this.tasksFile, { schemaVersion: 1, lists: this.lists });
  }
}
