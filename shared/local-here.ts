import type { EvidenceQuery } from './local-assessment-view.js';
import type { CatalogReport } from './local-catalog.js';
import type { HardwareProfile } from './local-hardware.js';
import type { LibraryModel, LibraryReport } from './local-models.js';
import type { ProfileState, ProfileView, ProfilesReport } from './local-profiles.js';
import { profileEndpointId } from './local-profiles.js';
import type { LocalTeammate } from './local-team.js';
import { plainName, profileDisplayName } from './local-oneclick.js';
import { cardByName, catalogModelsFor, countedCards, ggufModels, shortCardName } from './local-setup.js';

/**
 * On this PC (2026-11-25, the owner: "Yes, plain list"): every model and server on this PC as one row with its state, from
 * what the panel already reads and nothing else: the model library (GET /api/local/models), the launch profiles (GET
 * /api/local/profiles), the catalog (GET /api/local/catalog, for the plain name), the hardware reading (GET
 * /api/local/hardware, for the card when the profile names none) and the local agents bound to an endpoint (GET
 * /api/local/team). Pure, so the panel, its tests and the stand-in QA draw the same rows.
 *
 * The rows (review of 2026-11-25, M1: the list is the truth about this PC): each downloaded model in the library folders,
 * with the launch profile on it if there is one; then each launch profile no library file matched: a llama.cpp or Ollama
 * server whose model is outside the library folders, and each linked server (LM Studio, vLLM, a server Lattice Aspect only
 * links to). The top line, the empty state and the panel's default tab all come from this one list.
 *
 * A profile's state is said in one set of words (profileStateWords), shared with Recommended's opening line, so the two
 * screens cannot disagree about the same profile.
 *
 * The card a profile runs on is said only as the profile says it (hereCard): the name the build's device list already read
 * in this run gives the device it names (the live listing wins), else its display-only card name, else its card tag, the only
 * card on this PC, or the device as named. The window is the one the running server reported, else the profile's own; never
 * a default number.
 */

export type HereState = 'running' | 'starting' | 'stopping' | 'failed' | 'set-up' | 'downloaded' | 'linked-down';
/** Where a row comes from: a file in the library folders, a profile whose model is elsewhere, or a linked server. */
export type HereSource = 'library' | 'outside' | 'linked';

export interface HereRow {
  /** The library's id for a file; "profile:<id>" for a row that is a profile alone. */
  id: string;
  /** The catalog's name when the file is a catalog model, else the file's own name; a profile alone: its display name. */
  name: string;
  /** The file's name, when the plain name is the catalog's. */
  file?: string;
  path: string;
  /** Its size on disk, when known. */
  bytes: number | null;
  source: HereSource;
  state: HereState;
  /** The state in words (profileStateWords): "Running", "Set up, not running", "Downloaded, not set up", and the others. */
  says: string;
  /** The signal its mark is drawn in. */
  signal: 'ok' | 'info' | 'warn' | 'danger' | 'none';
  /** The launch profile this row is about (the running one first), when there is one. */
  profile?: ProfileView;
  /** More launch profiles on the same file. */
  others: number;
  /** "on your R9700", "on Vulkan0 (the device its launch profile names)"; absent with no profile. */
  card?: string;
  /** "131,072 tokens" with how that is known; absent with no profile, or a profile that sets none. */
  window?: string;
  /** The local agents connected to its server, by their titles (only while it runs). */
  users: string[];
  /** Start, when it can be pressed now; else why not (shown with the button). */
  start?: { ok: true } | { ok: false; why: string };
  /** Stop, while its server is one Lattice Aspect started and is starting or running. */
  stop?: boolean;
  /** Remove its launch profile (asked first); else why not. Absent for a file with no profile. */
  remove?: { ok: true; asks: string } | { ok: false; why: string };
  /** Where it is managed, for a server Lattice Aspect does not start or stop. */
  managed?: string;
  /** What it needs before it can start (an old llama.cpp profile with no window); no Start is offered then. */
  needs?: string;
  /** Its model file is outside the library folders (the path), or was not found. */
  outside?: string;
  /** What a failed start said (its detail). */
  detail?: string;
  /** Identifiers for GET /api/local/models/evidence (Model Intelligence slice 4, zero network). */
  evidence?: EvidenceQuery;
}

export interface HereSummary { models: number; servers: number; running: number; setUp: number; line: string }

/** A profile's state in words, for On this PC and Recommended alike (review of 2026-11-25, M2). */
export interface StateWords { state: HereState; says: string; signal: HereRow['signal'] }

const tokens = (n: number) => n.toLocaleString('en-US');
const same = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
const RANK: Record<ProfileState, number> = { running: 0, linked: 0, starting: 1, stopping: 2, failed: 3, stopped: 4 };

