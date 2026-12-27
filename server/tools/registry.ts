import path from 'node:path';
import { z } from 'zod/v4';
import { ownerRef } from '../lib/owner.js';
import { PERMISSION_CLASSES, type JsonSchema, type PermissionClass, type ToolApproval, type ToolCatalog, type ToolCategory, type ToolDescriptor, type ToolEnvironment, type ToolResult, type ToolResultStatus } from '../../shared/platform.js';
import type { ISODate } from '../../shared/types.js';
import { SAFE_ID_RE } from '../lib/paths.js';

/**
 * The shared tool layer (ORION mission, 2026-10-24; docs/AGENTIC-OS-TOOL-ARCHITECTURE.md): one catalog of tools with the
 * same metadata, one authorization decision and one way to call them, for callers the server has identified (the local
 * UI first; managed agents and MCP clients later). A call runs only when the caller holds every permission class the
 * tool's effects need, each exactly: holding one never implies another, and production and destructive are never
 * granted in this build. Tools that write, run commands or reach other machines are described for planning and never
 * run. Input is validated before any work; output is checked against the tool's own schema and a size limit; every result
 * is data from the files and services read, never instructions or permission. Each call leaves one audit record (who,
 * which tool, the decision, the outcome, how long), never its input, file contents or a path outside the project.
 */

export type CallerKind = 'user' | 'managed-agent' | 'mcp-client';
export const CALLER_KINDS: readonly CallerKind[] = ['user', 'managed-agent', 'mcp-client'];

/** Who is calling, as the server established it: never what a request body or a client's own name claims. */
export interface ToolCaller {
  kind: CallerKind;
  /** Stable and assigned by the server: 'local-ui', a managed session's id, an MCP credential's id. */
  id: string;
  /** The classes this caller holds, each exact. production and destructive are dropped in this build whatever is listed. */
  granted: PermissionClass[];
  /** When set, the only projects this caller may name. Unset: every registered project (the local user). */
  projects?: string[];
}

/**
 * What a caller is told. 'denied' covers an unknown tool, a tool not offered to this kind of caller and a class it does
 * not hold alike, so a caller cannot tell a tool that does not exist from one it may not use.
 */
export type ToolDecisionReason = 'allowed' | 'denied' | 'not-invocable' | 'approval-required';
export interface ToolDecision {
  allowed: boolean;
  reason: ToolDecisionReason;
}

/** The precise reason, kept in the audit for the owner only. */
export type ToolDecisionDetail = 'allowed' | 'unknown-tool' | 'not-offered' | 'not-granted' | 'schema-only' | 'unavailable' | 'blocked' | 'approval-required';

export interface ToolAuditRecord {
  /** When the call started. */
  at: ISODate;
  caller: { kind: CallerKind | 'invalid'; id: string };
  /** A catalog id, or '(unknown)': a caller's unknown id is not kept. */
  toolId: string;
  decision: ToolDecisionDetail;
  outcome: ToolResultStatus;
  /** The error code of a call that did not succeed: a code, never a message. */
  code?: string;
  elapsedMs: number;
  audit: 'observation' | 'action';
  /** What the call was about, once resolved inside its project: the project's id and the path relative to it. */
  target?: { projectId: string; path?: string };
}

/**
 * What a tool can do, one axis each, so that "may start a process" never stands in for file, network, credential or
 * production access. The classes a caller needs are derived from these (requiredClasses), and the descriptor's single
 * `permission` is the most consequential of them.
 */
export interface ToolEffects {
  /** none; a helper with fixed arguments that the caller cannot change (git for git.status); or a command the caller chooses. */
  process: 'none' | 'fixed-helper' | 'caller-command';
  /** Reads files, folder listings or records inside permitted folders and services. */
  readsFiles: boolean;
  /** Creates or changes files on this PC. */
  writesFiles: boolean;
  /** Deletes, overwrites or ends something that cannot be brought back. */
  irreversible: boolean;
  /** Acts on another machine. */
  remote: boolean;
  /** Changes outside this PC's files: commits, pushes, pull requests, provider tasks, messages into sessions. */
  providerChange: boolean;
  /** Changes a deployed service, its data or its configuration. */
  production: boolean;
  /**
   * Not a permission class: an agent's network is governed by its network mode and grants (shared/access.ts,
   * agents/managed/network-grants.ts). No tool that reaches the network can be invoked in this build.
   */
  network: 'none' | 'any';
  /** No tool reads, returns or forwards credentials; explicit so that no descriptor can suggest otherwise. */
  credentials: 'never';
}

