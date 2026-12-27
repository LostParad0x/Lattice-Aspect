import { approvalToken, request } from '../api';
import type { ClosedPanel, PrefsPatch, ShellPrefs, WorkspaceRecord, WorkspaceSnapshot, WorkspacesPayload } from '@shared/workspaces';
import type { LeaseReport } from '@shared/leases';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import type { CapabilitiesReport, DevicesReport, LaunchProfileInput, ProfileView, ProfilesReport } from '@shared/local-profiles';
import type { DownloadInput, DownloadView, LibraryReport, SetInput, SetView } from '@shared/local-models';
import type { HubAuthView, HubLook } from '@shared/local-hub';
import type { HubOpen, HubRef, HubSearch, HubSort, HubTask } from '@shared/local-hub-search';
import type { AssessOptions, AssessmentView, CompareResultView, EvidenceQuery, EvidenceView } from '@shared/local-assessment-view';
import type { CatalogFileAdded, CatalogReport } from '@shared/local-catalog';
import type { EngineCheck, EnginesReport, InstallView } from '@shared/local-engines';
import type { OneClickChoice, OneClickReport, OneClickRunView } from '@shared/local-oneclick';
import type { LocalTeamAdded, LocalTeamReport } from '@shared/local-team';
import type { FoundServer, MachineView, MachinesReport, StartAnswers } from '@shared/machines';
import type { InstallsAdded, MediaProfileInput, MediaProfileView, MediaReport, QuickStarted } from '@shared/local-media';
import type { FinderReport } from '@shared/local-media-find';
import type { ExposedSetting, GenerateReport, MediaRunView, MediaWorkflowView, RunInput } from '@shared/local-media-generate';
import type { CheckoutInventory, CheckoutRemoval, SnapshotReport } from '@shared/checkouts';
import type { HealthReport } from '@shared/health';
import type { PauseForceResult, PauseSetLevel, PauseStatus } from '@shared/pause';
import type { AssistantKey, ConnectionRecord, ConnectionScope, ConnectionsReport, SkillLook } from '@shared/connections';
import type { HomeProjects, NewsStatus } from './homeData';
import type { Digest } from '@shared/digest';
import type { ModuleChange, ModuleId, ModuleSettingsReport } from '@shared/modules';

/** The spatial workspace's own routes (arrangements, drafts, notes, checklists, files, terminals, readings). */

/** Vault edits (2026-10-22) carry this service start's approval token, like confirmations. A refused edit is never
 * replayed: a fresh token applies only to the next deliberate save. */
let approval: string | undefined;
async function approved<T>(method: string, url: string, data: unknown): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}

/** A session's "done until seen" mark (server/notifications/seen.ts): turns that ended, and the last of them seen. */
export interface SeenMark {
  turn: number;
  seenTurn: number;
  state?: 'done' | 'failed';
  endedAt?: string;
}

export interface DraftSummary {
  key: string;
  kind: 'conversation' | 'editor' | 'note' | 'browser' | 'issue';
  chars: number;
  updatedAt: string;
}
export interface Draft extends DraftSummary {
  text: string;
  meta?: Record<string, string | number | boolean>;
}

