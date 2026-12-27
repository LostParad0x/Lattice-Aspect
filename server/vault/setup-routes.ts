import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { climbsOut } from '../lib/paths.js';
import { readConfigFile, writeConfigValues } from '../config/file.js';
import { checkConfig } from '../config/schema.js';
import { CONFIG_VERSION } from '../config/migrations.js';
import { resolveVaultLayout } from './layout.js';
import { STARTER_LAYOUT, starterAreas } from './starter.js';
import { checkVaultFolder, requireOwnerPage, saveVaultChoice, type ConfigEntry } from '../setup/routes.js';
import { ESSENTIALS_PARTS, foldName, resolveVaultLayout as resolveVaultAreas, vaultSegments, VAULT_LAYOUT_LIMITS, type EssentialsPart, type VaultLayout as AreaLayout } from '../../shared/vault-areas.js';
import { APPLIES_NEXT_START, guessVaultLayout, vaultSetupSaveSchema, type ReadingLayout, type VaultSetupLayouts, type VaultSetupSaveInput, type VaultSetupSaveResult, type VaultSetupStatus } from '../../shared/vault-setup.js';

/**
 * Vault settings' routes (upgrade plan 2.6, 2026-11-10; shared/vault-setup.ts). GET says which vault this start reads,
 * a folder saved for the next start, both layouts in force with what was wrong in them, and the vault's top level (its
 * folder names and top-level notes, bounded) with a guessed layout. POST saves a vault folder (through the first-run
 * setup's own code, saveVaultChoice), the layouts, or both, and holds what every owner change holds: the page key, the
 * app's own Origin and this start's approval token.
 *
 * Everything is checked before anything is written: a refused request writes nothing, in the vault or in
 * data/config.json. The layouts are checked by the validators the next start reads them with (vault/layout.ts,
 * shared/vault-areas.ts and the config schema), and against the vault on disk: a path outside the vault, a file named
 * as a folder, a folder named as a note and a link that leads out of the vault are refused, each in words. A folder the
 * vault does not have yet is saved with a warning: it reads as missing until it is there. Nothing is renamed, moved or
 * created in an existing vault. The file is copied first and written once (config/file.ts writeConfigValues), and the
 * vault service and the trust model read it from the next start.
 */

const MAX_FOLDERS = 200, MAX_NOTES = 100, MAX_INSIDE = 40, MAX_WARNINGS = 30, MAX_READING_ESSENTIALS = 40;

export function registerVaultSetupRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { return c.json(await fn(c)); } catch (error) { return fail(c, error); }
  };

  api.get('/vault/setup', wrap(() => vaultSetupStatus(ctx)));

  api.post('/vault/setup', wrap(async (c): Promise<VaultSetupSaveResult> => {
    requireOwnerPage(c, ctx);
    const input = await readInput(c);
    if (!input.vault && !input.reading && !input.areas) throw coded('Nothing to save: name a vault folder, a layout, or both. Nothing was saved.', 'BAD_REQUEST');
    if (input.vault?.kind === 'starter' && (input.reading || input.areas)) throw coded('A starter vault is saved with its own layout. Make it first, then change the layout here. Nothing was saved.', 'BAD_REQUEST');
    // the vault the layout is checked against: the one named in this request, else the one the next start reads
    const root = input.vault ? checkVaultFolder(input.vault) : targetOf(ctx).path;
    const check = checkLayouts(input, root);
    if (check.refusals.length) throw coded(`${check.refusals.join(' ')} Nothing was saved.`, 'BAD_REQUEST', { issues: check.refusals });
    let vault: VaultSetupSaveResult['vault'], backup: string | undefined;
    if (input.vault) {
      vault = saveVaultChoice(ctx, input.vault, { by: 'vault-settings', extra: check.entries });
      backup = vault.backup;
    } else {
      try { backup = writeConfigValues(ctx.config.dataDir, check.entries).backup; } catch (error) { throw coded((error as Error).message, 'CONFLICT'); }
    }
    const saved: VaultSetupSaveResult['saved'] = [...(input.vault ? ['vault' as const] : []), ...(input.reading ? ['reading' as const] : []), ...(input.areas ? ['areas' as const] : [])];
    if (check.reading || check.areas) ctx.store.appendEvent({ type: 'vault.layout', entityType: 'preference', entityId: 'vault', actor: { kind: 'user', name: 'user' }, summary: layoutSummary(check.reading, check.areas).slice(0, 1500) });
    const what = [vault ? `the vault folder ${vault.path}` : '', input.vault?.kind === 'starter' ? 'its starter layout' : '', check.reading || check.areas ? (vault ? 'its layout' : 'the vault layout') : ''].filter(Boolean).join(' and ');
    return { saved, ...(vault ? { vault } : {}), ...(backup ? { backup } : {}), warnings: check.warnings, message: `Saved ${what}. ${APPLIES_NEXT_START}`, status: vaultSetupStatus(ctx) };
  }));
}