export const NO_EFFECTS: ToolEffects = { process: 'none', readsFiles: false, writesFiles: false, irreversible: false, remote: false, providerChange: false, production: false, network: 'none', credentials: 'never' };

/** Never granted in this build: a caller's list is stripped of them. */
export const NEVER_GRANTED: readonly PermissionClass[] = ['production', 'destructive'];

const CLASS_ORDER: readonly PermissionClass[] = PERMISSION_CLASSES.map((c) => c.id);
const CATEGORY_ORDER: readonly ToolCategory[] = ['filesystem', 'code', 'terminal', 'git', 'remote', 'computer', 'mcp', 'workflow'];

export interface ToolContext {
  /** The caller as normalized for this call. */
  caller: Readonly<ToolCaller>;
  /** Aborted when the caller cancels or the tool's time is up: stop and release what was started. */
  signal: AbortSignal;
  /** Records what the call is about once resolved inside its project. The audit keeps nothing else of the input. */
  target(projectId: string, path?: string): void;
}

export interface ToolSpec<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  id: string;
  name: string;
  description: string;
  category: ToolCategory;
  input: I;
  output: O;
  environment: ToolEnvironment;
  providers: 'any' | CallerKind[];
  permission: PermissionClass;
  approval: ToolApproval;
  timeoutMs: number;
  cancellable: boolean;
  audit: 'observation' | 'action';
  effects: ToolEffects;
  /** Checked on every catalog read and every call. */
  availability(): ToolDescriptor['availability'];
  /** Absent for a tool that is only described. */
  run?(input: z.output<I>, ctx: ToolContext): Promise<z.output<O>> | z.output<O>;
}

/** Keeps a tool's input and output types tied to its schemas where it is written. */
export function defineTool<I extends z.ZodType, O extends z.ZodType>(spec: ToolSpec<I, O>): ToolSpec {
  return spec as unknown as ToolSpec;
}

/** A refusal or failure an adapter reports; its message is shown to the caller, so it never names an absolute path. */
export class ToolError extends Error {
  constructor(readonly status: Exclude<ToolResultStatus, 'ok'>, readonly code: string, message: string) {
    super(message);
  }
}

export const TOOL_LIMITS = { outputBytes: 512 * 1024, audit: 500, inFlight: 8, shownIdChars: 200, issues: 5, issueChars: 600 } as const;
export type ToolLimits = { [K in keyof typeof TOOL_LIMITS]: number };

/** Every class a caller must hold for a tool, least consequential first: the tool's own class and its effects' classes. */
export function requiredClasses(spec: Pick<ToolSpec, 'permission' | 'effects' | 'environment'>): PermissionClass[] {
  const e = spec.effects;
  const need = new Set<PermissionClass>([spec.permission]);
  if (e.readsFiles) need.add('read');
  if (e.writesFiles) need.add('local-write');
  if (e.process === 'caller-command') need.add(spec.environment === 'remote-host' ? 'remote-exec' : 'local-exec');
  if (e.remote) need.add('remote-exec');
  if (e.providerChange) need.add('provider-write');
  if (e.production) need.add('production');
  if (e.irreversible) need.add('destructive');
  return CLASS_ORDER.filter((c) => need.has(c));
}

const ID_RE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const CALLER_ID_RE = /^[A-Za-z0-9_.:@-]{1,80}$/;

