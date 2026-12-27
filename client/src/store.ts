import { draftWrite, onQuitSave } from './workspaces/save-on-quit';
import { create } from 'zustand';
import type { AgentProvider, Project, ProviderStatus } from '@shared/types';
import type { OrchestrationStatus } from '@shared/orchestration';
import { setCrewNames } from '@shared/identity';
import type { PreferencesUpdateInput } from '@shared/schemas';
import { api, ApiError, type HealthInfo, type WorkspacePayload } from './api';
import { setModules } from './modules';
import { wsApi } from './workspaces/api';

/** What the Canvas should show when it opens: a scope ("all" or "project:<id>") and a card to bring into view. */
export interface CanvasRequest {
  scope: string;
  focus?: string;
  /** Changes on every request, so asking again for the same card focuses it again. */
  seq: number;
}

export type Modal =
  | { kind: 'new-project'; suggestedName?: string }
  | { kind: 'edit-project'; projectId: string }
  | { kind: 'memory' }
  /** A vault note, read-only, opened at a section when one is given. */
  | { kind: 'note'; path: string; heading?: string }
  /** A review request or handoff to an existing session, or a follow-up to one (orchestration). */
  | { kind: 'handoff'; projectId?: string; sourceKey?: string; targetKey?: string; mode?: 'review' | 'handoff' | 'nudge'; text?: string; restoredDraft?: { sessionId: string; version: string; dispatchId: string } }
  /** Carry on elsewhere (upgrade plan addition A): a managed conversation that stopped at a limit, by its managed id. */
  | { kind: 'carry-on'; sessionId: string }
  | null;

/** What a Live Activity panel should show when it opens ("Show its activity" elsewhere). Opening it sends nothing. */
export interface LiveRequest {
  projectId?: string;
  /** provider:sessionId: the agent to select. */
  session?: string;
  /** An event to open in the trail. */
  eventId?: string;
  seq: number;
}

/** Where a conversation should open: the record of one event (Live Activity), not just its newest messages. */
export interface AgentFocus {
  key: string;
  /** The record's byte offset in the session's transcript. */
  offset?: number;
  /** The conversation's id for the event (offset:block). */
  eventId?: string;
  callId?: string;
  seq: number;
}

/** A new agent waiting to be started from a project page: the workspace opens its form with this filled in. */
export interface NewAgentDraft {
  provider: AgentProvider;
  projectId: string;
  text: string;
}

export interface AskRequest {
  title: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  /** type 'datetime-local' (2026-10-27, task reminders): the value is a local date and time, YYYY-MM-DDTHH:MM. */
  input?: { label?: string; placeholder?: string; initial?: string; required?: boolean; multiline?: boolean; type?: 'datetime-local' };
  /** Several answers instead of one confirm button (Cancel is always there). */
  choices?: Array<{ id: string; label: string; danger?: boolean; primary?: boolean }>;
  /** The long part, folded under the one-line message (2026-11-03): the exact words, the route, the evidence. */
  details?: { summary: string; text: string };
  /** The window to show it in (a panel in its own window asks there). */
  doc?: Document;
}
export interface AskResult {
  ok: boolean;
  value?: string;
  /** The answer chosen, for a dialog with choices. */
  choice?: string;
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'ok' | 'warn' | 'danger' | 'placement';
}

interface AppState {
  ready: boolean;
  fatal?: string;
  health?: HealthInfo;
  ws?: WorkspacePayload;
  providers?: ProviderStatus[];
  providersLoading: boolean;
  selectedProjectId?: string;
  modal: Modal;
  toasts: Toast[];
  busy: number;
  askState?: AskRequest & { resolve: (r: AskResult) => void };
  /** The outbox's status, including the approval token this service start gave the page. */
  orch?: OrchestrationStatus;
  /** Bumped after an outbox change, so lists showing it reload. */
  orchRev: number;
  /** Unsent composer text per session (provider:sessionId), shared by every view of that conversation. */
  drafts: Record<string, string>;
  /** A send in flight per session, so two views of one conversation can never send the same message twice. */
  sendLocks: Record<string, boolean>;
  /** The Canvas's scope and the card to focus; set by "Canvas" buttons elsewhere. */
  canvasRequest: CanvasRequest;
  /** A conversation to open at one event. */
  agentFocus?: AgentFocus;