export interface AppNote {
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
export type AppNoteSummary = Omit<AppNote, 'body'> & { snippet: string };

export interface TaskRef {
  kind: 'project' | 'file' | 'session' | 'note' | 'url';
  id: string;
  label?: string;
}
export interface TaskItem {
  id: string;
  text: string;
  done: boolean;
  ref?: TaskRef;
  createdAt: string;
  doneAt?: string;
  /** When a Windows notification reminds the owner of it (2026-10-27); never once it is done. */
  remindAt?: string;
}
/** An item as sent: remindAt null clears a reminder (left out, the service keeps the item's own). */
export type TaskItemInput = Partial<Omit<TaskItem, 'remindAt'>> & { text: string; remindAt?: string | null };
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

export interface FileRoot {
  id: string;
  label: string;
  path: string;
  readOnly: boolean;
  kind: 'project' | 'vault';
  projectId?: string;
  /** The vault only (2026-10-22): folders whose notes can be edited and created; everything else stays read-only. */
  writable?: string[];
}
/** Whether a new file or folder can be made at this path of a root (2026-10-22): anywhere in a writable project; in the
 * vault only inside a chosen folder and never under a dot-folder. The server decides again on every save. */
export function canCreateIn(root: FileRoot | undefined, dir: string): boolean {
  if (!root || root.readOnly) return false;
  if (root.kind !== 'vault') return true;
  const d = dir.toLowerCase();
  return !dir.split('/').some((s) => s.startsWith('.')) && (root.writable ?? []).some((w) => d === w.toLowerCase() || d.startsWith(`${w.toLowerCase()}/`));
}
export interface DirEntry {
  name: string;
  kind: 'dir' | 'file' | 'link' | 'other';
  size?: number;
  mtimeMs?: number;
  hidden?: boolean;
  blocked?: string;
}
export type TextEncodingName = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';
export type Eol = 'lf' | 'crlf' | 'cr';
export interface TextFile {
  root: string;
  path: string;
  name: string;
  text: string;
  encoding: TextEncodingName;
  eol: Eol;
  mixedEol: boolean;
  version: string;
  size: number;
  mtimeMs: number;
  readOnly: boolean;
  readOnlyReason?: string;
}
export type ReadResult = TextFile | { tooLarge: true; size: number } | { binary: true; size: number; media: boolean };
export interface FileStat {
  exists: boolean;
  kind?: 'dir' | 'file' | 'other';
  size?: number;
  mtimeMs?: number;
  version?: string;
}

export interface TerminalRecord {
  id: string;
  rootId: string;
  cwdRel: string;
  cwd: string;
  shell: string;
  title: string;
  createdAt: string;
  pid?: number;
  endedAt?: string;
  exitCode?: number;
  endedReason?: 'exited' | 'ended' | 'service-stopped' | 'service-restart' | 'failed';
  live: boolean;
}

export interface ResourceReading {
  at: string;
  cpu: { percent: number | null; cores: number; model: string };
  memory: { totalBytes: number; freeBytes: number; usedPercent: number };
  disk: { path: string; totalBytes: number; freeBytes: number; usedPercent: number } | null;
  process: { pid: number; rssBytes: number; heapUsedBytes: number; uptimeSec: number };
  unavailable: Array<{ metric: string; reason: string }>;
}

const q = (o: Record<string, string | undefined>) => new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== '')).toString();