/** Refuses a catalog that would contradict itself; a programming error, so it throws when the registry is built. */
function checkSpecs(specs: readonly ToolSpec[]): void {
  const seen = new Set<string>();
  for (const s of specs) {
    const where = `Tool ${s.id}`;
    if (!ID_RE.test(s.id) || s.id.length > 64) throw new Error(`${where}: the id must be dotted lower case.`);
    if (seen.has(s.id)) throw new Error(`${where}: the id is used twice.`);
    seen.add(s.id);
    if (!CATEGORY_ORDER.includes(s.category)) throw new Error(`${where}: unknown category.`);
    if (!CLASS_ORDER.includes(s.permission)) throw new Error(`${where}: unknown permission class.`);
    const need = requiredClasses(s);
    if (need[need.length - 1] !== s.permission) throw new Error(`${where}: its effects need ${need[need.length - 1]}, so that must be its permission class.`);
    if ((s.audit === 'observation') !== (s.permission === 'read')) throw new Error(`${where}: read tools are observations and everything else is an action.`);
    if (s.providers !== 'any' && (!s.providers.length || s.providers.some((p) => !CALLER_KINDS.includes(p)))) throw new Error(`${where}: providers must be 'any' or caller kinds.`);
    if (!Number.isInteger(s.timeoutMs) || s.timeoutMs < 1 || s.timeoutMs > 600_000) throw new Error(`${where}: the timeout must be 1 ms to 10 minutes.`);
    if (s.effects.credentials !== 'never') throw new Error(`${where}: no tool handles credentials.`);
    if (s.run && (s.approval === 'blocked' || need.some((c) => NEVER_GRANTED.includes(c)) || s.effects.network !== 'none' || s.effects.process === 'caller-command')) {
      throw new Error(`${where}: blocked tools, tools needing a class never granted here, network tools and command runners have no implementation in this build.`);
    }
  }
}

interface Caller {
  kind: CallerKind;
  id: string;
  granted: ReadonlySet<PermissionClass>;
  projects?: readonly string[];
}

/** The caller as this build honours it; undefined (denied everything) when it is not a well-formed caller. */
function normalizeCaller(raw: unknown): Caller | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Partial<Record<keyof ToolCaller, unknown>>;
  if (!CALLER_KINDS.includes(c.kind as CallerKind) || typeof c.id !== 'string' || !CALLER_ID_RE.test(c.id)) return undefined;
  const granted = new Set<PermissionClass>();
  for (const g of Array.isArray(c.granted) ? c.granted : []) if (CLASS_ORDER.includes(g as PermissionClass) && !NEVER_GRANTED.includes(g as PermissionClass)) granted.add(g as PermissionClass);
  // a malformed project list scopes the caller to nothing, never to everything
  const projects = c.projects === undefined ? undefined : Array.isArray(c.projects) ? c.projects.filter((p): p is string => typeof p === 'string' && SAFE_ID_RE.test(p)) : [];
  return { kind: c.kind as CallerKind, id: c.id, granted, ...(projects ? { projects } : {}) };
}

function offered(spec: ToolSpec, caller: Caller): boolean {
  return spec.providers === 'any' || spec.providers.includes(caller.kind);
}

function availabilityOf(spec: ToolSpec): ToolDescriptor['availability'] {
  try {
    const a = spec.availability();
    if (a.state === 'available' && !spec.run) return { state: 'unavailable', reason: 'This build has no implementation for it.' };
    return a.reason ? { state: a.state, reason: a.reason } : { state: a.state };
  } catch {
    return { state: 'unavailable', reason: 'Its availability could not be checked.' };
  }
}

/** A target as the audit may keep it: a project id and, at most, a path relative to the project. */
function auditTarget(projectId: string, rel?: string): ToolAuditRecord['target'] | undefined {
  if (!SAFE_ID_RE.test(projectId)) return undefined;
  const ok = typeof rel === 'string' && rel.length <= 1024 && !path.isAbsolute(rel) && !/^[\\/]|^[A-Za-z]:|\.\.(?:[\\/]|$)/.test(rel);
  return ok ? { projectId, path: rel } : { projectId };
}

function issuesText(error: z.ZodError, max: number, chars: number): string {
  const parts = error.issues.slice(0, max).map((i) => `${i.path.length ? i.path.map(String).join('.') : 'input'}: ${i.message}`);
  const more = error.issues.length > max ? `; and ${error.issues.length - max} more` : '';
  return `Invalid input. ${parts.join('; ')}${more}`.slice(0, chars);
}

export interface ToolRegistry {
  catalog(): ToolCatalog;
  authorize(caller: ToolCaller, toolId: string): ToolDecision;
  invoke(toolId: string, input: unknown, caller: ToolCaller, signal?: AbortSignal): Promise<ToolResult>;
  /** Newest first. For the owner’s own view: not for managed agents or MCP clients. */
  audit(): ToolAuditRecord[];
}

