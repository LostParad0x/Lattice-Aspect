import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import { mcpNameValid } from '../../shared/access.js';
import { CONNECTION_LEVELS, CONNECTION_LEVEL_LABEL, TRUST_IDS, isOwner, type ConnectionLevel, type Principal } from '../../shared/trust.js';

/**
 * The owner's choices about what is attached (upgrade plan 4b.5, 2026-11-11; shared/trust.ts connectionLevel,
 * docs/TRUST-MODEL.md section 15), in the app's own state: data/trust/connections.json, never in the vault.
 *
 *  - assistants: the level each external assistant may use its MCP gateway key at, by client id: off, or read (its tools
 *    that act refused). Absent: as its key's scopes allow, which is what every assistant had before this package, so an
 *    existing setup reads exactly as before and nothing is written until the owner sets a level.
 *  - reads: per MCP server (mcp:<runtime>:<name>), the tool names the owner marked as only reading: what an agent that
 *    holds the server to reading may call. Every other tool of it acts, which is the default for a tool nobody marked.
 *
 * Only the owner changes it: every change takes the principal the route established and refuses any that is not the owner
 * at the PC or on a paired device, so no agent, Orchestrator or gateway tool can, even from code inside the service. The
 * file has a schema version. One written by a newer build is left untouched and nothing is read from it (every assistant
 * then reads and acts as its key allows, and no tool is marked as reading); one that cannot be read is set aside under a
 * new name. Taking access away holds even when it cannot be saved (and says so); giving more that cannot be saved is not
 * given. Each change keeps a short history beside it and is told to the app's history by the service.
 */
export const CONNECTIONS_SCHEMA_VERSION = 1;
/** An MCP server as Connections lists it: of the Claude, Codex or Gemini configuration (Local · Hermes is handed these too,
 * 2026-11-11, never held to reading, so it marks no tools of its own). */
export const MCP_CONNECTION_RE = /^mcp:(claude|codex|antigravity):([A-Za-z0-9_-]{1,64})$/;
export const mcpConnectionValid = (id: unknown): id is string => typeof id === 'string' && MCP_CONNECTION_RE.test(id) && mcpNameValid(MCP_CONNECTION_RE.exec(id)![2]);
/** A tool name as a runtime reports an MCP server's tool: letters, digits and _ . - (never a pattern). */
export const MCP_TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;
export const CONNECTION_LIMITS = { tools: 100, assistants: 128, servers: 300, history: 20 } as const;

const RANK: Record<ConnectionLevel, number> = { off: 0, read: 1, act: 2 };
type OwnerRef = { kind: 'user' } | { kind: 'device'; id: string };
interface Change { at: string; by: OwnerRef; detail: string }
interface AssistantChoice { level: Exclude<ConnectionLevel, 'act'>; setAt: string; setBy: OwnerRef; history: Change[] }
interface ReadsChoice { tools: string[]; setAt: string; setBy: OwnerRef; history: Change[] }
interface ConnectionsFile { schemaVersion: number; assistants: Record<string, AssistantChoice>; reads: Record<string, ReadsChoice> }
export interface ConnectionChoicesStatus {
  assistants: Record<string, { level: ConnectionLevel; setAt: string; setBy: OwnerRef }>;
  reads: Record<string, { tools: string[]; setAt: string; setBy: OwnerRef }>;
  unavailable?: string;
  recovery?: string;
  unsaved?: string;
}