async function readInput(c: Context): Promise<VaultSetupSaveInput> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw coded('The request must be JSON. Nothing was saved.', 'BAD_REQUEST'); }
  const parsed = vaultSetupSaveSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'the request'}: ${i.message}`);
    throw coded(`The settings could not be read (${issues.slice(0, 5).join('; ')}). Nothing was saved.`, 'BAD_REQUEST', { issues });
  }
  return parsed.data;
}

// ------------------------------------------------------------------ what GET answers

const isDir = (p: string | null | undefined): p is string => { if (!p) return false; try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const byName = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

/** The vault a folder saved for the next start would replace, and the one the layout is edited for. */
function targetOf(ctx: Pick<AppContext, 'config'>): { current: string | null; saved?: string; path: string | null } {
  const current = ctx.config.vaultPath;
  const file = readConfigFile(ctx.config.dataDir).config.vaultPath?.trim() || undefined;
  const fileAbs = file ? path.resolve(file.replace(/^"(.*)"$/, '$1')) : undefined;
  const saved = fileAbs && (!current || fileAbs !== path.resolve(current)) ? fileAbs : undefined;
  return { current, ...(saved ? { saved } : {}), path: saved ?? current };
}

/** A vault's top level: its folder names and top-level markdown notes, without hidden entries (.obsidian, .git), bounded. */
export function vaultTopLevel(root: string): { folders: string[]; notes: string[]; truncated: boolean } {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return { folders: [], notes: [], truncated: false }; }
  const folders: string[] = [], notes: string[] = [];
  let truncated = false;
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    let dir = e.isDirectory(), file = e.isFile();
    if (e.isSymbolicLink()) { try { const st = fs.statSync(path.join(root, e.name)); dir = st.isDirectory(); file = st.isFile(); } catch { continue; } }
    if (dir) { if (folders.length < MAX_FOLDERS) folders.push(e.name); else truncated = true; }
    else if (file && /\.md$/i.test(e.name)) { if (notes.length < MAX_NOTES) notes.push(e.name); else truncated = true; }
  }
  return { folders: folders.sort(byName), notes: notes.sort(byName), truncated };
}

function notesIn(root: string, folder: string): string[] {
  try {
    return fs.readdirSync(path.join(root, folder), { withFileTypes: true }).filter((e) => e.isFile() && /\.md$/i.test(e.name) && !e.name.startsWith('.')).map((e) => e.name).sort(byName).slice(0, MAX_INSIDE);
  } catch { return []; }
}

const canonReading = (l: ReadingLayout): ReadingLayout => ({ projects: l.projects ?? null, decisions: l.decisions ?? null, timeline: l.timeline ?? null, essentials: [...l.essentials] });
const canonAreas = (l: AreaLayout): AreaLayout => ({ essentials: l.essentials.map((e) => ({ path: e.path, part: e.part })), projects: l.projects.map((p) => ({ folder: p.folder, ...(p.suffix ? { suffix: p.suffix } : {}) })) });
const sameLayouts = (a: VaultSetupLayouts, b: VaultSetupLayouts) => JSON.stringify([canonReading(a.reading), canonAreas(a.areas)]) === JSON.stringify([canonReading(b.reading), canonAreas(b.areas)]);
const READING_PROBLEM = /^"vault(\.layout[^"]*)?"/;

/** What GET /api/vault/setup answers. */
export function vaultSetupStatus(ctx: Pick<AppContext, 'config' | 'vault' | 'trust'>): VaultSetupStatus {
  const read = readConfigFile(ctx.config.dataDir);
  const target = targetOf(ctx);
  const overriddenBy = process.env.AGENTIC_OS_VAULT?.trim() ? 'environment' as const : ctx.config.paths?.from.vault === 'caller' ? 'caller' as const : undefined;
  const inForce = {
    reading: canonReading(ctx.vault.layout), areas: canonAreas(ctx.trust.layout),
    problems: { reading: (ctx.config.configFile?.problems ?? []).filter((p) => READING_PROBLEM.test(p)), areas: [...new Set([...(ctx.config.vaultLayoutProblems ?? []), ...(ctx.config.configFile?.problems ?? []).filter((p) => p.startsWith('"vaultLayout'))])] },
  };
  const fileReading = resolveVaultLayout(read.config.vault?.layout), fileAreas = resolveVaultAreas(read.config.vaultLayout);
  const fromFile = { reading: canonReading(fileReading.layout), areas: canonAreas(fileAreas.layout), problems: { reading: [...read.problems.filter((p) => READING_PROBLEM.test(p)), ...fileReading.problems], areas: fileAreas.problems } };
  const next = sameLayouts(inForce, fromFile) ? undefined : fromFile;
  const exists = isDir(target.path);
  const top = exists ? vaultTopLevel(target.path!) : { folders: [], notes: [], truncated: false };
  let guess: VaultSetupStatus['guess'];
  if (exists) {
    // the start folder's own notes are read only for the folder the guess picked
    const start = guessVaultLayout(top).matched.find((m) => m.role === 'start' && top.folders.includes(m.name))?.name;
    guess = guessVaultLayout({ ...top, ...(start ? { inside: { [start]: notesIn(target.path!, start) } } : {}) });
  }
  return {
    vault: { path: target.current, available: ctx.vault.available, ...(target.saved ? { saved: target.saved, savedExists: isDir(target.saved) } : {}), ...(overriddenBy ? { overriddenBy } : {}) },
    inForce,
    ...(next ? { next } : {}),
    target: { path: target.path, exists, ...top, warnings: exists ? layoutWarnings(target.path!, next ?? inForce) : [] },
    ...(guess ? { guess } : {}),
    starter: { reading: canonReading(STARTER_LAYOUT), areas: starterAreas() },
    applies: APPLIES_NEXT_START,
  };
}

// ------------------------------------------------------------------ checking a layout against the vault

const insideOf = (root: string, p: string): boolean => { const r = path.relative(root, p); return r === '' || (!climbsOut(r) && !path.isAbsolute(r)); };

/** Where a layout names something the vault does not have, or a file where a folder belongs; said, never fixed. */
function layoutWarnings(root: string, l: VaultSetupLayouts): string[] {
  const out: string[] = [];
  const look = (rel: string | null, kind: 'folder' | 'note' | 'either', label: string) => { if (rel) { const r = onDisk(root, rel, kind, label); if (r.refuse ?? r.warn) out.push((r.refuse ?? r.warn)!); } };
  look(l.reading.projects, 'folder', 'The projects folder');
  look(l.reading.decisions, 'folder', 'The decisions folder');
  look(l.reading.timeline, 'folder', 'The timeline folder');
  for (const n of l.reading.essentials) look(n, 'note', 'The essential note');
  for (const e of l.areas.essentials) look(e.path, 'either', 'What every agent may read,');
  for (const p of l.areas.projects) look(p.folder, 'folder', 'The project notes folder');
  return [...new Set(out)].slice(0, MAX_WARNINGS);
}

/** One vault-relative path on disk: missing is a warning; a file named as a folder, a folder named as a note and a link out of the vault are refusals. */
function onDisk(root: string, rel: string, kind: 'folder' | 'note' | 'either', label: string): { refuse?: string; warn?: string } {
  const abs = path.join(root, ...rel.split('/'));
  let st: fs.Stats;
  try { st = fs.statSync(abs); } catch { return { warn: `${label} “${rel}” is not in this vault yet; it reads as missing until it is there.` }; }
  if (kind === 'folder' && !st.isDirectory()) return { refuse: `${label} “${rel}” is a file in the vault, not a folder.` };
  if (kind === 'note' && st.isDirectory()) return { refuse: `${label} “${rel}” is a folder, not a note.` };
  try {
    if (!insideOf(fs.realpathSync.native(root), fs.realpathSync.native(abs))) return { refuse: `${label} “${rel}” leads outside the vault, through a link or junction.` };
  } catch { /* it was there a moment ago; the vault service checks again when it reads */ }
  return {};
}

/**
 * One path as the owner typed it, as a vault-relative path: a full path inside the vault is taken from the vault's top;
 * a full path elsewhere, "..", a drive or an empty entry is refused in words.
 */
function relativeOf(label: string, raw: string, root: string | null): { rel?: string; refuse?: string } {
  const typed = raw.trim().replace(/^"(.*)"$/, '$1');
  const shown = typed.slice(0, 160);
  if (!typed) return { refuse: `${label} has an empty entry.` };
  let v = typed;
  if (/^[A-Za-z]:|^[\\/]{2}/.test(v)) {
    const r = root ? path.relative(path.resolve(root), path.resolve(v)) : undefined;
    if (r === undefined || r === '' || climbsOut(r) || path.isAbsolute(r)) return { refuse: `${label} “${shown}” is outside the vault. Name a folder inside it, such as “Projects”.` };
    v = r.split(path.sep).join('/');
  }
  if (v.replace(/\\/g, '/').split('/').some((s) => s.trim() === '..')) return { refuse: `${label} “${shown}” leads outside the vault (“..”). Name a folder inside it, such as “Projects”.` };
  const segs = vaultSegments(v, VAULT_LAYOUT_LIMITS.pathChars);
  if (!segs) return { refuse: `${label} “${shown}” is not a path inside the vault.` };
  return { rel: segs.join('/') };
}

interface LayoutCheck { entries: ConfigEntry[]; refusals: string[]; warnings: string[]; reading?: ReadingLayout; areas?: AreaLayout }

/** The layouts in a save, normalised and checked, with the config entries to write. Writes nothing. */
function checkLayouts(input: VaultSetupSaveInput, root: string | null): LayoutCheck {
  const refusals: string[] = [], warnings: string[] = [], entries: ConfigEntry[] = [];
  const disk = isDir(root) ? root : null;
  const take = (label: string, raw: string, kind: 'folder' | 'note' | 'either'): string | undefined => {
    const r = relativeOf(label, raw, root);
    if (r.refuse) { refusals.push(r.refuse); return undefined; }
    if (disk) {
      const d = onDisk(disk, r.rel!, kind, label);
      if (d.refuse) { refusals.push(d.refuse); return undefined; }
      if (d.warn) warnings.push(d.warn);
    }
    return r.rel;
  };
  let reading: ReadingLayout | undefined, areas: AreaLayout | undefined;
  if (input.reading) {
    const r = input.reading;
    const folder = (v: string | null, label: string): string | null => (v === null || !v.trim() ? null : take(label, v, 'folder') ?? null);
    reading = { projects: folder(r.projects, 'The projects folder'), decisions: folder(r.decisions, 'The decisions folder'), timeline: folder(r.timeline, 'The timeline folder'), essentials: [] };
    const notes = r.essentials.filter((n) => n.trim());
    if (notes.length > MAX_READING_ESSENTIALS) refusals.push(`${notes.length} essential notes were named; at most ${MAX_READING_ESSENTIALS} can be given to every new agent.`);
    const seen = new Set<string>();
    for (const n of notes.slice(0, MAX_READING_ESSENTIALS)) {
      const rel = take('The essential note', n, 'note');
      if (rel && !seen.has(foldName(rel))) { seen.add(foldName(rel)); reading.essentials.push(rel); }
    }
    // the validators the next start reads it with: what they refuse is refused here
    refusals.push(...resolveVaultLayout(reading).problems, ...checkConfig({ configVersion: CONFIG_VERSION, vault: { layout: reading } }).problems);
    entries.push({ keys: ['vault', 'layout'], value: reading });
  }
  if (input.areas) {
    const a = input.areas;
    if (a.essentials.length > VAULT_LAYOUT_LIMITS.essentials) refusals.push(`${a.essentials.length} folders and notes were named for every agent; at most ${VAULT_LAYOUT_LIMITS.essentials}.`);
    if (a.projects.length > VAULT_LAYOUT_LIMITS.projects) refusals.push(`${a.projects.length} project notes folders were named; at most ${VAULT_LAYOUT_LIMITS.projects}.`);
    areas = { essentials: [], projects: [] };
    for (const e of a.essentials.slice(0, VAULT_LAYOUT_LIMITS.essentials)) {
      const rel = take('What every agent may read,', e.path, 'either');
      if (!ESSENTIALS_PARTS.includes(e.part as EssentialsPart)) { refusals.push(`“${e.path.trim().slice(0, 160)}” must be personal or shared.`); continue; }
      if (rel && !areas.essentials.some((x) => foldName(x.path) === foldName(rel))) areas.essentials.push({ path: rel, part: e.part as EssentialsPart });
    }
    for (const p of a.projects.slice(0, VAULT_LAYOUT_LIMITS.projects)) {
      const rel = take('The project notes folder', p.folder, 'folder');
      const suffix = p.suffix && p.suffix.trim() ? p.suffix : undefined;
      if (suffix && (suffix.length > VAULT_LAYOUT_LIMITS.suffixChars || /[\\/\0]/.test(suffix))) { refusals.push(`The ending “${suffix.slice(0, 80)}” must be at most ${VAULT_LAYOUT_LIMITS.suffixChars} characters, without slashes.`); continue; }
      if (rel) areas.projects.push({ folder: rel, ...(suffix ? { suffix } : {}) });
    }
    refusals.push(...resolveVaultAreas(areas).problems);
    entries.push({ keys: ['vaultLayout'], value: areas });
  }
  return { entries, refusals: [...new Set(refusals)], warnings: [...new Set(warnings)].slice(0, MAX_WARNINGS), ...(reading ? { reading } : {}), ...(areas ? { areas } : {}) };
}

function layoutSummary(reading: ReadingLayout | undefined, areas: AreaLayout | undefined): string {
  const name = (v: string | null) => (v ? `“${v}”` : 'none');
  const parts: string[] = [];
  if (reading) parts.push(`projects ${name(reading.projects)}, decisions ${name(reading.decisions)}, timeline ${name(reading.timeline)}, ${reading.essentials.length} essential note${reading.essentials.length === 1 ? '' : 's'}`);
  if (areas) parts.push(`every agent reads ${areas.essentials.map((e) => `${e.path} (${e.part})`).join(', ') || 'nothing'}; project notes in ${areas.projects.map((p) => p.folder + (p.suffix ? ` (“…${p.suffix}”)` : '')).join(', ') || 'no folder'}`);
  return `Vault layout saved for the next start: ${parts.join('; ')}.`;
}