  load: () => Promise<void>;
  loadOrch: () => Promise<void>;
  setDraft: (key: string, text: string) => void;
  /** Takes the session's send lock; false when a send for it is already in flight (from any view). */
  lockSend: (key: string) => boolean;
  unlockSend: (key: string) => void;
  bumpOrch: () => void;
  refresh: () => Promise<void>;
  refreshProviders: (force?: boolean) => Promise<void>;
  selectProject: (id: string | undefined) => void;
  openProject: (id: string) => void;
  openAgents: (filter?: { projectId: string } | null, key?: string) => void;
  /** Open the Canvas at a scope, optionally bringing one card (a node id) into view. Opening it sends nothing. */
  openCanvas: (scope?: string, focus?: string) => void;
  /** Open Live Activity for a project and optionally one agent or event. Observation only. */
  openLiveActivity: (req: Omit<LiveRequest, 'seq'>) => void;
  /** Open a session's existing conversation at one event's record. Nothing is sent. */
  openAgentAt: (key: string, at: Omit<AgentFocus, 'key' | 'seq'>) => void;
  /** Scroll an open conversation to one event's record, wherever it is shown. */
  focusEvent: (key: string, at: Omit<AgentFocus, 'key' | 'seq'>) => void;
  startAgentFrom: (draft: NewAgentDraft) => void;
  setModal: (m: Modal) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
  savePrefs: (p: PreferencesUpdateInput) => Promise<void>;
  run: <T>(label: string, fn: () => Promise<T>, opts?: { silent?: boolean; refresh?: boolean }) => Promise<T | undefined>;
  ask: (req: AskRequest) => Promise<AskResult>;
  confirm: (title: string, message?: string, danger?: boolean) => Promise<boolean>;
  settleAsk: (r: AskResult) => void;
}

let toastSeq = 1;

/**
 * The spatial shell's panel navigation (2026-10-08). The shell registers one, and every "open this" (a project, a
 * session, the Canvas, Live Activity, a vault note, a new agent) opens or focuses the right panel in the current
 * workspace. Opening sends nothing. Before the shell registers it (and in a test without one) nothing opens.
 */
export interface ShellNavigator {
  openProject(id: string): void;
  openAgents(filter: { projectId: string } | null, key?: string): void;
  openConversation(key: string): void;
  openCanvas(scope: string, focus?: string): void;
  openLiveActivity(req: Omit<LiveRequest, 'seq'>): void;
  startAgentFrom(draft: NewAgentDraft): void;
  openNote(path: string, heading?: string): void;
  /** The shell's Settings, scrolled to one section (remote access, from Needs you). */
  openSettings(section?: 'remote' | 'voice' | 'modules' | 'usage'): void;
  /** The Local models panel, whose first card sets a model up in one press (2026-11-23: offered by Voice talk's local
   * brain when no server runs); Settings closes so it is seen. */
  openLocalModels?(): void;
}
let shellNav: ShellNavigator | undefined;
export function setShellNavigator(n: ShellNavigator | undefined): void {
  shellNav = n;
}
export function shellNavigator(): ShellNavigator | undefined {
  return shellNav;
}

/** Unsent composer text is also kept by the service (bounded, data/drafts/), so it survives a restart. */
const draftTimers = new Map<string, { timer: number; text: string }>();
function flushComposer(key: string): Promise<void> | undefined {
  const pending = draftTimers.get(key);
  if (!pending) return;
  window.clearTimeout(pending.timer);
  draftTimers.delete(key);
  const id = `conversation:${key}`;
  return draftWrite(id, () => wsApi.putDraft(id, 'conversation', pending.text));
}
function persistDraft(key: string, text: string): void {
  window.clearTimeout(draftTimers.get(key)?.timer);
  draftTimers.set(key, { text, timer: window.setTimeout(() => void flushComposer(key), 800) });
}
onQuitSave(() => Promise.all([...draftTimers.keys()].map(flushComposer)));

