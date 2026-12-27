import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  REVISION_ID_RE,
  THEME_FILE_EXT,
  THEME_FILE_MAX_BYTES,
  THEME_ID_RE,
  THEME_LIMITS,
  THEMES_STORE_VERSION,
  builtinRecords,
  builtinRevision,
  builtinTheme,
  checkAppearance,
  cleanThemeName,
  cleanThemeText,
  exportThemeFile,
  isBuiltinId,
  parseThemeFile,
  usesOf,
  type ThemeAppearance,
  type ThemeAssignments,
  type ThemeBinding,
  type ThemeRecord,
  type ThemeRef,
  type ThemeRevision,
  type ThemeScope,
  type ThemesPayload,
} from '../../shared/themes.js';
import { PROFILE_RE, WS_ID_RE, type ClientProfile } from '../../shared/workspaces.js';
import { writeJsonAtomic } from '../store.js';
import { nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';

/** An operation id a page sends with a change, so a retried request returns the first one's result instead of doing it twice. */
export const THEME_OP_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const QUARANTINE_MAX = 20;
/** Client profiles whose old browser-stored look was recorded; the oldest go first past this. */
const LEGACY_MAX = 64;

export type LegacyOutcome = 'applied' | 'kept' | 'none';
export interface ThemeSnapshot { themeId: string; revision: string; name: string; appearance: ThemeAppearance; at: string }
export interface ThemesFile {
  schemaVersion: number;
  revision: number;
  updatedAt: string;
  /** Custom themes only: the built-ins come from the build (shared/themes.ts BUILTIN_THEMES). */
  themes: Record<string, ThemeRecord>;
  assignments: ThemeAssignments;
  /** Frozen built-in revisions something still references, keyed `${themeId}@${revision}`: an upgrade that changes a built-in keeps them. */
  snapshots: Record<string, ThemeSnapshot>;
  /** By client profile: what its old browser-stored choice was and what became of it. */
  legacy: Record<string, { identity?: string; frame?: string; at: string; outcome: LegacyOutcome }>;
  /** Built-in theme ids marked as favourites (a custom theme carries its own `favorite`). */
  favorites: string[];
  /** The last THEME_LIMITS.ops operation ids and what they made, for idempotent retries. */
  ops: Array<{ id: string; at: string; result: unknown }>;
  /** Records a newer or damaged write left that this build cannot use: kept, out of the library, so they can be recovered. */
  quarantine: Array<{ at: string; reason: string; raw: unknown }>;
}

/** Names, texts and the appearance are untrusted (a request body, a file): the store checks each (shared/themes.ts). */
export interface CreateThemeInput { name?: unknown; description?: unknown; author?: unknown; appearance?: unknown; base?: ThemeRef; opId?: string }
export interface SaveRevisionInput { baseRev: number; appearance?: unknown; name?: unknown; description?: unknown; opId?: string }
export interface SaveAndApplyInput {
  themeId?: string;
  baseRev?: number;
  name?: unknown;
  description?: unknown;
  appearance?: unknown;
  base?: ThemeRef;
  scope: ThemeScope;
  /** When the scope follows the system (dark and light), replace only this side. */
  follow?: { side: 'dark' | 'light' };
  assignmentsRev: number;
  opId?: string;
}

/** What an operation id remembers: the kind of change and the theme it made, enough to answer a retry. */
interface OpRef { kind: string; themeId?: string }

const emptyFile = (): ThemesFile => ({ schemaVersion: THEMES_STORE_VERSION, revision: 0, updatedAt: nowIso(), themes: {}, assignments: { rev: 0, workspaces: {}, clients: {} }, snapshots: {}, legacy: {}, favorites: [], ops: [], quarantine: [] });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A map's own entry only: an id such as `constructor` never reaches Object.prototype. */
const own = <T>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const clone = <T>(v: T): T => structuredClone(v);
const snapKey = (r: ThemeRef) => `${r.themeId}@${r.revision}`;
const refsOf = (b: ThemeBinding): ThemeRef[] => (b.mode === 'fixed' ? [b.ref] : [b.dark, b.light]);
const allBindings = (a: ThemeAssignments): ThemeBinding[] => [...(a.app ? [a.app] : []), ...Object.values(a.workspaces), ...Object.values(a.clients)];
const isRev = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function cleanRef(v: unknown): ThemeRef | undefined {
  if (!isObj(v) || typeof v.themeId !== 'string' || typeof v.revision !== 'string' || !THEME_ID_RE.test(v.themeId) || !REVISION_ID_RE.test(v.revision)) return undefined;
  return { themeId: v.themeId, revision: v.revision };
}
function cleanBinding(v: unknown): ThemeBinding | undefined {
  if (!isObj(v)) return undefined;
  if (v.mode === 'fixed') {
    const ref = cleanRef(v.ref);
    return ref ? { mode: 'fixed', ref } : undefined;
  }
  if (v.mode === 'system') {
    const dark = cleanRef(v.dark), light = cleanRef(v.light);
    return dark && light ? { mode: 'system', dark, light } : undefined;
  }
  return undefined;
}
function appearanceOrThrow(raw: unknown): ThemeAppearance {
  const checked = checkAppearance(raw);
  if (!checked.ok) throw coded(checked.errors.join(' '), 'BAD_REQUEST', { issues: checked.errors });
  return checked.value;
}
const workspaceKey = (id: unknown): string => {
  if (typeof id !== 'string' || !WS_ID_RE.test(id) || id === '__proto__') throw coded('Invalid workspace id', 'BAD_REQUEST');
  return id;
};
const profileKey = (p: unknown): ClientProfile => {
  if (typeof p !== 'string' || !PROFILE_RE.test(p)) throw coded('Invalid client profile', 'BAD_REQUEST');
  return p as ClientProfile;
};
const newThemeId = () => `t-${randomBytes(6).toString('hex')}`;
const newRevisionId = () => `r-${randomBytes(6).toString('hex')}`;

/**
 * Themes (Theme Studio, 2026-11-20; shared/themes.ts is the contract): the owner's custom themes, every saved revision a
 * scope still uses, and which theme each scope shows, in one file (data/themes/state.json), so saving a theme and applying
 * it is one atomic write and an assignment never names a revision that is not there. Patterned on WorkspaceStore: every
 * write keeps the previous good file as state.json.bak; a damaged file is kept beside it under a new name and the backup
 * (or nothing) loaded; a newer build's file is left untouched and every change is refused. A record a readable file holds
 * that this build cannot check is never dropped: it moves to `quarantine` on disk and stays out of the library.
 *
 * Every change is made on a copy of the state and written once; a refusal anywhere leaves the state and the file as they
 * were. A change sent with an operation id that was already done returns what the first one made and writes nothing.
 */
export class ThemeStore {
  readonly dir: string;
  readonly file: string;
  readonly bak: string;
  private state: ThemesFile;
  private recovery?: string;
  readOnly?: string;
  private readonly listeners = new Set<(rev: number) => void>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'themes');
    this.file = path.join(this.dir, 'state.json');
    this.bak = `${this.file}.bak`;
    this.state = this.load();
  }

  private load(): ThemesFile {
    if (!fs.existsSync(this.file)) return emptyFile();
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      return this.recoverFrom(`The saved themes could not be read (${(err as Error).message}).`);
    }
    const version = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (typeof version === 'number' && version > THEMES_STORE_VERSION) {
      // a newer build wrote this: leave it exactly as it is and save nothing
      this.readOnly = `The saved themes were written by a newer Lattice Aspect (schema ${version}). They are kept untouched, and changes here are not saved.`;
      return this.readBackup() ?? emptyFile();
    }
    let normal: ReturnType<typeof normalize>;
    try {
      normal = normalize(raw);
    } catch (err) {
      return this.recoverFrom(`The saved themes were not usable (${(err as Error).message}).`);
    }
    // a record this build could not check moves to the quarantine on disk now (the backup keeps the file as it was)
    if (normal.quarantined) {
      try {
        this.write(normal.file);
      } catch {
        // the records are still in the file where they were; the next save moves them
      }
    }
    return normal.file;
  }

  private readBackup(): ThemesFile | undefined {
    try {
      if (!fs.existsSync(this.bak)) return undefined;
      const raw = JSON.parse(fs.readFileSync(this.bak, 'utf8'));
      if (typeof raw?.schemaVersion === 'number' && raw.schemaVersion > THEMES_STORE_VERSION) return undefined;
      return normalize(raw).file;
    } catch {
      return undefined;
    }
  }

  /** Keeps the unusable file under a new name, then starts from the last good backup (or only the built-ins). */
  private recoverFrom(reason: string): ThemesFile {
    let keptAs: string | undefined = `${this.file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(this.file, keptAs);
    } catch {
      keptAs = undefined;
    }
    const fromBak = this.readBackup();
    this.recovery = `${reason} ${fromBak ? 'The last good copy was restored.' : 'Starting with only the built-in themes.'}${keptAs ? ` The unreadable file was kept as ${path.basename(keptAs)}.` : ''}`;
    return fromBak ?? emptyFile();
  }

  private write(d: ThemesFile): void {
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        fs.copyFileSync(this.file, this.bak);
      } catch {
        // the backup is best effort; the write itself is still atomic
      }
    }
    writeJsonAtomic(this.file, d);
  }

  private requireWritable(): void {
    if (this.readOnly) throw coded(this.readOnly, 'READ_ONLY');
  }

  /** Called after every successful write with the file's new revision (the live stream's `themes` message). */
  onChange(fn: (rev: number) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Names only. An agent listing themes must leave the owner's one-time recovery notice for their page. */
  names(): Array<{ id: string; name: string }> {
    return libraryOf(this.state).map(({ id, name }) => ({ id, name }));
  }

  preview(themeId: string) {
    const theme = libraryOf(this.state).find(t => t.id === themeId);
    const revision = theme?.revisions[theme.current];
    return theme && revision ? { id: theme.id, name: theme.name, revision: revision.id, appearance: revision.appearance } : undefined;
  }

  /** The revision the person would apply to a workspace; reading a proposal never consumes the recovery notice. */
  workspaceChoice(themeId: string) {
    const theme = libraryOf(this.state).find(t => t.id === themeId);
    return theme ? { name: theme.name, ref: { themeId, revision: theme.current }, baseRev: this.state.assignments.rev } : undefined;
  }

  /** The library and the assignments as one profile reads them. The recovery sentence is said once. */
  payload(profile: ClientProfile): ThemesPayload {
    const out: ThemesPayload = { schemaVersion: THEMES_STORE_VERSION, themes: libraryOf(this.state), assignments: clone(this.state.assignments), profile, ...(this.readOnly ? { readOnly: true } : {}), ...(this.recovery ? { recovery: this.recovery } : {}) };
    this.recovery = undefined;
    return out;
  }

  /** A new custom theme from an appearance (a blank start, a copy of a built-in or of another theme). */
  create(input: CreateThemeInput): ThemeRecord {
    this.requireWritable();
    const op = this.replayed('create', input.opId);
    if (op) return this.themeOf(op);
    const d = this.draft();
    const record = createIn(d, input, nowIso());
    this.commit(d, { kind: 'create', id: input.opId, themeId: record.id });
    return clone(record);
  }

  /** A new immutable revision of a custom theme becomes its current one, if nobody saved it since `baseRev`. */
  saveRevision(themeId: string, input: SaveRevisionInput): ThemeRecord {
    this.requireWritable();
    const op = this.replayed('save', input.opId);
    if (op) return this.themeOf(op);
    const d = this.draft();
    const record = reviseIn(d, themeId, input, nowIso());
    this.commit(d, { kind: 'save', id: input.opId, themeId });
    return clone(record);
  }

  /** The name, description or favourite mark. A built-in takes only the favourite mark. */
  patch(themeId: string, input: { baseRev: number; name?: unknown; description?: unknown; favorite?: boolean }): ThemeRecord {
    this.requireWritable();
    const d = this.draft();
    if (isBuiltinId(themeId)) {
      if (input.name !== undefined || input.description !== undefined) throw coded('Built-in themes cannot be renamed. Save a copy instead.', 'BAD_REQUEST');
      if (input.baseRev !== 0) throw coded('This theme was changed elsewhere since it was opened.', 'CONFLICT', { current: libraryOf(d).find((t) => t.id === themeId) });
      if (input.favorite !== undefined) d.favorites = input.favorite ? [...d.favorites.filter((f) => f !== themeId), themeId] : d.favorites.filter((f) => f !== themeId);
      this.commit(d);
      return libraryOf(d).find((t) => t.id === themeId)!;
    }
    const record = own(d.themes, themeId);
    if (!record) throw coded('Theme not found', 'NOT_FOUND');
    if (input.baseRev !== record.rev) throw coded('This theme was changed elsewhere since it was opened.', 'CONFLICT', { current: clone(record) });
    describeIn(record, input);
    if (input.favorite === true) record.favorite = true;
    else if (input.favorite === false) delete record.favorite;
    record.rev += 1;
    record.updatedAt = nowIso();
    this.commit(d);
    return clone(record);
  }

  /**
   * Removes a custom theme. One still assigned somewhere is refused with where (IN_USE) unless a replacement is named:
   * `inherit` clears those choices (a scope that follows the system and uses it on one side is cleared whole), a theme
   * revision takes their place. The repair and the removal are one write.
   */
  remove(themeId: string, input: { replacement?: ThemeRef | 'inherit'; opId?: string } = {}): { removed: string; assignments: ThemeAssignments } {
    this.requireWritable();
    if (this.replayed('remove', input.opId)) return { removed: themeId, assignments: clone(this.state.assignments) };
    if (isBuiltinId(themeId)) throw coded('Built-in themes cannot be removed.', 'BAD_REQUEST');
    const d = this.draft(), at = nowIso();
    const record = own(d.themes, themeId);
    if (!record) throw coded('Theme not found', 'NOT_FOUND');
    const uses = usesOf(d.assignments, themeId);
    if (uses.length) {
      const repl = input.replacement;
      if (repl === undefined) throw coded(`“${record.name}” is in use. Choose what those places show instead, or let them inherit.`, 'IN_USE', { uses });
      let to: ThemeRef | undefined;
      if (repl !== 'inherit') {
        to = cleanRef(repl);
        if (!to || to.themeId === themeId) throw coded('Choose another theme to show instead.', 'BAD_REQUEST');
        pinIn(d, to, at);
      }
      const hit = (r: ThemeRef) => r.themeId === themeId;
      const fix = (b: ThemeBinding): ThemeBinding | undefined => {
        if (!refsOf(b).some(hit)) return b;
        if (!to) return undefined;
        return b.mode === 'fixed' ? { mode: 'fixed', ref: to } : { mode: 'system', dark: hit(b.dark) ? to : b.dark, light: hit(b.light) ? to : b.light };
      };
      const a = d.assignments;
      if (a.app) {
        const next = fix(a.app);
        if (next) a.app = next;
        else delete a.app;
      }
      for (const map of [a.workspaces, a.clients]) {
        for (const [key, b] of Object.entries(map)) {
          const next = fix(b);
          if (next) map[key] = next;
          else delete map[key];
        }
      }
      a.rev += 1;
    }
    delete d.themes[themeId];
    this.commit(d, { kind: 'remove', id: input.opId, themeId });
    return { removed: themeId, assignments: clone(d.assignments) };
  }

  /**
   * Sets (or with null clears) what one scope shows. `client` is always the profile the service derived for the request;
   * nothing names another. A built-in's current revision is frozen as a snapshot so a later upgrade keeps this look.
   */
  assign(scope: ThemeScope, binding: ThemeBinding | null, at: { profile: ClientProfile; baseRev: number; opId?: string }): ThemeAssignments {
    this.requireWritable();
    if (this.replayed('assign', at.opId)) return clone(this.state.assignments);
    const d = this.draft();
    bindIn(d, scope, binding, at.profile, at.baseRev, nowIso());
    this.commit(d, { kind: 'assign', id: at.opId });
    return clone(d.assignments);
  }

  resetScope(scope: ThemeScope, profile: ClientProfile, baseRev: number): ThemeAssignments {
    return this.assign(scope, null, { profile, baseRev });
  }

  /**
   * Save (a new theme, or a new revision of one) and apply it to a scope, all in one write: the scope shows the new
   * revision, fixed, or when `follow` is given and the scope follows the system, on that side only.
   */
  saveAndApply(input: SaveAndApplyInput, profile: ClientProfile): { theme: ThemeRecord; assignments: ThemeAssignments } {
    this.requireWritable();
    const op = this.replayed('save-and-apply', input.opId);
    if (op) return { theme: this.themeOf(op), assignments: clone(this.state.assignments) };
    const d = this.draft(), at = nowIso();
    let theme: ThemeRecord;
    if (input.themeId !== undefined) {
      if (!isRev(input.baseRev)) throw coded('Saving over a theme needs the revision it was opened at.', 'BAD_REQUEST');
      theme = reviseIn(d, input.themeId, { baseRev: input.baseRev, appearance: input.appearance, name: input.name, description: input.description }, at);
    } else theme = createIn(d, input, at);
    const ref: ThemeRef = { themeId: theme.id, revision: theme.current };
    let binding: ThemeBinding = { mode: 'fixed', ref };
    if (input.follow) {
      if (input.follow.side !== 'dark' && input.follow.side !== 'light') throw coded('The side is dark or light.', 'BAD_REQUEST');
      const cur = bindingAt(d.assignments, input.scope, profile);
      if (cur?.mode === 'system') binding = { ...cur, [input.follow.side]: ref };
    }
    bindIn(d, input.scope, binding, profile, input.assignmentsRev, at);
    this.commit(d, { kind: 'save-and-apply', id: input.opId, themeId: theme.id });
    return { theme: clone(theme), assignments: clone(d.assignments) };
  }

  /**
   * A theme file's text: a new custom theme (its name made unique with " (imported)"), or with `replace` a new revision
   * of that custom theme. Importing never applies anything.
   */
  importTheme(text: string, input: { replace?: { themeId: string; baseRev: number }; opId?: string } = {}): ThemeRecord {
    this.requireWritable();
    const op = this.replayed('import', input.opId);
    if (op) return this.themeOf(op);
    if (typeof text !== 'string') throw coded('The file is empty.', 'BAD_REQUEST');
    if (Buffer.byteLength(text, 'utf8') > THEME_FILE_MAX_BYTES) throw coded(`A theme file is at most ${THEME_FILE_MAX_BYTES / 1024} KB. Nothing was imported.`, 'TOO_LARGE');
    const parsed = parseThemeFile(text);
    if (!parsed.ok) throw coded(parsed.errors.join(' '), 'BAD_REQUEST', { issues: parsed.errors });
    const file = parsed.value, d = this.draft(), at = nowIso();
    let record: ThemeRecord;
    if (input.replace) record = reviseIn(d, input.replace.themeId, { baseRev: input.replace.baseRev, appearance: file.theme }, at);
    else {
      const taken = new Set(libraryOf(d).map((t) => t.name.toLowerCase()));
      record = createIn(d, { name: uniqueName(file.name, taken), description: file.description, author: file.author, appearance: file.theme }, at);
    }
    this.commit(d, { kind: 'import', id: input.opId, themeId: record.id });
    return clone(record);
  }

  /** One saved revision as a theme file (the current one unless named): the appearance and its name, nothing else. */
  exportTheme(themeId: string, revision?: string): { filename: string; text: string } {
    const record = libraryOf(this.state).find((t) => t.id === themeId);
    if (!record) throw coded('Theme not found', 'NOT_FOUND');
    const rev = own(record.revisions, revision ?? record.current);
    if (!rev) throw coded('That revision of the theme is no longer kept.', 'NOT_FOUND');
    const stem = record.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'theme';
    return { filename: `${stem}${THEME_FILE_EXT}`, text: exportThemeFile(record, rev.appearance) };
  }

  /**
   * The look this profile chose before Theme Studio (kept in its browser storage), carried over once. Recorded per
   * profile: a second call changes nothing and answers as the first. Constellation or Ember becomes this profile's own
   * choice when it has none (applied), and is only recorded when it has one (kept). The application default is never
   * touched.
   */
  migrateLegacy(profile: ClientProfile, legacy: { identity?: string; frame?: string }): { outcome: LegacyOutcome; assignments: ThemeAssignments } {
    this.requireWritable();
    const key = profileKey(profile);
    const done = own(this.state.legacy, key);
    if (done) return { outcome: done.outcome, assignments: clone(this.state.assignments) };
    const identity = cleanThemeText(legacy.identity, 32), frame = cleanThemeText(legacy.frame, 8);
    const d = this.draft(), at = nowIso();
    let outcome: LegacyOutcome = 'none';
    const chosen = identity === 'constellation' || identity === 'ember' ? builtinTheme(identity) : undefined;
    if (chosen) {
      if (own(d.assignments.clients, key)) outcome = 'kept';
      else {
        const ref: ThemeRef = { themeId: chosen.id, revision: builtinRevision(chosen) };
        pinIn(d, ref, at);
        d.assignments.clients[key] = { mode: 'fixed', ref };
        d.assignments.rev += 1;
        outcome = 'applied';
      }
    }
    d.legacy[key] = { ...(identity ? { identity } : {}), ...(frame ? { frame } : {}), at, outcome };
    const entries = Object.entries(d.legacy);
    if (entries.length > LEGACY_MAX) d.legacy = Object.fromEntries(entries.sort((x, y) => x[1].at.localeCompare(y[1].at)).slice(-LEGACY_MAX));
    this.commit(d);
    return { outcome, assignments: clone(d.assignments) };
  }

  /* ---------------------------------------------------------------- internals */

  private draft(): ThemesFile {
    return clone(this.state);
  }

  /** The first call's answer when this operation id was already done; undefined when it is new. */
  private replayed(kind: string, opId: string | undefined): OpRef | undefined {
    if (opId === undefined) return undefined;
    if (typeof opId !== 'string' || !THEME_OP_ID_RE.test(opId)) throw coded('Invalid operation id', 'BAD_REQUEST');
    const found = this.state.ops.find((o) => o.id === opId);
    if (!found) return undefined;
    const ref = found.result as OpRef | undefined;
    if (ref?.kind !== kind) throw coded('That operation id was already used for another change.', 'CONFLICT');
    return ref;
  }

  private themeOf(op: OpRef): ThemeRecord {
    const record = op.themeId ? own(this.state.themes, op.themeId) : undefined;
    if (!record) throw coded('The theme this change made is no longer in the library.', 'NOT_FOUND');
    return clone(record);
  }

  /** Prunes, records the operation, raises the revision and writes once; the state changes only when the write did. */
  private commit(d: ThemesFile, op?: { kind: string; id?: string; themeId?: string }): void {
    prune(d);
    if (op?.id) d.ops = [...d.ops.filter((o) => o.id !== op.id), { id: op.id, at: nowIso(), result: { kind: op.kind, ...(op.themeId ? { themeId: op.themeId } : {}) } }].slice(-THEME_LIMITS.ops);
    d.revision += 1;
    d.updatedAt = nowIso();
    this.write(d);
    this.state = d;
    for (const fn of this.listeners) {
      try {
        fn(d.revision);
      } catch {
        // one listener's problem
      }
    }
  }
}

/* ---------------------------------------------------------------- changes on a draft */

function describeIn(record: ThemeRecord, input: { name?: unknown; description?: unknown }): void {
  if (input.name !== undefined) {
    const name = cleanThemeName(input.name);
    if (!name) throw coded('A theme needs a name.', 'BAD_REQUEST');
    record.name = name;
  }
  if (input.description !== undefined) {
    const description = cleanThemeText(input.description, THEME_LIMITS.description);
    if (description) record.description = description;
    else delete record.description;
  }
}

function createIn(d: ThemesFile, input: Omit<CreateThemeInput, 'opId'>, at: string): ThemeRecord {
  const name = cleanThemeName(input.name);
  if (!name) throw coded('A theme needs a name.', 'BAD_REQUEST');
  const appearance = appearanceOrThrow(input.appearance);
  if (Object.keys(d.themes).length >= THEME_LIMITS.themes) throw coded(`At most ${THEME_LIMITS.themes} themes. Remove one first.`, 'BAD_REQUEST');
  let base: ThemeRef | undefined;
  if (input.base !== undefined) {
    base = cleanRef(input.base);
    if (!base) throw coded('Invalid base theme', 'BAD_REQUEST');
  }
  let id = newThemeId();
  while (own(d.themes, id)) id = newThemeId();
  const rid = newRevisionId();
  const description = cleanThemeText(input.description, THEME_LIMITS.description), author = cleanThemeText(input.author, THEME_LIMITS.author);
  const record: ThemeRecord = {
    id, name, ...(description ? { description } : {}), ...(author ? { author } : {}), origin: 'custom', current: rid, rev: 1,
    revisions: { [rid]: { id: rid, createdAt: at, appearance, ...(base ? { base } : {}) } }, createdAt: at, updatedAt: at,
  };
  d.themes[id] = record;
  return record;
}

function reviseIn(d: ThemesFile, themeId: string, input: Omit<SaveRevisionInput, 'opId'>, at: string): ThemeRecord {
  if (isBuiltinId(themeId)) throw coded('Built-in themes cannot be changed. Save a copy instead.', 'BAD_REQUEST');
  const record = typeof themeId === 'string' ? own(d.themes, themeId) : undefined;
  if (!record) throw coded('Theme not found', 'NOT_FOUND');
  if (input.baseRev !== record.rev) throw coded('This theme was changed elsewhere since it was opened.', 'CONFLICT', { current: clone(record) });
  const appearance = appearanceOrThrow(input.appearance);
  describeIn(record, input);
  let rid = newRevisionId();
  while (own(record.revisions, rid)) rid = newRevisionId();
  const revision: ThemeRevision = { id: rid, createdAt: at, appearance, base: { themeId: record.id, revision: record.current } };
  record.revisions[rid] = revision;
  record.current = rid;
  record.rev += 1;
  record.updatedAt = at;
  return record;
}

/** The binding a scope has now, if any. */
function bindingAt(a: ThemeAssignments, scope: ThemeScope, profile: ClientProfile): ThemeBinding | undefined {
  if (scope.scope === 'app') return a.app;
  if (scope.scope === 'workspace') return own(a.workspaces, workspaceKey(scope.workspaceId));
  return own(a.clients, profileKey(profile));
}

function bindIn(d: ThemesFile, scope: ThemeScope, raw: ThemeBinding | null, profile: ClientProfile, baseRev: number, at: string): void {
  const a = d.assignments;
  if (baseRev !== a.rev) throw coded('The theme choices were changed elsewhere since they were loaded.', 'CONFLICT', { current: clone(a) });
  let binding: ThemeBinding | undefined;
  if (raw !== null) {
    binding = cleanBinding(raw);
    if (!binding) throw coded('Invalid theme choice', 'BAD_REQUEST');
    for (const ref of refsOf(binding)) pinIn(d, ref, at);
  }
  if (scope?.scope === 'app') {
    if (binding) a.app = binding;
    else delete a.app;
  } else if (scope?.scope === 'workspace') {
    const key = workspaceKey(scope.workspaceId);
    if (binding) a.workspaces[key] = binding;
    else delete a.workspaces[key];
  } else if (scope?.scope === 'client') {
    const key = profileKey(profile);
    if (binding) a.clients[key] = binding;
    else delete a.clients[key];
  } else throw coded('Invalid scope', 'BAD_REQUEST');
  a.rev += 1;
}

/** Checks a reference exists; a built-in's current revision is frozen as a snapshot so an upgrade keeps this look. */
function pinIn(d: ThemesFile, ref: ThemeRef, at: string): void {
  const b = builtinTheme(ref.themeId);
  if (b && builtinRevision(b) === ref.revision) {
    const key = snapKey(ref);
    if (!own(d.snapshots, key)) d.snapshots[key] = { themeId: b.id, revision: ref.revision, name: b.name, appearance: clone(b.appearance), at };
    return;
  }
  const theme = own(d.themes, ref.themeId);
  if (theme && own(theme.revisions, ref.revision)) return;
  if (own(d.snapshots, snapKey(ref))) return;
  throw coded('That theme or revision is not in the library.', 'NOT_FOUND');
}

/**
 * Keeps what something still needs: every snapshot an assignment names, and of each custom theme its current revision,
 * every revision an assignment names and the newest THEME_LIMITS.revisionsKept others.
 */
function prune(d: ThemesFile): void {
  const used = new Set(allBindings(d.assignments).flatMap(refsOf).map(snapKey));
  for (const key of Object.keys(d.snapshots)) if (!used.has(key)) delete d.snapshots[key];
  for (const t of Object.values(d.themes)) {
    const others = Object.keys(t.revisions).filter((id) => id !== t.current && !used.has(`${t.id}@${id}`));
    for (const id of others.slice(0, Math.max(0, others.length - THEME_LIMITS.revisionsKept))) delete t.revisions[id];
  }
  const favs = new Set(d.favorites.filter(isBuiltinId));
  d.favorites = [...favs];
}

function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? ' (imported)' : ` (imported ${i})`;
    const candidate = `${name.slice(0, THEME_LIMITS.name - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * The library a page reads: the built-ins first (each with any older revision of it a snapshot still holds, so a pinned
 * older built-in still renders), a built-in this build no longer ships but a snapshot holds, then the custom themes by name.
 */
function libraryOf(d: ThemesFile): ThemeRecord[] {
  const snaps = Object.values(d.snapshots);
  const favs = new Set(d.favorites);
  const builtins = builtinRecords().map((r) => {
    for (const s of snaps) if (s.themeId === r.id && !own(r.revisions, s.revision)) r.revisions[s.revision] = { id: s.revision, createdAt: s.at, appearance: s.appearance };
    return favs.has(r.id) ? { ...r, favorite: true } : r;
  });
  const gone = new Map<string, ThemeRecord>();
  for (const s of snaps) {
    if (isBuiltinId(s.themeId) || own(d.themes, s.themeId)) continue;
    const r = gone.get(s.themeId) ?? { id: s.themeId, name: s.name, origin: 'builtin' as const, current: s.revision, rev: 0, revisions: {}, createdAt: s.at, updatedAt: s.at };
    r.revisions[s.revision] = { id: s.revision, createdAt: s.at, appearance: s.appearance };
    gone.set(s.themeId, r);
  }
  const custom = Object.values(d.themes).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return clone([...builtins, ...gone.values(), ...custom]);
}

/* ---------------------------------------------------------------- reading the file */

/** A custom theme record from the file, rebuilt from what checks; a string says why it does not. */
function checkRecord(key: string, v: unknown): ThemeRecord | string {
  if (!THEME_ID_RE.test(key) || isBuiltinId(key)) return 'not a custom theme id';
  if (!isObj(v) || v.id !== key) return 'not a theme record';
  const name = cleanThemeName(v.name);
  if (!name) return 'it has no name';
  if (typeof v.rev !== 'number' || !Number.isInteger(v.rev) || v.rev < 1) return 'it has no save count';
  if (!isObj(v.revisions)) return 'it has no revisions';
  const revisions: Record<string, ThemeRevision> = {};
  for (const [rid, r] of Object.entries(v.revisions)) {
    if (!REVISION_ID_RE.test(rid) || !isObj(r) || r.id !== rid) return `revision ${rid.slice(0, 60)} is malformed`;
    const checked = checkAppearance(r.appearance);
    if (!checked.ok) return `revision ${rid}: ${checked.errors.join(' ')}`;
    const base = cleanRef(r.base);
    revisions[rid] = { id: rid, createdAt: typeof r.createdAt === 'string' ? r.createdAt : nowIso(), appearance: checked.value, ...(base ? { base } : {}) };
  }
  if (typeof v.current !== 'string' || !own(revisions, v.current)) return 'its current revision is missing';
  const description = cleanThemeText(v.description, THEME_LIMITS.description), author = cleanThemeText(v.author, THEME_LIMITS.author);
  const createdAt = typeof v.createdAt === 'string' ? v.createdAt : nowIso();
  return {
    id: key, name, ...(description ? { description } : {}), ...(author ? { author } : {}), origin: 'custom', ...(v.favorite === true ? { favorite: true } : {}),
    current: v.current, rev: v.rev, revisions, createdAt, updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : createdAt,
  };
}

function checkSnapshot(key: string, v: unknown): ThemeSnapshot | string {
  if (!isObj(v)) return 'not a snapshot';
  const ref = cleanRef(v);
  if (!ref || snapKey(ref) !== key) return 'its theme or revision id is malformed';
  const checked = checkAppearance(v.appearance);
  if (!checked.ok) return checked.errors.join(' ');
  return { themeId: ref.themeId, revision: ref.revision, name: cleanThemeName(v.name) ?? ref.themeId, appearance: checked.value, at: typeof v.at === 'string' ? v.at : nowIso() };
}

/** Rebuilds a stored state with every part checked. A theme or snapshot that fails is quarantined, never dropped. */
function normalize(raw: unknown): { file: ThemesFile; quarantined: number } {
  if (!isObj(raw)) throw new Error('not an object');
  const at = nowIso(), file = emptyFile();
  file.revision = isRev(raw.revision) ? raw.revision : 0;
  if (typeof raw.updatedAt === 'string') file.updatedAt = raw.updatedAt;
  const quarantine: ThemesFile['quarantine'] = [];
  for (const q of Array.isArray(raw.quarantine) ? raw.quarantine : []) if (isObj(q) && typeof q.at === 'string' && typeof q.reason === 'string') quarantine.push({ at: q.at, reason: q.reason.slice(0, 600), raw: q.raw });
  let quarantined = 0;
  const hold = (reason: string, value: unknown) => { quarantine.push({ at, reason: reason.slice(0, 600), raw: value }); quarantined++; };
  for (const [key, value] of isObj(raw.themes) ? Object.entries(raw.themes) : []) {
    const checked = checkRecord(key, value);
    if (typeof checked === 'string') hold(`Theme ${key.slice(0, 60)}: ${checked}`, value);
    else file.themes[key] = checked;
  }
  for (const [key, value] of isObj(raw.snapshots) ? Object.entries(raw.snapshots) : []) {
    const checked = checkSnapshot(key, value);
    if (typeof checked === 'string') hold(`Snapshot ${key.slice(0, 100)}: ${checked}`, value);
    else file.snapshots[key] = checked;
  }
  file.quarantine = quarantine.slice(-QUARANTINE_MAX);
  const a = isObj(raw.assignments) ? raw.assignments : {};
  file.assignments.rev = isRev(a.rev) ? a.rev : 0;
  const app = cleanBinding(a.app);
  if (app) file.assignments.app = app;
  for (const [key, b] of isObj(a.workspaces) ? Object.entries(a.workspaces) : []) {
    const binding = cleanBinding(b);
    if (binding && WS_ID_RE.test(key) && key !== '__proto__') file.assignments.workspaces[key] = binding;
  }
  for (const [key, b] of isObj(a.clients) ? Object.entries(a.clients) : []) {
    const binding = cleanBinding(b);
    if (binding && PROFILE_RE.test(key)) file.assignments.clients[key] = binding;
  }
  for (const [key, l] of isObj(raw.legacy) ? Object.entries(raw.legacy) : []) {
    if (!PROFILE_RE.test(key) || !isObj(l) || typeof l.at !== 'string' || !['applied', 'kept', 'none'].includes(l.outcome as string)) continue;
    const identity = cleanThemeText(l.identity, 32), frame = cleanThemeText(l.frame, 8);
    file.legacy[key] = { ...(identity ? { identity } : {}), ...(frame ? { frame } : {}), at: l.at, outcome: l.outcome as LegacyOutcome };
  }
  file.favorites = [...new Set((Array.isArray(raw.favorites) ? raw.favorites : []).filter((f): f is string => typeof f === 'string' && THEME_ID_RE.test(f)))].slice(0, THEME_LIMITS.themes);
  file.ops = (Array.isArray(raw.ops) ? raw.ops : []).filter((o): o is { id: string; at: string; result: unknown } => isObj(o) && typeof o.id === 'string' && THEME_OP_ID_RE.test(o.id) && typeof o.at === 'string').map((o) => ({ id: o.id, at: o.at, result: o.result })).slice(-THEME_LIMITS.ops);
  return { file, quarantined };
}