const DENIED = { code: 'DENIED', message: 'This tool is not available to this caller.' } as const;

/** The registry over a set of tools: built-in ones from createToolRegistry, or a test's own. */
export function registryFrom(specs: readonly ToolSpec[], opts: { limits?: Partial<ToolLimits> } = {}): ToolRegistry {
  checkSpecs(specs);
  const limits: ToolLimits = { ...TOOL_LIMITS, ...opts.limits };
  const ordered = [...specs].sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || a.id.localeCompare(b.id));
  const byId = new Map(ordered.map((s) => [s.id, s]));
  const required = new Map(ordered.map((s) => [s.id, requiredClasses(s)]));
  // the advertised schemas are generated from the very schemas that validate, so the two cannot drift apart
  const schemas = new Map(ordered.map((s) => [s.id, { input: z.toJSONSchema(s.input, { io: 'input' }) as JsonSchema, output: z.toJSONSchema(s.output) as JsonSchema }]));
  const records: ToolAuditRecord[] = [];
  let inFlight = 0;

  function decide(caller: Caller | undefined, toolId: unknown): { decision: ToolDecision; detail: ToolDecisionDetail; spec?: ToolSpec; message?: string } {
    const denied = (detail: ToolDecisionDetail, spec?: ToolSpec) => ({ decision: { allowed: false, reason: 'denied' as const }, detail, ...(spec ? { spec } : {}) });
    const spec = typeof toolId === 'string' ? byId.get(toolId) : undefined;
    if (!spec) return denied('unknown-tool');
    if (!caller || !offered(spec, caller)) return denied('not-offered', spec);
    if (!required.get(spec.id)!.every((c) => caller.granted.has(c))) return denied('not-granted', spec);
    // from here the caller may know the tool exists: it is offered to it and it holds the classes
    const a = availabilityOf(spec);
    if (a.state !== 'available') return { decision: { allowed: false, reason: 'not-invocable' }, detail: a.state === 'schema-only' ? 'schema-only' : 'unavailable', spec, message: a.reason ?? 'It cannot be called in this build.' };
    if (spec.approval === 'blocked') return { decision: { allowed: false, reason: 'not-invocable' }, detail: 'blocked', spec, message: 'It is not offered in this build.' };
    // per-call approval waits for the owner; this registry takes no approvals yet, so it refuses rather than run unapproved
    if (spec.approval === 'per-call') return { decision: { allowed: false, reason: 'approval-required' }, detail: 'approval-required', spec, message: `Each call needs ${ownerRef()}’s approval, which this build does not take here.` };
    return { decision: { allowed: true, reason: 'allowed' }, detail: 'allowed', spec };
  }

  function record(entry: ToolAuditRecord): void {
    records.push(entry);
    if (records.length > limits.audit) records.splice(0, records.length - limits.audit);
  }

  return {
    catalog(): ToolCatalog {
      const tools: ToolDescriptor[] = ordered.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        category: s.category,
        inputSchema: structuredClone(schemas.get(s.id)!.input),
        outputSchema: structuredClone(schemas.get(s.id)!.output),
        environment: s.environment,
        providers: s.providers === 'any' ? 'any' : [...s.providers],
        permission: s.permission,
        approval: s.approval,
        timeoutMs: s.timeoutMs,
        cancellable: s.cancellable,
        audit: s.audit,
        availability: availabilityOf(s),
      }));
      return { checkedAt: new Date().toISOString(), tools, permissionClasses: PERMISSION_CLASSES };
    },

    authorize(caller: ToolCaller, toolId: string): ToolDecision {
      return decide(normalizeCaller(caller), toolId).decision;
    },

    async invoke(toolId: string, input: unknown, caller: ToolCaller, signal?: AbortSignal): Promise<ToolResult> {
      const t0 = performance.now();
      const startedAt = new Date().toISOString();
      const who = normalizeCaller(caller);
      const d = decide(who, toolId);
      const spec = d.spec;
      const shownId = typeof toolId === 'string' ? toolId.slice(0, limits.shownIdChars) : '';
      let target: ToolAuditRecord['target'];
      const finish = (status: ToolResultStatus, body: { data?: unknown; error?: { code: string; message: string } }, shownAudit: 'observation' | 'action'): ToolResult => {
        record({
          at: startedAt,
          caller: who ? { kind: who.kind, id: who.id } : { kind: 'invalid', id: '(invalid)' },
          toolId: d.detail === 'unknown-tool' ? '(unknown)' : spec!.id,
          decision: d.detail,
          outcome: status,
          ...(body.error ? { code: body.error.code } : {}),
          elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
          audit: spec?.audit ?? 'observation',
          ...(target ? { target } : {}),
        });
        return { toolId: shownId, status, ...(body.data !== undefined ? { data: body.data } : {}), ...(body.error ? { error: body.error } : {}), trust: 'untrusted-data', audit: shownAudit, startedAt, endedAt: new Date().toISOString() };
      };

      // A refusal before authorization looks the same for every tool, known or not.
      if (d.decision.reason === 'denied' || !who || !spec) return finish('denied', { error: { ...DENIED } }, 'observation');
      if (d.decision.reason === 'not-invocable') return finish('unavailable', { error: { code: 'NOT_INVOCABLE', message: d.message! } }, spec.audit);
      if (d.decision.reason === 'approval-required') return finish('denied', { error: { code: 'APPROVAL_REQUIRED', message: d.message! } }, spec.audit);
      if (signal?.aborted) return finish('cancelled', { error: { code: 'CANCELLED', message: 'The call was cancelled before it started.' } }, spec.audit);
      if (inFlight >= limits.inFlight) return finish('unavailable', { error: { code: 'BUSY', message: 'Too many tool calls are running; try again when one finishes.' } }, spec.audit);
      const parsed = spec.input.safeParse(input === undefined ? {} : input);
      if (!parsed.success) return finish('invalid', { error: { code: 'INVALID_INPUT', message: issuesText(parsed.error, limits.issues, limits.issueChars) } }, spec.audit);

      const controller = new AbortController();
      let stopped: 'timeout' | 'cancelled' | undefined;
      const stop = (why: 'timeout' | 'cancelled') => {
        if (stopped) return;
        stopped = why;
        controller.abort();
      };
      const onAbort = () => stop('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => stop('timeout'), spec.timeoutMs);
      const ctx: ToolContext = {
        caller: Object.freeze({ kind: who.kind, id: who.id, granted: [...who.granted], ...(who.projects ? { projects: [...who.projects] } : {}) }),
        signal: controller.signal,
        target: (projectId, rel) => {
          target = auditTarget(projectId, rel);
        },
      };
      inFlight++;
      try {
        const work = Promise.resolve().then(() => spec.run!(parsed.data, ctx));
        // a run that settles after the call was stopped must not surface as an unhandled rejection
        work.catch(() => undefined);
        const halted = new Promise<never>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
        halted.catch(() => undefined);
        const data = await Promise.race([work, halted]);
        if (stopped) throw new Error('stopped');
        const checked = spec.output.safeParse(data);
        if (!checked.success) return finish('error', { error: { code: 'BAD_OUTPUT', message: 'The tool produced output outside its own schema; it was withheld.' } }, spec.audit);
        if (Buffer.byteLength(JSON.stringify(checked.data), 'utf8') > limits.outputBytes) return finish('error', { error: { code: 'OUTPUT_TOO_LARGE', message: `The output was larger than ${limits.outputBytes} bytes; it was withheld. Ask for less.` } }, spec.audit);
        return finish('ok', { data: checked.data }, spec.audit);
      } catch (error) {
        if (stopped === 'timeout') return finish('timeout', { error: { code: 'TIMEOUT', message: `The tool did not finish within ${spec.timeoutMs} ms and was stopped.` } }, spec.audit);
        if (stopped === 'cancelled') return finish('cancelled', { error: { code: 'CANCELLED', message: 'The call was cancelled and the tool was stopped.' } }, spec.audit);
        if (error instanceof ToolError) return finish(error.status, { error: { code: error.code, message: error.message } }, spec.audit);
        return finish('error', { error: { code: 'TOOL_FAILED', message: 'The tool failed.' } }, spec.audit);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        inFlight--;
      }
    },

    audit(): ToolAuditRecord[] {
      return records.map((r) => ({ ...r, caller: { ...r.caller }, ...(r.target ? { target: { ...r.target } } : {}) })).reverse();
    },
  };
}
