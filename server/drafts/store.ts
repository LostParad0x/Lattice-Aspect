import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';

/**
 * Recoverable unsaved work (data/drafts/): a composer's typed message, an editor's unsaved buffer, a note being
 * written. One small file per draft, so saving one never rewrites the others. Bounded: each draft, the count and the
 * total size are capped, and drafts untouched for DRAFT_RETENTION_DAYS are dropped. A draft is never sent, never
 * written to the file it belongs to, and never part of a layout export: it only comes back to its own panel.
 */
export const DRAFT_LIMITS = { textChars: 2_000_000, entries: 400, totalChars: 24_000_000, keyChars: 600 } as const;
export const DRAFT_RETENTION_DAYS = 30;
/** `issue` (2026-11-19, Issues and Releases B1): a quick-capture draft of an issue not yet filed, so it survives a closed
 * panel, a reload and a failed request (client/src/issues/drafts.ts). */
export const DRAFT_KINDS = ['conversation', 'editor', 'note', 'browser', 'issue'] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

export interface Draft {
  key: string;
  kind: DraftKind;
  text: string;
  /** Small facts the panel needs to put the draft back (a file's version when the buffer was loaded, an encoding). */
  meta?: Record<string, string | number | boolean>;
  updatedAt: string;
}

export interface DraftSummary {
  key: string;
  kind: DraftKind;
  chars: number;
  updatedAt: string;
}

const KEY_RE = /^(conversation|editor|note|browser|issue):[^\p{Cc}]{1,590}$/u;

export function draftKeyOk(key: unknown): key is string {
  return typeof key === 'string' && key.length <= DRAFT_LIMITS.keyChars && KEY_RE.test(key);
}

export class DraftStore {
  readonly dir: string;
  private index = new Map<string, DraftSummary & { file: string }>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'drafts');
    fs.mkdirSync(this.dir, { recursive: true });
    this.scan();
  }

  private fileFor(key: string): string {
    return path.join(this.dir, `${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 40)}.json`);
  }

  private scan(): void {
    const cutoff = Date.now() - DRAFT_RETENTION_DAYS * 86_400_000;
    for (const name of fs.readdirSync(this.dir)) {
      if (!/^[0-9a-f]{40}\.json$/.test(name)) continue;
      const file = path.join(this.dir, name);
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8')) as Draft;
        if (!draftKeyOk(d.key) || typeof d.text !== 'string' || !DRAFT_KINDS.includes(d.kind) || this.fileFor(d.key) !== file) continue;
        if (Date.parse(d.updatedAt) < cutoff) {
          fs.rmSync(file, { force: true });
          continue;
        }
        this.index.set(d.key, { key: d.key, kind: d.kind, chars: d.text.length, updatedAt: d.updatedAt, file });
      } catch {
        // an unreadable draft file is left alone (it is never trusted)
      }
    }
  }

  list(prefix?: string): DraftSummary[] {
    return [...this.index.values()]
      .filter((d) => !prefix || d.key.startsWith(prefix))
      .map(({ file: _file, ...s }) => s)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(key: string): Draft | undefined {
    if (!draftKeyOk(key)) throw coded('We couldn’t identify this draft. Keep a copy of your text and reopen the panel.', 'BAD_REQUEST');
    const hit = this.index.get(key);
    if (!hit) return undefined;
    try {
      const d = JSON.parse(fs.readFileSync(hit.file, 'utf8')) as Draft;
      return d.key === key ? d : undefined;
    } catch {
      return undefined;
    }
  }

  put(key: string, kind: DraftKind, text: string, meta?: Draft['meta']): DraftSummary {
    if (!draftKeyOk(key)) throw coded('We couldn’t identify this draft. Keep a copy of your text and reopen the panel.', 'BAD_REQUEST');
    if (!key.startsWith(`${kind}:`)) throw coded('This draft belongs to a different type of panel. Keep a copy of your text and reopen the panel.', 'BAD_REQUEST');
    if (text.length > DRAFT_LIMITS.textChars) throw coded(`A draft holds at most ${DRAFT_LIMITS.textChars.toLocaleString()} characters.`, 'TOO_LARGE');
    if (!text) {
      this.remove(key);
      return { key, kind, chars: 0, updatedAt: nowIso() };
    }
    const prev = this.index.get(key);
    const total = [...this.index.values()].reduce((s, d) => s + d.chars, 0) - (prev?.chars ?? 0) + text.length;
    if (!prev && this.index.size >= DRAFT_LIMITS.entries) this.evictOldest();
    if (total > DRAFT_LIMITS.totalChars) throw coded('There’s no room for another draft. Save your work or discard drafts you no longer need.', 'TOO_LARGE');
    const draft: Draft = { key, kind, text, ...(meta ? { meta } : {}), updatedAt: nowIso() };
    const file = this.fileFor(key);
    writeJsonAtomic(file, draft);
    const summary = { key, kind, chars: text.length, updatedAt: draft.updatedAt };
    this.index.set(key, { ...summary, file });
    return summary;
  }

  remove(key: string): void {
    if (!draftKeyOk(key)) throw coded('We couldn’t identify this draft. Keep a copy of your text and reopen the panel.', 'BAD_REQUEST');
    const hit = this.index.get(key);
    if (!hit) return;
    fs.rmSync(hit.file, { force: true });
    this.index.delete(key);
  }

  private evictOldest(): void {
    const oldest = [...this.index.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
    if (oldest) this.remove(oldest.key);
  }
}