export const wsApi = {
  // arrangements
  load: () => request<WorkspacesPayload>('GET', '/api/workspaces'),
  create: (workspace: WorkspaceRecord) => request<WorkspaceRecord>('POST', '/api/workspaces', workspace),
  put: (workspace: WorkspaceRecord, baseRevision: number) => request<WorkspaceRecord>('PUT', `/api/workspaces/${encodeURIComponent(workspace.id)}`, { baseRevision, workspace }),
  /** A tab's or door device's own arrangement becomes the PC's (2026-11-06; asked for and confirmed by hand). */
  useOnPc: (id: string) => request<WorkspaceRecord>('POST', `/api/workspaces/${encodeURIComponent(id)}/use-on-pc`, {}),

  // done until seen (2026-11-06): which sessions' ended turns are new, and "a Conversation panel for this one is in view"
  seen: () => request<{ marks: Record<string, SeenMark> }>('GET', '/api/seen'),
  look: (key: string) => request<{ mark: SeenMark | null }>('POST', '/api/seen', { key }),
  remove: (id: string) => request<WorkspacesPayload>('DELETE', `/api/workspaces/${encodeURIComponent(id)}`),
  restoreRemoved: (id: string) => request<WorkspaceRecord>('POST', `/api/workspaces/removed/${encodeURIComponent(id)}/restore`, {}),
  order: (order: string[]) => request<WorkspacesPayload>('PUT', '/api/workspaces/order', { order }),
  prefs: (p: PrefsPatch) => request<ShellPrefs>('PATCH', '/api/workspaces/prefs', p),
  snapshot: (id: string, name: string) => request<WorkspaceSnapshot>('POST', `/api/workspaces/${encodeURIComponent(id)}/snapshots`, { name }),
  restoreSnapshot: (id: string) => request<WorkspaceRecord>('POST', `/api/workspaces/snapshots/${encodeURIComponent(id)}/restore`, {}),
  removeSnapshot: (id: string) => request<{ ok: true }>('DELETE', `/api/workspaces/snapshots/${encodeURIComponent(id)}`),
  pushClosed: (entry: Omit<ClosedPanel, 'id' | 'closedAt'>) => request<ClosedPanel>('POST', '/api/workspaces/closed', entry),
  takeClosed: (id: string) => request<ClosedPanel>('POST', `/api/workspaces/closed/${encodeURIComponent(id)}/take`, {}),
  exportUrl: (ids?: string[]) => `/api/workspaces/export${ids?.length ? `?ids=${ids.map(encodeURIComponent).join(',')}` : ''}`,
  importFile: (file: unknown) => request<{ added: WorkspaceRecord[]; skipped: string[] }>('POST', '/api/workspaces/import', file),

  // drafts (recoverable unsaved work)
  drafts: (prefix?: string) => request<{ drafts: DraftSummary[] }>('GET', `/api/drafts?${q({ prefix })}`),
  draft: (key: string) => request<Draft | { missing: true }>('GET', `/api/drafts/item?${q({ key })}`),
  putDraft: (key: string, kind: DraftSummary['kind'], text: string, meta?: Draft['meta']) => request<DraftSummary>('PUT', `/api/drafts/item?${q({ key })}`, { kind, text, ...(meta ? { meta } : {}) }),
  removeDraft: (key: string) => request<{ ok: true }>('DELETE', `/api/drafts/item?${q({ key })}`),

  // Home (2026-11-07): the projects touched within 30 days, and the AI news cache; a refresh is the one POST, page key held
  homeProjects: () => request<HomeProjects>('GET', '/api/home/projects'),
  news: () => request<NewsStatus>('GET', '/api/home/news'),
  refreshNews: () => request<NewsStatus>('POST', '/api/home/news/refresh', {}),
  setNewsReader: (enabled: boolean) => approved<NewsStatus>('POST', '/api/connections/sources/reader', { enabled }),
  // "Since you were last here" (upgrade plan 2.5): the digest, the page saying it was used, and "seen"
  digest: () => request<Digest>('GET', '/api/home/digest'),
  active: () => request<{ wrote: boolean; lastActiveAt: string; since: string }>('POST', '/api/home/active', {}),
  digestSeen: () => request<{ since: string }>('POST', '/api/home/digest/seen', {}),

  // app notes and checklists
  notes: (f: { q?: string; projectId?: string; workspaceId?: string; tag?: string } = {}) => request<{ notes: AppNoteSummary[]; tags: Array<{ tag: string; count: number }> }>('GET', `/api/notes?${q(f)}`),
  note: (id: string) => request<AppNote>('GET', `/api/notes/${encodeURIComponent(id)}`),
  createNote: (n: Partial<Pick<AppNote, 'title' | 'body' | 'tags' | 'projectId' | 'workspaceId' | 'pinned'>>) => request<AppNote>('POST', '/api/notes', n),
  updateNote: (id: string, baseRevision: number, patch: Partial<Pick<AppNote, 'title' | 'body' | 'tags' | 'projectId' | 'workspaceId' | 'pinned'>>) => request<AppNote>('PATCH', `/api/notes/${encodeURIComponent(id)}`, { baseRevision, ...patch }),
  deleteNote: (id: string, baseRevision: number) => request<{ ok: true }>('DELETE', `/api/notes/${encodeURIComponent(id)}`, { baseRevision }),
  lists: (f: { projectId?: string; workspaceId?: string } = {}) => request<{ lists: TaskList[] }>('GET', `/api/tasks?${q(f)}`),
  createList: (l: { title: string; projectId?: string | null; workspaceId?: string | null; items?: TaskItemInput[] }) => request<TaskList>('POST', '/api/tasks', l),
  updateList: (id: string, baseRevision: number, patch: { title?: string; projectId?: string | null; workspaceId?: string | null; items?: TaskItemInput[] }) => request<TaskList>('PATCH', `/api/tasks/${encodeURIComponent(id)}`, { baseRevision, ...patch }),
  deleteList: (id: string, baseRevision: number) => request<{ ok: true }>('DELETE', `/api/tasks/${encodeURIComponent(id)}`, { baseRevision }),

  // files (scoped; the vault is read-only except the folders chosen in Settings, 2026-10-22)
  roots: () => request<{ roots: FileRoot[] }>('GET', '/api/files/roots'),
  list: (root: string, path = '') => request<{ root: string; path: string; entries: DirEntry[]; truncated: boolean }>('GET', `/api/files/list?${q({ root, path })}`),
  stat: (root: string, path: string) => request<FileStat>('GET', `/api/files/stat?${q({ root, path })}`),
  read: (root: string, path: string) => request<ReadResult>('GET', `/api/files/read?${q({ root, path })}`),
  find: (root: string, path: string, query: string) => request<{ results: Array<{ path: string; name: string }>; truncated: boolean }>('GET', `/api/files/find?${q({ root, path, q: query })}`),
  write: (input: { root: string; path: string; text: string; encoding: TextEncodingName; eol: Eol; baseVersion: string | null; makeParents?: boolean }) => input.root === 'vault' ? approved<{ version: string; size: number; mtimeMs: number; path: string }>('PUT', '/api/files/write', input) : request<{ version: string; size: number; mtimeMs: number; path: string }>('PUT', '/api/files/write', input),
  mkdir: (root: string, path: string) => root === 'vault' ? approved<{ path: string }>('POST', '/api/files/mkdir', { root, path }) : request<{ path: string }>('POST', '/api/files/mkdir', { root, path }),
  rename: (root: string, from: string, to: string) => root === 'vault' ? approved<{ path: string }>('POST', '/api/files/rename', { root, from, to }) : request<{ path: string }>('POST', '/api/files/rename', { root, from, to }),
  recycle: (root: string, path: string) => root === 'vault' ? approved<{ recycledTo: string }>('POST', '/api/files/recycle', { root, path }) : request<{ recycledTo: string }>('POST', '/api/files/recycle', { root, path }),
  diff: (root: string, staged = false, pathOrSignal?: string | AbortSignal, signal?: AbortSignal) => {
    const path = typeof pathOrSignal === 'string' ? pathOrSignal : undefined;
    const sig = typeof pathOrSignal === 'string' ? signal : pathOrSignal;
    return request<{ root: string; staged: boolean; status: string; statusOk: boolean; diff: string; diffOk: boolean; repositoryKey?: string; baseRef?: string; headRef?: string; afterSnapshotSha?: string; fileSnapshotShas?: Record<string, string> }>('GET', `/api/files/diff?${q({ root, ...(staged ? { staged: '1' } : {}), ...(path ? { path } : {}) })}`, undefined, undefined, sig);
  },
  vaultWritable: () => request<{ folders: string[] }>('GET', '/api/files/vault-writable'),
  setVaultWritable: (folders: string[]) => approved<{ folders: string[] }>('PUT', '/api/files/vault-writable', { folders }),
  /** Settings › Modules (upgrade plan 5.2): what runs now and at the next start; a switch is saved for the next start. */
  modules: () => request<ModuleSettingsReport>('GET', '/api/modules'),
  setModule: (id: ModuleId, on: boolean) => approved<ModuleChange>('POST', `/api/modules/${id}`, { on }),
  mediaUrl: (root: string, path: string) => `/api/files/media?${q({ root, path })}`,

  // terminals
  terminals: () => request<{ sessions: TerminalRecord[]; availability: { ok: boolean; reason?: string; shells: string[]; windowsBuild?: number } }>('GET', '/api/terminals'),
  terminal: (id: string) => request<TerminalRecord>('GET', `/api/terminals/${encodeURIComponent(id)}`),
  createTerminal: (input: { root: string; path: string; shell?: string; cols?: number; rows?: number }) => request<TerminalRecord>('POST', '/api/terminals', input),
  endTerminal: (id: string) => request<TerminalRecord>('POST', `/api/terminals/${encodeURIComponent(id)}/end`, {}),

  // the System panel
  resources: () => request<ResourceReading>('GET', '/api/system/resources'),
  /** The heavy-job leases (upgrade plan 1.1): who holds what on this PC. Read only; the app never changes a lease. */
  leases: () => request<LeaseReport>('GET', '/api/system/leases'),
  /** Local models (upgrade plan 4.1): this PC's graphics cards, memory and acceleration routes; kept a minute, fresh on
   * "Check again". Read-only. */
  localHardware: (fresh = false) => request<{ profile: HardwareProfile }>('GET', `/api/local/hardware${fresh ? '?fresh=1' : ''}`),
  /** Backend detection (upgrade plan 4.2): the last report, never starting a check. */
  localBackends: () => request<{ report: DetectionReport | null; checking: boolean }>('GET', '/api/local/backends'),
  /** Run a check (kept five minutes unless fresh). It starts read-only commands and loopback requests, so it carries the
   * approval token as a change does. */
  checkLocalBackends: (fresh = false) => approved<{ report: DetectionReport }>('POST', '/api/local/backends/check', { fresh }),
  /** Launch profiles (upgrade plan 4.4): the list runs nothing; saving, removing, Start, Stop and Health are actions with
   * the approval token. */
  // other computers (2026-12-22, server/machines): each change is the person's own press and carries the approval token
  machines: () => request<MachinesReport>('GET', '/api/local/machines'),
  addMachine: (ssh: string, label?: string) => approved<MachineView>('POST', '/api/local/machines', { ssh, label }),
  connectMachine: (id: string, on: boolean) => approved<MachineView>('POST', `/api/local/machines/${encodeURIComponent(id)}/connect`, { on }),
  installMachineHelper: (id: string) => approved<MachineView>('POST', `/api/local/machines/${encodeURIComponent(id)}/helper`, {}),
  removeMachine: (id: string) => approved<{ removed: true; helperLeft: boolean }>('POST', `/api/local/machines/${encodeURIComponent(id)}/remove`, {}),
  machineFound: (id: string) => request<{ found: FoundServer[] }>('GET', `/api/local/machines/${encodeURIComponent(id)}/found`),
  chooseMachineServers: (id: string, units: string[], labels: Record<string, string> = {}) => approved<MachineView>('POST', `/api/local/machines/${encodeURIComponent(id)}/servers`, { units, labels }),
  /** Pictures and video there: set it up (or update it), stop that half-way, or take it away again. */
  machineEngine: (id: string, what: 'setup' | 'cancel' | 'remove') => approved<MachineView>('POST', `/api/local/machines/${encodeURIComponent(id)}/engine`, { do: what }),
  machineServer: (id: string, server: string, action: 'start' | 'stop', how: StartAnswers = {}) => approved<MachineView>('POST', `/api/local/machines/${encodeURIComponent(id)}/servers/${encodeURIComponent(server)}/${action}`, how),
  machineLog: (id: string, server: string) => request<{ lines: string[] }>('GET', `/api/local/machines/${encodeURIComponent(id)}/servers/${encodeURIComponent(server)}/log`),
  localProfiles: () => request<ProfilesReport>('GET', '/api/local/profiles'),
  saveLocalProfile: (input: LaunchProfileInput, id?: string) => approved<ProfileView>('POST', id ? `/api/local/profiles/${encodeURIComponent(id)}` : '/api/local/profiles', input),
  deleteLocalProfile: (id: string) => approved<{ removed: string }>('POST', `/api/local/profiles/${encodeURIComponent(id)}/delete`, {}),
  localProfileAction: (id: string, action: 'start' | 'stop' | 'health') => approved<ProfileView>('POST', `/api/local/profiles/${encodeURIComponent(id)}/${action}`, {}),
  // cockpit plan C2: each runs the llama.cpp build named (its --help, or --list-devices), so each is an approved change
  localProfileCapabilities: (executable: string) => approved<CapabilitiesReport>('POST', '/api/local/profiles/capabilities', { executable }),
  localProfileDevices: (executable: string) => approved<DevicesReport>('POST', '/api/local/profiles/devices', { executable }),
  /** The model manager (upgrade plan 4.3): the library reads files only (kept 15 s, fresh on asking); adding or removing a
   * folder, a download, its cancel and discarding a kept part are actions with the approval token. */
  localModels: (fresh = false) => request<LibraryReport>('GET', `/api/local/models${fresh ? '?fresh=1' : ''}`),
  localModelDownload: () => request<{ download: DownloadView | null; set?: SetView | null }>('GET', '/api/local/models/download'),
  /** Zero-network evidence sheets for a model (Model Intelligence slice 4, 2026-11-25): works offline and while paused. */
  localEvidence: (q: EvidenceQuery) => {
    const p = new URLSearchParams({ ...(q.repo ? { repo: q.repo } : {}), ...(q.revision ? { revision: q.revision } : {}), ...(q.file ? { file: q.file } : {}), ...(q.sha256 ? { sha256: q.sha256 } : {}) }).toString();
    return request<EvidenceView>('GET', `/api/local/models/evidence${p ? `?${p}` : ''}`);
  },
  localModelFolder: (change: { add: string } | { remove: string }) => approved<{ folders: string[] }>('POST', '/api/local/models/folders', change),
  startModelDownload: (input: DownloadInput) => approved<DownloadView>('POST', '/api/local/models/download', input),
  cancelModelDownload: () => approved<DownloadView>('POST', '/api/local/models/download/cancel', {}),
  discardModelPart: (folder: string, fileName: string) => approved<{ discarded: string }>('POST', '/api/local/models/partials/discard', { folder, fileName }),
  /** Hugging Face as a model source (cockpit plan C3): looking at a repository reaches the network (one GET of its file
   * list), so it is an approved POST like the set's start and cancel and a catalog model's set. */
  hubFiles: (repo: string, revision?: string) => approved<HubLook>('POST', '/api/local/models/hub/files', { repo, ...(revision ? { revision } : {}) }),
  /** Optional user-supplied Hugging Face token (Stage 2): returns only state and { name, role }, never the token. */
  hubAuth: () => request<HubAuthView>('GET', '/api/local/models/hub/auth'),
  saveHubAuth: (token: string) => approved<HubAuthView>('POST', '/api/local/models/hub/auth', { token }),
  checkHubAuth: () => approved<HubAuthView>('POST', '/api/local/models/hub/auth/check', {}),
  clearHubAuth: () => approved<HubAuthView>('POST', '/api/local/models/hub/auth/clear', {}),
  startModelSet: (input: SetInput) => approved<SetView>('POST', '/api/local/models/hub/download', input),
  cancelModelSet: () => approved<SetView>('POST', '/api/local/models/hub/cancel', {}),
  startCatalogSet: (model: string, folder: string, roles?: string[]) => approved<SetView>('POST', '/api/local/models/catalog/download', { model, folder, ...(roles ? { roles } : {}) }),
  /** Find a model on Hugging Face (2026-11-22): the search and opening a result reach the network, and Download fetches a
   * choice the service read; each is an action with the approval token. */
  hubSearch: (term: string, sort: HubSort, task: HubTask = 'all') => approved<HubSearch>('POST', '/api/local/models/hub/search', { ...(term ? { term } : {}), sort, ...(task !== 'all' ? { task } : {}) }),
  /** "Can it run here?" (2026-11-24): open takes a link too and answers with the assessment; assess asks again with the
   * selectors, from the saved copy unless refresh. */
  hubOpen: (repo: string, options?: AssessOptions) => approved<HubOpen & { assessment?: AssessmentView }>('POST', '/api/local/models/hub/open', { repo, ...(options && Object.keys(options).length ? { options } : {}) }),
  hubAssess: (target: string, options: AssessOptions, refresh = false) => approved<{ assessment: AssessmentView; opened: HubOpen & { assessment?: AssessmentView } }>('POST', '/api/local/models/hub/assess', { target, options, ...(refresh ? { refresh } : {}) }),
  /** Compare 1 to 3 Hugging Face models side by side (Model Intelligence slice 3, 2026-11-25). */
  hubCompare: (targets: string[], options?: AssessOptions, refresh = false) => approved<CompareResultView>('POST', '/api/local/models/hub/compare', { targets, ...(options && Object.keys(options).length ? { options } : {}), ...(refresh ? { refresh } : {}) }),
  /** The sheet closed: the service drops the owner's in-memory copy of it (sends nothing anywhere). */
  hubClose: () => approved<{ ok: true }>('POST', '/api/local/models/hub/close', {}),
  hubGet: (ref: HubRef) => approved<SetView>('POST', '/api/local/models/hub/get', ref),
  /** The catalog (cockpit plan C1): engines, models and profiles, shipped and the user's own, each engine and profile with
   * its verdict against the hardware reading the service already holds. Read-only; kept 15 s. */
  localCatalog: () => request<CatalogReport>('GET', '/api/local/catalog'),
  /** The owner's own catalog files (cockpit plan C6): add one (its text, checked by the service, written only with no
   * problem) or remove one. Each is an action with the approval token; neither installs, downloads or starts anything. */
  addCatalogFile: (name: string, content: string) => approved<CatalogFileAdded>('POST', '/api/local/catalog/files', { name, content }),
  removeCatalogFile: (name: string) => approved<{ removed: string }>('POST', '/api/local/catalog/files/remove', { name }),
  /** Engines, native (cockpit plan C4): the report reads files and state only; choosing the folder, a check (one read of a
   * release at api.github.com), an install, its cancel and a Remove are actions with the approval token. */
  localEngines: () => request<EnginesReport>('GET', '/api/local/engines'),
  setEnginesFolder: (folder: string) => approved<{ folder: string }>('POST', '/api/local/engines/folder', { path: folder }),
  checkEngine: (engine: string) => approved<EngineCheck>('POST', '/api/local/engines/check', { engine }),
  installEngine: (engine: string, tag: string) => approved<InstallView>('POST', '/api/local/engines/install', { engine, tag }),
  cancelEngineInstall: () => approved<InstallView>('POST', '/api/local/engines/cancel', {}),
  /** The one-click setup (2026-11-22): the plan reads state only; Set it up, Try again and Cancel are actions with the
   * approval token. The plan for the owner's choice (a catalog model, a folder) is asked with it in the query. */
  localOneClick: (choice: OneClickChoice = {}) => {
    const q = new URLSearchParams({ ...(choice.model ? { model: choice.model } : {}), ...(choice.folder ? { folder: choice.folder } : {}), ...(choice.window ? { window: String(choice.window) } : {}), ...(choice.another ? { another: '1' } : {}), ...(choice.card ? { card: choice.card } : {}) }).toString();
    return request<OneClickReport>('GET', `/api/local/oneclick${q ? `?${q}` : ''}`);
  },
  startOneClick: (choice: OneClickChoice = {}) => approved<OneClickRunView>('POST', '/api/local/oneclick/start', choice),
  retryOneClick: () => approved<OneClickRunView>('POST', '/api/local/oneclick/retry', {}),
  cancelOneClick: () => approved<OneClickRunView>('POST', '/api/local/oneclick/cancel', {}),
  /** A running model joins the team (2026-11-23): the Local · Strata agents bound to an endpoint (read-only), and Add it to
   * my team, which makes one agent with New agent's permissions and sends nothing (an action with the approval token). */
  localTeam: () => request<LocalTeamReport>('GET', '/api/local/team'),
  addLocalToTeam: (input: { endpoint: string; projectId?: string; idempotencyKey: string }) => approved<LocalTeamAdded>('POST', '/api/local/team', input),
  /** Image and video (cockpit plan M1): the report reads files and state only; adding a folder (nothing is run), reading an
   * install again, the profiles, Start, Stop, Health and the memory floor are actions with the approval token. */
  localMedia: () => request<MediaReport>('GET', '/api/local-media'),
  addMediaFolder: (folder: string, python?: string) => approved<InstallsAdded>('POST', '/api/local-media/installs', { folder, ...(python ? { python } : {}) }),
  mediaInstallAction: (id: string, action: 'read' | 'remove') => approved<unknown>('POST', `/api/local-media/installs/${encodeURIComponent(id)}/${action}`, {}),
  saveMediaProfile: (input: MediaProfileInput, id?: string) => approved<MediaProfileView>('POST', id ? `/api/local-media/profiles/${encodeURIComponent(id)}` : '/api/local-media/profiles', input),
  deleteMediaProfile: (id: string) => approved<{ removed: string }>('POST', `/api/local-media/profiles/${encodeURIComponent(id)}/delete`, {}),
  mediaProfileAction: (id: string, action: 'start' | 'stop' | 'health') => approved<MediaProfileView>('POST', `/api/local-media/profiles/${encodeURIComponent(id)}/${action}`, {}),
  setMediaFloor: (memoryFloorGiB: number) => approved<{ memoryFloorGiB: number }>('POST', '/api/local-media/settings', { memoryFloorGiB }),
  /** One press: start that profile, else the first that can start, else a new one (the Advanced Workflow Editor's card). */
  mediaQuickStart: (profile?: string) => approved<QuickStarted>('POST', '/api/local-media/quick-start', profile ? { profile } : {}),
  /** Find it, or install it (2026-11-23): the scan's last result and the install's plan and progress (a read); look for
   * ComfyUI now (reading folder names only); what a press will install; the install and its Cancel. Use this one is
   * addMediaFolder with the folder found, exactly as the Add a folder form sends it. */
  mediaFinder: () => request<FinderReport>('GET', '/api/local-media/find'),
  mediaScan: () => approved<FinderReport>('POST', '/api/local-media/find', {}),
  mediaInstallCheck: (fresh = false) => approved<FinderReport>('POST', '/api/local-media/comfy-install/check', fresh ? { fresh: true } : {}),
  mediaInstallStart: (tag: string) => approved<FinderReport>('POST', '/api/local-media/comfy-install/start', { tag }),
  mediaInstallCancel: () => approved<FinderReport>('POST', '/api/local-media/comfy-install/cancel', {}),
  // the Generate tab (cockpit plan M3): workflows, runs and their files
  mediaGenerate: () => request<GenerateReport>('GET', '/api/local-media/generate'),
  addMediaWorkflow: (name: string, workflow: string) => approved<MediaWorkflowView>('POST', '/api/local-media/workflows', { name, workflow }),
  saveMediaWorkflow: (id: string, patch: { name?: string; settings?: ExposedSetting[] }) => approved<MediaWorkflowView>('POST', `/api/local-media/workflows/${encodeURIComponent(id)}`, patch),
  deleteMediaWorkflow: (id: string) => approved<{ removed: string }>('POST', `/api/local-media/workflows/${encodeURIComponent(id)}/delete`, {}),
  startMediaRun: (input: RunInput) => approved<MediaRunView>('POST', '/api/local-media/runs', input),
  cancelMediaRun: (id: string) => approved<MediaRunView>('POST', `/api/local-media/runs/${encodeURIComponent(id)}/cancel`, {}),
  removeEngine: (engine: string, tag: string) => approved<{ removed: { engine: string; tag: string; dir: string }; profiles: string[] }>('POST', '/api/local/engines/remove', { engine, tag }),
  // Housekeeping (upgrade plan 1.6): every project's checkouts with who is in each, and the install snapshots. Both are
  // reads. Removing a worktree is a real action: the page key as every change, and this start's approval token.
  checkouts: (fresh = false) => request<CheckoutInventory>('GET', `/api/checkouts${fresh ? '?fresh=1' : ''}`),
  removeCheckout: (input: { projectId: string; path: string; head: string }) => approved<CheckoutRemoval>('POST', '/api/checkouts/remove', input),
  removeLeftover: (input: { projectId: string; path: string }) => approved<CheckoutRemoval>('POST', '/api/checkouts/leftovers/remove', input),
  snapshots: (fresh = false) => request<SnapshotReport>('GET', `/api/system/snapshots${fresh ? '?fresh=1' : ''}`),
  /** Health in one place (upgrade plan 1.7): what the checks last found. Reading it runs nothing. */
  health: () => request<HealthReport>('GET', '/api/system/health'),
  /** Run one check again now, or all of them. It changes nothing; like every POST it holds the page key. */
  runHealth: (check?: string) => request<HealthReport>('POST', '/api/system/health/run', check ? { check } : {}),

  // Pause everything (upgrade plan 1.2): the one answer to "is this running", and the level. Changing the level is a
  // real action, not a layout action: it holds the page key as every change does, and carries this start's approval
  // token. A forced end names exactly the pieces the owner confirmed.
  pause: () => request<PauseStatus>('GET', '/api/pause'),
  setPause: (level: PauseSetLevel) => approved<PauseStatus>('POST', '/api/pause/level', { level, via: 'window' }),
  forcePause: (confirm: string[]) => approved<PauseForceResult>('POST', '/api/pause/force', { confirm, via: 'window' }),

  // Connections (upgrade plan 4b, 2026-11-10): reading is free; turning one on or off, or changing who it is on for, is
  // a real action: the page key as every change, and this start's approval token.
  connections: () => request<ConnectionsReport>('GET', '/api/connections'),
  setConnectionOn: (id: string, on: boolean) => approved<ConnectionRecord>('POST', '/api/connections/on', { id, on }),
  setConnectionScope: (id: string, scope: ConnectionScope) => approved<ConnectionRecord>('POST', '/api/connections/scope', { id, scope }),
  /** Skills (4b.2): a look before installing reads only, but it may start git and fetch, so it is confirmed like a change. */
  lookSkill: (source: SkillSourceInput, runtime?: 'claude' | 'codex') => approved<SkillLook>('POST', '/api/connections/skills/look', { source, ...(runtime ? { runtime } : {}) }),
  installSkill: (input: { source: SkillSourceInput; runtime: 'claude' | 'codex'; level: 'user' | 'project'; projectId?: string; replace?: boolean }) => approved<{ id: string; folder: string; hash: string; replaced?: string }>('POST', '/api/connections/skills/install', input),
  removeSkill: (id: string) => approved<{ removed: string }>('POST', '/api/connections/skills/remove', { id }),
  /** Assistants (4b.3): issue and rotate answer the new key once; nothing else ever returns it. */
  issueAssistant: (input: { name: string; scopes: string[]; hours: number }) => approved<AssistantKey>('POST', '/api/connections/assistants/issue', input),
  rotateAssistant: (id: string, hours: number) => approved<AssistantKey>('POST', '/api/connections/assistants/rotate', { id, hours }),
  revokeAssistant: (id: string, confirm: string) => approved<{ revoked: string }>('POST', '/api/connections/assistants/revoke', { id, confirm }),
  /** Feeds (4b.4): each a change to data/config.json, written with a backup; on/off is setConnectionOn. */
  addFeed: (input: { name: string; url: string; kind: 'feed' | 'page'; match?: string }) => approved<{ id: string; backup?: string; live: boolean }>('POST', '/api/connections/sources/add', input),
  removeFeed: (id: string) => approved<{ removed: string; backup?: string }>('POST', '/api/connections/sources/remove', { id }),
};
export type SkillSourceInput = { folder: string } | { git: { url: string; path?: string; ref?: string } };