/** The one set of words for a launch profile's state (On this PC's rows and Recommended's opening line). */
export function profileStateWords(v: { state: ProfileState; startable: boolean }): StateWords {
  switch (v.state) {
    case 'running': return { state: 'running', says: 'Running', signal: 'ok' };
    case 'linked': return { state: 'running', says: v.startable ? 'Running (not started by Lattice Aspect)' : 'Linked: answering', signal: 'ok' };
    case 'starting': return { state: 'starting', says: 'Starting', signal: 'warn' };
    case 'stopping': return { state: 'stopping', says: 'Stopping', signal: 'warn' };
    case 'failed': return { state: 'failed', says: 'Did not start', signal: 'danger' };
    default: return v.startable ? { state: 'set-up', says: 'Set up, not running', signal: 'info' } : { state: 'linked-down', says: 'Linked: not answering at its last check', signal: 'none' };
  }
}

/** One row's plain name: the catalog's display name for a catalog model's file, else the file's own name. */
export function hereName(m: Pick<LibraryModel, 'fileName' | 'bytes' | 'record'>, catalog: CatalogReport | null | undefined): { name: string; file?: string } {
  const c = catalogModelsFor(m, catalog)[0];
  return c ? { name: plainName(c.name), file: m.fileName } : { name: m.fileName.replace(/\.gguf$/i, '') };
}

/**
 * The card a launch profile runs on, as the profile says it (never guessed): each device it names by the name the build's own
 * device list gave it, when that list was already read in this run (`deviceNames`, matched to this PC's reading by name; the
 * live listing wins over a saved name, review L10); else the display-only card name the one-press setup and the walk save
 * (`cardName`); else the owner's card tag; else, with one card on this PC, that card; else the device as named.
 */
