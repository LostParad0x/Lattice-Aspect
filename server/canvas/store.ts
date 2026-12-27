import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT_LIMITS, NODE_RE, SCOPE_RE, type NodePlacement, type ScopeLayout } from '../../shared/canvas.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import { nowIso } from '../lib/ids.js';

/**
 * The Canvas's presentation layer, data/canvas/state.json: per scope (all projects, or one project) where cards sit,
 * which are pinned or removed from that canvas, the viewport, layout lock, snap and the desk width. Nothing else: no
 * transcripts, credentials, approvals, addresses or states, so the file is inert. Rules, as for the outbox:
 *  - its own schema version; a file from a newer build is shown but never written (positions are not saved then);
 *  - crash-safe writes (flushed temp file, a backup of the current one, atomic rename); an unreadable file is set aside;
 *  - every scope has a revision. A save names the revision it started from, and a save from a window that missed a
 *    newer one is refused with the current layout, never applied over it.
 */

export const CANVAS_SCHEMA = 1;
/** Saved scopes kept; beyond this the project scopes saved longest ago are forgotten (the "all" scope is kept). */
const MAX_SCOPES = 300;

interface CanvasFile {
  schemaVersion: number;
  scopes: Record<string, ScopeLayout>;
  updatedAt: string;
}

export interface LayoutInput {
  nodes: Record<string, NodePlacement>;
  viewport?: { x: number; y: number; zoom: number };
  locked?: boolean;
  snap?: boolean;
  deskWidth?: number;
}

function fault(message: string, code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

const round = (n: number) => Math.round(n * 10) / 10;

/** Labels are plain text: control characters become spaces. */
function stripControls(s: string): string {
  let out = '';
  for (const ch of s) out += ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch;
  return out;
}

/** Check a layout against the limits and keep only what the file may hold. Throws BAD_REQUEST with the problems. */
export function cleanLayout(input: LayoutInput): LayoutInput {
  const issues: string[] = [];
  const ids = Object.keys(input.nodes ?? {});
  if (ids.length > LAYOUT_LIMITS.nodes) issues.push(`at most ${LAYOUT_LIMITS.nodes} cards per canvas (got ${ids.length})`);
  const nodes: Record<string, NodePlacement> = {};
  for (const id of ids.slice(0, LAYOUT_LIMITS.nodes)) {
    const n = input.nodes[id]!;
    if (!NODE_RE.test(id)) {
      issues.push(`not a card id: ${id.slice(0, 80)}`);
      continue;
    }
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y) || Math.abs(n.x) > LAYOUT_LIMITS.coord || Math.abs(n.y) > LAYOUT_LIMITS.coord) {
      issues.push(`position out of range for ${id}`);
      continue;
    }
    const label = typeof n.label === 'string' ? stripControls(n.label).trim().slice(0, 120) : '';
    nodes[id.toLowerCase().startsWith('agent:') ? id.toLowerCase() : id] = { x: round(n.x), y: round(n.y), ...(n.pinned ? { pinned: true } : {}), ...(n.hidden ? { hidden: true } : {}), ...(label ? { label } : {}) };
  }
  const v = input.viewport;
  if (v && (!Number.isFinite(v.x) || !Number.isFinite(v.y) || Math.abs(v.x) > LAYOUT_LIMITS.coord * 4 || Math.abs(v.y) > LAYOUT_LIMITS.coord * 4 || !(v.zoom >= LAYOUT_LIMITS.zoomMin && v.zoom <= LAYOUT_LIMITS.zoomMax))) issues.push('viewport out of range');
  if (input.deskWidth !== undefined && !(input.deskWidth >= LAYOUT_LIMITS.deskMin && input.deskWidth <= LAYOUT_LIMITS.deskMax)) issues.push(`desk width must be ${LAYOUT_LIMITS.deskMin}-${LAYOUT_LIMITS.deskMax} px`);
  if (issues.length) throw fault('That layout cannot be saved.', 'BAD_REQUEST', { issues: issues.slice(0, 20) });
  return {
    nodes,
    ...(v ? { viewport: { x: round(v.x), y: round(v.y), zoom: Math.round(v.zoom * 1000) / 1000 } } : {}),
    ...(input.locked ? { locked: true } : {}),
    ...(input.snap ? { snap: true } : {}),
    ...(input.deskWidth !== undefined ? { deskWidth: Math.round(input.deskWidth) } : {}),
  };
}

export class CanvasStore {
  readonly file: string;
  private data: CanvasFile;
  /** Written by a newer build, or unreadable with no backup: layouts show, nothing is written. */
  readOnly = false;
  readOnlyReason?: string;
  readonly recovery: string[] = [];

  constructor(
    dataDir: string,
    private readonly writer: DurableWriter = writeDurable,
  ) {
    this.file = path.join(dataDir, 'canvas', 'state.json');
    this.data = this.load();
  }

  private empty(): CanvasFile {
    return { schemaVersion: CANVAS_SCHEMA, scopes: {}, updatedAt: nowIso() };
  }