/** The page came up but the service behind it did not answer. Only a page served from source tells a developer what to run. */
export function unreachableText(reason: string, dev = import.meta.env.DEV): string {
  return dev ? `Could not reach the local service: ${reason}. Start it with npm run dev (or npm start after a build).`
    : `Lattice Aspect isn’t answering (${reason}). Quit Lattice Aspect and open it again. If that doesn’t help, restart this PC. If you ask for help, send the file %APPDATA%\\Lattice Aspect\\logs\\start.log.`;
}

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  providersLoading: false,
  modal: null,
  toasts: [],
  busy: 0,
  orchRev: 0,
  drafts: readDrafts(),
  sendLocks: {},
  canvasRequest: { scope: readCanvasScope(), seq: 0 },

  async load() {
    try {
      const [health, ws] = await Promise.all([api.health(), api.workspace()]);
      setCrewNames(health.remoteAgents === true);
      // which optional modules are on, before anything lists a tool (upgrade plan 1.10)
      setModules(health.modules);
      const prefs = ws.preferences;
      const live = ws.projects.filter((p) => !p.archived);
      const selectedProjectId = prefs.selectedProjectId && live.some((p) => p.id === prefs.selectedProjectId) ? prefs.selectedProjectId : live[0]?.id;
      set({ ready: true, health, ws, selectedProjectId });
      void get().refreshProviders();
      void get().loadOrch();
      // drafts kept by the service from an earlier run come back to their conversations (this tab's own win)
      void wsApi
        .drafts('conversation:')
        .then(async ({ drafts }) => {
          for (const d of drafts.slice(0, 60)) {
            const key = d.key.slice('conversation:'.length);
            if (get().drafts[key]) continue;
            const full = await wsApi.draft(d.key).catch(() => undefined);
            if (full && 'text' in full && full.text && !get().drafts[key]) set((s) => ({ drafts: { ...s.drafts, [key]: full.text.slice(0, 20000) } }));
          }
        })
        .catch(() => undefined);
    } catch (err) {
      set({ fatal: unreachableText((err as Error).message) });
    }
  },

  async loadOrch() {
    try {
      set({ orch: await api.orchStatus() });
    } catch {
      // an older service without the outbox: its parts of the page stay hidden
      set({ orch: undefined });
    }
  },

  setDraft(key, text) {
    set((s) => {
      const drafts = { ...s.drafts };
      if (text) drafts[key] = text.slice(0, 20000);
      else delete drafts[key];
      try {
        window.sessionStorage.setItem('aos.drafts', JSON.stringify(drafts));
      } catch {
        // storage unavailable: the draft lives until the page reloads
      }
      return { drafts };
    });
    persistDraft(key, text.slice(0, 20000));
  },

  lockSend(key) {
    if (get().sendLocks[key]) return false;
    set((s) => ({ sendLocks: { ...s.sendLocks, [key]: true } }));
    return true;
  },

  unlockSend(key) {
    set((s) => {
      const next = { ...s.sendLocks };
      delete next[key];
      return { sendLocks: next };
    });
  },

  bumpOrch() {
    set((s) => ({ orchRev: s.orchRev + 1 }));
  },

  async refresh() {
    const ws = await api.workspace();
    set({ ws });
  },

  async refreshProviders(force = false) {
    set({ providersLoading: true });
    try {
      const providers = await api.providers(force);
      set({ providers });
    } catch (err) {
      get().toast(`Provider check failed: ${(err as Error).message}`, 'warn');
    } finally {
      set({ providersLoading: false });
    }
  },

  selectProject(id) {
    set({ selectedProjectId: id });
    void get().savePrefs({ selectedProjectId: id ?? null });
  },

  openProject(id) {
    get().selectProject(id);
    shellNav?.openProject(id);
  },

  openAgents(filter, key) {
    shellNav?.openAgents(filter ?? null, key);
  },

  openCanvas(scope, focus) {
    const next = scope && /^(all|project:[A-Za-z0-9_-]{1,160})$/.test(scope) ? scope : get().canvasRequest.scope;
    set((s) => ({ canvasRequest: { scope: next, ...(focus ? { focus } : {}), seq: s.canvasRequest.seq + 1 } }));
    try {
      window.localStorage.setItem('aos.canvas.scope', next);
    } catch {
      // storage unavailable: the scope is simply not remembered
    }
    shellNav?.openCanvas(next, focus);
  },

  openLiveActivity(req) {
    const live = (get().ws?.projects ?? []).filter((p) => !p.archived);
    if (req.projectId && live.some((p) => p.id === req.projectId)) get().selectProject(req.projectId);
    shellNav?.openLiveActivity(req);
  },

  openAgentAt(key, at) {
    get().focusEvent(key, at);
    shellNav?.openConversation(key);
  },

  focusEvent(key, at) {
    set((s) => ({ agentFocus: { key, ...at, seq: (s.agentFocus?.seq ?? 0) + 1 } }));
  },

  startAgentFrom(draft) {
    shellNav?.startAgentFrom(draft);
  },

  setModal(m) {
    // in the spatial shell a vault note opens in a Memory panel (read-only), not over the workspace
    if (shellNav && m?.kind === 'note') return shellNav.openNote(m.path, m.heading);
    set({ modal: m });
  },

  toast(text, kind = 'info') {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts, { id, text, kind }] }));
    window.setTimeout(() => get().dismissToast(id), kind === 'danger' ? 9000 : 4500);
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  async savePrefs(p) {
    try {
      const prefs = await api.updatePreferences(p);
      set((s) => (s.ws ? { ws: { ...s.ws, preferences: prefs } } : {}));
    } catch {
      // preferences are best-effort
    }
  },

  ask(req) {
    return new Promise<AskResult>((resolve) => {
      const prev = get().askState;
      if (prev) prev.resolve({ ok: false });
      set({ askState: { ...req, resolve } });
    });
  },

  async confirm(title, message, danger) {
    const r = await get().ask({ title, message, danger, confirmLabel: danger ? 'Delete' : 'Confirm' });
    return r.ok;
  },

  settleAsk(r) {
    const cur = get().askState;
    set({ askState: undefined });
    cur?.resolve(r);
  },

  async run(label, fn, opts) {
    set((s) => ({ busy: s.busy + 1 }));
    try {
      const out = await fn();
      if (opts?.refresh !== false) await get().refresh();
      if (!opts?.silent) get().toast(label, 'ok');
      return out;
    } catch (err) {
      const e = err as ApiError;
      const detail = e.issues?.length ? ` (${e.issues.slice(0, 3).join('; ')})` : '';
      get().toast(`${label} failed: ${e.message}${detail}`, e instanceof ApiError && e.status === 409 ? 'warn' : 'danger');
      return undefined;
    } finally {
      set((s) => ({ busy: s.busy - 1 }));
    }
  },
}));

// ---- selectors ----
export function useWs() {
  return useApp((s) => s.ws);
}
export function useSelectedProject(): Project | undefined {
  return useApp((s) => s.ws?.projects.find((p) => p.id === s.selectedProjectId));
}


function readCanvasScope(): string {
  try {
    const s = window.localStorage.getItem('aos.canvas.scope') ?? 'all';
    return /^(all|project:[A-Za-z0-9_-]{1,160})$/.test(s) ? s : 'all';
  } catch {
    return 'all';
  }
}

function readDrafts(): Record<string, string> {
  try {
    const raw = JSON.parse(window.sessionStorage.getItem('aos.drafts') ?? '{}');
    return raw && typeof raw === 'object' ? Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
  } catch {
    return {};
  }
}