const refOf = (v: unknown): OwnerRef | undefined => {
  const r = v as { kind?: unknown; id?: unknown } | null;
  if (!r || typeof r !== 'object') return undefined;
  if (r.kind === 'user') return { kind: 'user' };
  return r.kind === 'device' && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 80 ? { kind: 'device', id: r.id } : undefined;
};
const isoText = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
const historyOf = (v: unknown): Change[] => (Array.isArray(v) ? v.filter((h) => h && isoText(h.at) && !!refOf(h.by) && typeof h.detail === 'string').slice(-CONNECTION_LIMITS.history).map((h) => ({ at: h.at, by: refOf(h.by)!, detail: String(h.detail).slice(0, 300) })) : []);
/** Tool names as stored: each once, in one order. undefined when one is not a tool name. */
export function normalTools(tools: unknown): string[] | undefined {
  if (!Array.isArray(tools) || tools.length > CONNECTION_LIMITS.tools || !tools.every((t) => typeof t === 'string' && MCP_TOOL_RE.test(t))) return undefined;
  return [...new Set(tools as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export class ConnectionChoices {
  readonly file: string;
  private state: ConnectionsFile = { schemaVersion: CONNECTIONS_SCHEMA_VERSION, assistants: {}, reads: {} };
  /** The file was written by a newer build: nothing is read from it and nothing is saved over it. */
  unavailable?: string;
  /** What happened to a file that could not be read. */
  recovery?: string;
  /** A change that took access away is in force but could not be saved; the next save clears it. */
  unsaved?: string;

  constructor(dataDir: string, private readonly now: () => number = Date.now, private readonly writer: DurableWriter = writeDurable) {
    this.file = path.join(dataDir, 'trust', 'connections.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ConnectionsFile> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.schemaVersion !== 'number') throw new Error('not a connections file');
      if (raw.schemaVersion > CONNECTIONS_SCHEMA_VERSION) {
        this.unavailable = `Your choices for what each agent may use were saved by a newer Lattice Aspect (schema ${raw.schemaVersion}). They are left untouched; in this build every assistant reads and acts as its key allows, no MCP tool is marked as reading, and the choices cannot be changed.`;
        return;
      }
      let dropped = 0;
      const assistants: Record<string, AssistantChoice> = {}, reads: Record<string, ReadsChoice> = {};
      for (const [id, v] of Object.entries(raw.assistants && typeof raw.assistants === 'object' ? raw.assistants : {})) {
        const c = v as Partial<AssistantChoice>, by = refOf(c?.setBy);
        // a level this build does not read is dropped, never widened: the assistant then reads and acts as its key allows
        if (TRUST_IDS.external.test(id) && (c?.level === 'off' || c?.level === 'read') && by && isoText(c.setAt)) assistants[id] = { level: c.level, setAt: c.setAt, setBy: by, history: historyOf(c.history) };
        else dropped++;
      }
      for (const [id, v] of Object.entries(raw.reads && typeof raw.reads === 'object' ? raw.reads : {})) {
        const c = v as Partial<ReadsChoice>, by = refOf(c?.setBy), tools = normalTools(c?.tools);
        if (mcpConnectionValid(id) && tools && by && isoText(c.setAt)) reads[id] = { tools, setAt: c.setAt, setBy: by, history: historyOf(c.history) };
        else dropped++;
      }
      this.state = { schemaVersion: CONNECTIONS_SCHEMA_VERSION, assistants, reads };
      if (dropped) this.recovery = `${dropped} stored choice${dropped === 1 ? ' was' : 's were'} not well formed and ${dropped === 1 ? 'is' : 'are'} not in force.`;
    } catch (error) {
      const aside = `${this.file}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      let kept = '';
      try { fs.renameSync(this.file, aside); kept = ` It was set aside as ${path.basename(aside)}.`; } catch { /* left where it is; the next good save replaces it */ }
      this.recovery = `Your choices for what each agent may use could not be read (${(error as Error).message}), so none is in force: every assistant reads and acts as its key allows and no MCP tool is marked as reading.${kept}`;
    }
  }

  private save(): void {
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    this.writer(this.file, JSON.stringify(this.state));
    this.unsaved = undefined;
  }

  private owner(by: Principal | undefined): OwnerRef {
    if (!isOwner(by)) throw coded('Only the owner, at the PC or on a paired device, chooses what each agent and assistant may use. Nothing was changed.', 'FORBIDDEN');
    return by.kind === 'user' ? { kind: 'user' } : { kind: 'device', id: by.id };
  }

  /** Each assistant's level the owner set, by client id (none while the file is a newer build's). */
  levels(): Record<string, ConnectionLevel> {
    if (this.unavailable) return {};
    return Object.fromEntries(Object.entries(this.state.assistants).map(([id, c]) => [id, c.level]));
  }

  /** The tools the owner marked as reading for this MCP server (none while the file is a newer build's). */
  readTools(connectionId: string): string[] {
    if (this.unavailable || !Object.hasOwn(this.state.reads, connectionId)) return [];
    return [...this.state.reads[connectionId]!.tools];
  }

  status(): ConnectionChoicesStatus {
    const s = this.unavailable ? { assistants: {}, reads: {} } : this.state;
    return {
      assistants: Object.fromEntries(Object.entries(s.assistants).map(([id, c]) => [id, { level: c.level, setAt: c.setAt, setBy: c.setBy }])),
      reads: Object.fromEntries(Object.entries(s.reads).map(([id, c]) => [id, { tools: [...c.tools], setAt: c.setAt, setBy: c.setBy }])),
      ...(this.unavailable ? { unavailable: this.unavailable } : {}), ...(this.recovery ? { recovery: this.recovery } : {}), ...(this.unsaved ? { unsaved: this.unsaved } : {}),
    };
  }

  /**
   * The owner sets an assistant's level. 'act' clears the level, so the assistant reads and acts as its key allows, which
   * is also where every assistant starts. Returns what it was and is, or undefined when nothing changed. A lower level holds
   * at once, saved or not; a higher one that cannot be saved is not given.
   */
  setAssistant(by: Principal | undefined, clientId: string, level: ConnectionLevel): { from: ConnectionLevel; to: ConnectionLevel } | undefined {
    const who = this.owner(by);
    if (typeof clientId !== 'string' || !TRUST_IDS.external.test(clientId)) throw coded('Not an MCP gateway client id.', 'BAD_REQUEST');
    if (!CONNECTION_LEVELS.includes(level)) throw coded('A level is off, read, or act (read and act).', 'BAD_REQUEST');
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    const before = this.state.assistants[clientId], from: ConnectionLevel = before?.level ?? 'act';
    if (from === level && !this.unsaved) return undefined;
    if (!before && level !== 'act' && Object.keys(this.state.assistants).length >= CONNECTION_LIMITS.assistants) throw coded(`Levels are set for ${CONNECTION_LIMITS.assistants} assistants already.`, 'CONFLICT');
    const at = new Date(this.now()).toISOString(), detail = `${CONNECTION_LEVEL_LABEL[from]} → ${CONNECTION_LEVEL_LABEL[level]}${level === 'act' ? ' (as its key allows)' : ''}`;
    const history = [...(before?.history ?? []), { at, by: who, detail }].slice(-CONNECTION_LIMITS.history);
    const previous = this.state.assistants;
    const next = { ...previous };
    if (level === 'act') delete next[clientId];
    else next[clientId] = { level, setAt: at, setBy: who, history };
    this.state = { ...this.state, assistants: next };
    const lower = RANK[level] < RANK[from];
    this.commit(lower, () => { this.state = { ...this.state, assistants: previous }; }, 'Its lower level holds for now, but that could not be saved: after a restart it would be as it was. Set it again once the data folder can be written.');
    return { from, to: level };
  }

  /**
   * The owner marks which tools of an MCP server only read. Fewer tools hold at once, saved or not; a tool added that
   * cannot be saved is not added. Returns the tools before and after, or undefined when nothing changed.
   */
  setReadTools(by: Principal | undefined, connectionId: string, tools: unknown): { from: string[]; to: string[] } | undefined {
    const who = this.owner(by);
    if (!mcpConnectionValid(connectionId)) throw coded('Not an MCP server Lattice Aspect hands to an agent (mcp:<claude|codex|antigravity>:<name>).', 'BAD_REQUEST');
    const to = normalTools(tools);
    if (!to) throw coded(`List up to ${CONNECTION_LIMITS.tools} tool names exactly as the server names them: letters, digits and _ . - (no patterns).`, 'BAD_REQUEST');
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    const before = this.state.reads[connectionId], from = before?.tools ?? [];
    if (JSON.stringify(from) === JSON.stringify(to) && !this.unsaved) return undefined;
    if (!before && to.length && Object.keys(this.state.reads).length >= CONNECTION_LIMITS.servers) throw coded(`Tools are marked for ${CONNECTION_LIMITS.servers} servers already.`, 'CONFLICT');
    const at = new Date(this.now()).toISOString(), added = to.filter((t) => !from.includes(t)), removed = from.filter((t) => !to.includes(t));
    const detail = [added.length ? `marked as reading: ${added.join(', ')}` : '', removed.length ? `no longer marked: ${removed.join(', ')}` : ''].filter(Boolean).join('; ').slice(0, 300) || 'unchanged';
    const previous = this.state.reads, next = { ...previous };
    if (!to.length) delete next[connectionId];
    else next[connectionId] = { tools: to, setAt: at, setBy: who, history: [...(before?.history ?? []), { at, by: who, detail }].slice(-CONNECTION_LIMITS.history) };
    this.state = { ...this.state, reads: next };
    this.commit(!added.length, () => { this.state = { ...this.state, reads: previous }; }, 'Fewer tools are marked as reading for now, but that could not be saved: after a restart the ones taken off would be marked again. Mark them again once the data folder can be written.');
    return { from, to };
  }

  /** Saves a change: one that took access away stays in force in memory if the save fails, and the caller is told; one that
   * gave more is undone. */
  private commit(takesAway: boolean, undo: () => void, ifUnsaved: string): void {
    try { this.save(); } catch (error) {
      if (!takesAway) { undo(); throw coded(`It could not be saved (${(error as Error).message}), so nothing more was given.`, 'UNAVAILABLE'); }
      this.unsaved = ifUnsaved;
      throw coded(`${ifUnsaved} (${(error as Error).message})`, 'UNAVAILABLE');
    }
  }
}