export function hereCard(v: ProfileView, hardware: HardwareProfile | null | undefined): string | undefined {
  const devices = (v.profile.devices ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  const cards = hardware ? countedCards(hardware) : [];
  const named = (id: string) => { const d = v.deviceNames?.find((x) => x.id === id); return d ? (cardByName(cards, d.name)?.name ?? d.name) : undefined; };
  if (devices.length && devices.every((d) => named(d))) return devices.length > 1 ? `split across your ${devices.map((d) => named(d)!).join(' and ')}` : `on your ${named(devices[0]!)}`;
  if (v.profile.cardName?.trim()) return `on your ${v.profile.cardName.trim()}`;
  if (v.profile.card?.trim()) return `on the ${v.profile.card.trim()}`;
  if (devices.length > 1) return `split across ${devices.join(' and ')}`;
  if (!devices.length) return cards.length === 1 ? `on your ${shortCardName(cards[0]!.name)}` : v.profile.backend === 'llama-cpp' ? 'on the card its program picks (its launch profile names none)' : undefined;
  return cards.length === 1 ? `on your ${shortCardName(cards[0]!.name)}` : `on ${devices[0]} (the device its launch profile names)`;
}

/** The window a launch profile runs with: what the running server reported, else the profile's own setting. A llama.cpp
 * profile with none (an old one) cannot start until it has one (WINDOW_REQUIRED, the estimator's branch): its row says
 * what it needs instead (hereNeeds); an Ollama profile without one is fine, Ollama chooses. */
export function hereWindow(v: ProfileView): string | undefined {
  if (v.servedWindow && (v.state === 'running' || v.state === 'linked')) return `${tokens(v.servedWindow)} tokens, as the server reports`;
  if (v.profile.contextTokens) return `${tokens(v.profile.contextTokens)} tokens, as its launch profile sets`;
  return v.profile.backend === 'ollama' ? 'the window Ollama chooses (its launch profile sets none)' : undefined;
}

/** What a launch profile needs before it can start, when it needs something: a llama.cpp profile with no window. */
export function hereNeeds(v: ProfileView): string | undefined {
  if (!v.startable || v.profile.backend !== 'llama-cpp' || v.profile.contextTokens !== undefined) return undefined;
  return 'It needs a window before it can start: a llama.cpp server is never started on a window its own program picks, unchecked against your card. Set one in its settings under Advanced › Servers.';
}

/** A profile's own part of a row: its state, card, window, users and the actions that apply to it. */
function profilePart(v: ProfileView, i: { hardware?: HardwareProfile | null; team?: readonly LocalTeammate[] | null }): Omit<HereRow, 'id' | 'name' | 'path' | 'bytes' | 'source' | 'others'> {
  const w = profileStateWords(v);
  const live = v.state === 'running' || v.state === 'linked';
  const endpoint = v.endpointId ?? profileEndpointId(v.profile.id);
  const users = live ? (i.team ?? []).filter((t) => t.endpoint === endpoint).map((t) => t.title) : [];
  const card = v.startable ? hereCard(v, i.hardware) : undefined, window = hereWindow(v);
  const ours = v.state === 'running' || v.state === 'starting' || v.state === 'stopping';
  // where it is managed when Lattice Aspect does not start or stop it (L7)
  const managed = !v.startable ? `Lattice Aspect only links to ${v.backendLabel} at 127.0.0.1:${v.profile.port}; start and stop it in ${v.backendLabel} itself.` : v.state === 'linked' ? `Something other than Lattice Aspect started it on 127.0.0.1:${v.profile.port}; stop it where it was started.` : undefined;
  const remove: HereRow['remove'] = ours
    ? { ok: false, why: 'Stop it first: a running server\'s launch profile is not removed.' }
    : { ok: true, asks: !v.startable ? `Remove its launch profile? ${v.backendLabel} itself is not touched.` : v.state === 'linked' ? 'Remove its launch profile? The server that answers stays as it is.' : 'Remove its launch profile? The model file stays on this PC.' };
  // an old llama.cpp profile with no window: it says what it needs and offers no Start (the estimator's window rule)
  const needs = hereNeeds(v);
  return {
    state: w.state, says: w.says, signal: w.signal, profile: v, users, ...(card ? { card } : {}), ...(window ? { window } : {}), ...(v.detail && w.state === 'failed' ? { detail: v.detail } : {}),
    ...(needs ? { needs } : {}),
    ...(v.startable && !needs && (w.state === 'set-up' || w.state === 'failed') ? { start: v.command ? { ok: true as const } : { ok: false as const, why: `Its command cannot be built: ${v.commandProblem ?? 'open its settings to see why'}` } } : {}),
    ...(v.startable && (v.state === 'running' || v.state === 'starting') ? { stop: true } : {}),
    remove, ...(managed ? { managed } : {}),
  };
}

/** Every model and server on this PC as a row, the running ones first, then the set up, then the rest; by name within that. */
export function hereRows(i: { library: LibraryReport | null | undefined; profiles: ProfilesReport | null | undefined; catalog?: CatalogReport | null; hardware?: HardwareProfile | null; team?: readonly LocalTeammate[] | null }): HereRow[] {
  const profiles = i.profiles?.profiles ?? [];
  const matched = new Set<string>();
  const rows = ggufModels(i.library).map((m): HereRow => {
    const { name, file } = hereName(m, i.catalog);
    const cat = catalogModelsFor(m, i.catalog)[0];
    const repo = m.record?.repo ?? (cat?.source.kind === 'huggingface' ? cat.source.repo : undefined);
    const sha256 = m.record?.verified && m.record.holds ? m.record.sha256 : undefined;
    const evidence: EvidenceQuery = { ...(repo ? { repo } : {}), file: m.fileName, ...(sha256 ? { sha256 } : {}) };
    const on = profiles.filter((v) => v.profile.backend === 'llama-cpp' && same(v.profile.model, m.path)).sort((a, b) => RANK[a.state] - RANK[b.state]);
    for (const v of on) matched.add(v.profile.id);
    const v = on[0];
    const base = { id: m.id, name, ...(file ? { file } : {}), path: m.path, bytes: m.bytes, source: 'library' as const, others: Math.max(0, on.length - 1), evidence };
    if (!v) return { ...base, state: 'downloaded', says: 'Downloaded, not set up', signal: 'none', users: [] };
    return { ...base, ...profilePart(v, i) };
  });
  // every launch profile no library file matched: a model outside the library folders, or a linked server (M1)
  for (const v of profiles) {
    if (matched.has(v.profile.id)) continue;
    const linked = !v.startable;
    const file = v.profile.backend === 'llama-cpp' ? v.profile.model : undefined;
    const baseFile = file ? file.split(/[\\/]+/).pop() : undefined;
    rows.push({
      id: `profile:${v.profile.id}`, name: profileDisplayName(v, i.catalog ?? null), path: v.profile.model, bytes: v.modelBytes ?? null, source: linked ? 'linked' : 'outside', others: 0,
      ...(baseFile ? { evidence: { file: baseFile } } : {}),
      ...(file ? { outside: v.modelBytes ? `Its model file is outside the library folders: ${file}` : `Its model file was not found: ${file}` } : !linked ? { outside: `${v.backendLabel} model ${v.profile.model}` } : {}),
      ...profilePart(v, i),
    });
  }
  const order: Record<HereState, number> = { running: 0, starting: 1, stopping: 2, failed: 3, 'set-up': 4, 'linked-down': 5, downloaded: 6 };
  return rows.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name, 'en'));
}

/** The line at the top: what is on this PC and how much of it runs, from the rows as read. */
export function hereSummary(rows: readonly HereRow[]): HereSummary {
  const models = rows.filter((r) => r.source !== 'linked').length, servers = rows.length - models;
  const running = rows.filter((r) => r.state === 'running').length, setUp = rows.filter((r) => r.profile && r.source !== 'linked').length;
  const what = [models ? `${models} ${models === 1 ? 'model' : 'models'}` : '', servers ? `${servers} linked ${servers === 1 ? 'server' : 'servers'}` : ''].filter(Boolean).join(' and ');
  const parts = [`${what} on this PC`];
  if (running) parts.push(`${running} running`);
  else if (rows.some((r) => r.profile)) parts.push('none running');
  const waiting = rows.filter((r) => r.state === 'set-up' || r.state === 'failed').length;
  if (waiting) parts.push(`${waiting} set up, not running`);
  const plain = rows.filter((r) => r.state === 'downloaded').length;
  if (plain && rows.some((r) => r.profile)) parts.push(`${plain} not set up`);
  return { models, servers, running, setUp, line: parts.join(' · ') };
}