  private parse(file: string): { value?: any; error?: string } {
    try {
      return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (err) {
      return { error: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
  }

  private load(): CanvasFile {
    const backup = `${this.file}.bak`;
    if (!fs.existsSync(this.file) && !fs.existsSync(backup)) return this.empty();
    let got = this.parse(this.file);
    if (!got.value || typeof got.value !== 'object') {
      const fromBackup = this.parse(backup);
      if (got.error === 'unreadable') this.setAside(this.file);
      if (fromBackup.value && typeof fromBackup.value === 'object') {
        this.recovery.push(`The canvas layout file was ${got.error ?? 'not an object'}; the backup written before the last save was loaded.`);
        got = fromBackup;
      } else {
        if (fromBackup.error === 'unreadable') this.setAside(backup);
        this.recovery.push('Neither the canvas layout file nor its backup could be read; they were set aside (renamed, not deleted) and the canvas starts from a fresh layout.');
        return this.empty();
      }
    }
    const raw = got.value;
    const v = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
    const scopes: Record<string, ScopeLayout> = {};
    for (const [scope, layout] of Object.entries((raw.scopes ?? {}) as Record<string, ScopeLayout>)) {
      if (!SCOPE_RE.test(scope) || !layout || typeof layout !== 'object') continue;
      scopes[scope] = { scope, rev: Number.isInteger(layout.rev) ? layout.rev : 0, nodes: typeof layout.nodes === 'object' && layout.nodes ? layout.nodes : {}, ...(layout.viewport ? { viewport: layout.viewport } : {}), ...(layout.locked ? { locked: true } : {}), ...(layout.snap ? { snap: true } : {}), ...(layout.deskWidth ? { deskWidth: layout.deskWidth } : {}), ...(layout.savedAt ? { savedAt: layout.savedAt } : {}) };
    }
    if (v > CANVAS_SCHEMA) {
      this.readOnly = true;
      this.readOnlyReason = `The canvas layout was saved by a newer Lattice Aspect (schema ${v}; this build reads ${CANVAS_SCHEMA}). It is shown but not changed: card moves here are not saved.`;
      this.recovery.push(this.readOnlyReason);
    }
    return { schemaVersion: v > CANVAS_SCHEMA ? v : CANVAS_SCHEMA, scopes, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso() };
  }

  private setAside(file: string): void {
    try {
      fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    } catch {
      // left where it is; a good file replaces it by rename
    }
  }

  private persist(): void {
    if (this.readOnly) throw fault(this.readOnlyReason ?? 'The canvas layout is read-only.', 'UNAVAILABLE');
    this.data.updatedAt = nowIso();
    this.writer(this.file, JSON.stringify(this.data, null, 2));
  }

  /** The saved layout of a scope (revision 0 and no cards when it was never saved). A copy. */
  get(scope: string): ScopeLayout {
    const s = this.data.scopes[scope];
    return s ? structuredClone(s) : { scope, rev: 0, nodes: {} };
  }

  all(): Record<string, ScopeLayout> {
    return structuredClone(this.data.scopes);
  }

  /** Save a scope's layout, from the revision the page started from. A stale revision is refused with the current one. */
  save(scope: string, baseRev: number, input: LayoutInput): ScopeLayout {
    if (!SCOPE_RE.test(scope)) throw fault('Not a canvas scope.', 'BAD_REQUEST');
    const clean = cleanLayout(input);
    const current = this.get(scope);
    if (current.rev !== baseRev) throw fault('The canvas layout was changed in another window since this one loaded it.', 'CONFLICT', { current });
    const next: ScopeLayout = { scope, rev: current.rev + 1, ...clean, savedAt: nowIso() };
    const before = this.data.scopes[scope];
    this.data.scopes[scope] = next;
    this.prune();
    try {
      this.persist();
    } catch (err) {
      if (before) this.data.scopes[scope] = before;
      else delete this.data.scopes[scope];
      throw err;
    }
    return structuredClone(next);
  }

  /** Forget a scope's saved positions, pins and removals (the cards return to their default places). */
  reset(scope: string, baseRev: number): ScopeLayout {
    const current = this.get(scope);
    if (current.rev !== baseRev) throw fault('The canvas layout was changed in another window since this one loaded it.', 'CONFLICT', { current });
    return this.save(scope, baseRev, { nodes: {}, ...(current.locked ? { locked: true } : {}), ...(current.snap ? { snap: true } : {}), ...(current.deskWidth ? { deskWidth: current.deskWidth } : {}) });
  }

  /**
   * Bring in layouts from an exported file, as inert data: each imported scope replaces this one's (a new revision, so
   * open windows notice). The file is copied aside first. Returns how many scopes were taken, and the copy.
   */
  importScopes(scopes: Record<string, LayoutInput>, backupTag: string): { count: number; backup?: string } {
    if (this.readOnly) throw fault(this.readOnlyReason ?? 'The canvas layout is read-only.', 'UNAVAILABLE');
    const cleaned: Record<string, LayoutInput> = {};
    for (const [scope, layout] of Object.entries(scopes)) {
      if (!SCOPE_RE.test(scope)) throw fault(`Not a canvas scope: ${scope.slice(0, 80)}`, 'BAD_REQUEST');
      cleaned[scope] = cleanLayout(layout);
    }
    const backup = fs.existsSync(this.file) ? `${this.file}.pre-import-${backupTag}.bak` : undefined;
    if (backup) fs.copyFileSync(this.file, backup);
    const before = structuredClone(this.data.scopes);
    for (const [scope, layout] of Object.entries(cleaned)) this.data.scopes[scope] = { scope, rev: (before[scope]?.rev ?? 0) + 1, ...layout, savedAt: nowIso() };
    this.prune();
    try {
      this.persist();
    } catch (err) {
      this.data.scopes = before;
      throw err;
    }
    return { count: Object.keys(cleaned).length, ...(backup ? { backup } : {}) };
  }

  private prune(): void {
    const names = Object.keys(this.data.scopes).filter((s) => s !== 'all');
    if (names.length + 1 <= MAX_SCOPES) return;
    names.sort((a, b) => (this.data.scopes[a]!.savedAt ?? '').localeCompare(this.data.scopes[b]!.savedAt ?? ''));
    for (const s of names.slice(0, names.length + 1 - MAX_SCOPES)) delete this.data.scopes[s];
  }
}
