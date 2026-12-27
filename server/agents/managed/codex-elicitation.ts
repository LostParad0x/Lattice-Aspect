import { coded } from '../../lib/http.js';
import type { RuntimeAnswer, RuntimeDecision, RuntimeQuestion } from '../../../shared/unified.js';

/**
 * Codex's mcpServer/elicitation/request (pinned 0.160.0 schema; 2026-10-30, full-tool-access work). An MCP server asks the
 * user something through Codex: a form, a page to open, an identity check, or, with tool_call_mcp_elicitation on, the
 * approval for one of its tool calls. Unlike every other server request it has no itemId and its turnId is nullable, so it
 * cannot go through the item-bound guard in codex.ts.
 *
 * Fail-closed: a server not named for this agent, a mode or field this client cannot show, or a request for a secret is
 * answered with decline or cancel and a diagnostic. "Allow once" answers this one request: the protocol's persist options
 * (`_meta.persist`: session, always) are never sent back, so nothing is remembered in the user's Codex settings.
 */
export const ELICITATION_METHOD = 'mcpServer/elicitation/request';

export interface ElicitationResponse { action: 'accept' | 'decline' | 'cancel'; content: Record<string, unknown> | null; _meta: null }
export const elicitationRefusal = (action: 'decline' | 'cancel'): ElicitationResponse => ({ action, content: null, _meta: null });

type Field =
  | { key: string; kind: 'string'; required: boolean; min?: number; max?: number; format?: string }
  | { key: string; kind: 'number'; required: boolean; integer: boolean; min?: number; max?: number }
  | { key: string; kind: 'boolean'; required: boolean }
  | { key: string; kind: 'enum'; required: boolean; values: Map<string, string> }
  | { key: string; kind: 'multi'; required: boolean; values: Map<string, string>; min?: number; max?: number };

export type ElicitationPlan =
  | { kind: 'refuse'; action: 'decline' | 'cancel'; reason: string }
  | { kind: 'ask'; shape: 'approval' | 'form' | 'url'; server: string; title: string; detail: string; questions: RuntimeQuestion[]; decisions: RuntimeDecision[]; fields: Field[]; args: Record<string, unknown>; toolCall?: true };

const SERVER = /^[A-Za-z0-9_-]{1,128}$/, KEY = /^[A-Za-z0-9_.-]{1,128}$/;
const SECRET = /pass(word|code|phrase)|secret|token|api[ _-]?key|credential|private[ _-]?key|\bpin\b/i;
const MAX_FIELDS = 12, MAX_OPTIONS = 32, MAX_TEXT = 2000, MAX_PARAMS = 4000;
const str = (v: unknown, max = MAX_TEXT): string | undefined => typeof v === 'string' && v.length ? v.slice(0, max) : undefined;
const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** One form field, or undefined for a shape this client cannot show (the whole request is then refused). */
function readField(key: string, s: any, required: boolean): { field: Field; question: RuntimeQuestion; secret: boolean } | undefined {
  if (!KEY.test(key) || !s || typeof s !== 'object' || Array.isArray(s)) return undefined;
  const title = str(s.title, 200) ?? key, description = str(s.description, 500);
  const secret = SECRET.test(key) || SECRET.test(title) || (!!description && SECRET.test(description)) || s.format === 'password';
  const question = (options: string[], multiple = false): RuntimeQuestion => ({ id: key, question: description ? `${title}: ${description}` : title, options, multiple, ...(required ? {} : { optional: true }) });
  const pairs = (items: unknown): Map<string, string> | undefined => {
    if (!Array.isArray(items) || !items.length || items.length > MAX_OPTIONS) return undefined;
    const map = new Map<string, string>();
    for (const item of items) {
      const value = typeof item === 'string' ? item : item && typeof item === 'object' ? str((item as any).const, 500) : undefined;
      if (typeof value !== 'string') return undefined;
      map.set(typeof item === 'string' ? item : str((item as any).title, 200) ?? value, value);
    }
    return map;
  };
  if (s.type === 'array') {
    const items = s.items ?? {}, values = pairs(items.enum ?? items.oneOf ?? items.anyOf);
    return values ? { field: { key, kind: 'multi', required, values, ...(num(s.minItems) !== undefined ? { min: s.minItems } : {}), ...(num(s.maxItems) !== undefined ? { max: s.maxItems } : {}) }, question: question([...values.keys()], true), secret } : undefined;
  }
  if (s.type === 'string' && (s.enum || s.oneOf || s.enumNames)) {
    const names: unknown[] | undefined = Array.isArray(s.enumNames) && Array.isArray(s.enum) && s.enumNames.length === s.enum.length ? s.enum.map((value: unknown, i: number) => ({ const: value, title: s.enumNames[i] })) : undefined;
    const values = pairs(names ?? s.enum ?? s.oneOf);
    return values ? { field: { key, kind: 'enum', required, values }, question: question([...values.keys()]), secret } : undefined;
  }
  if (s.type === 'string') return { field: { key, kind: 'string', required, ...(num(s.minLength) !== undefined ? { min: s.minLength } : {}), ...(num(s.maxLength) !== undefined ? { max: s.maxLength } : {}), ...(typeof s.format === 'string' ? { format: s.format } : {}) }, question: question([]), secret };
  if (s.type === 'number' || s.type === 'integer') return { field: { key, kind: 'number', required, integer: s.type === 'integer', ...(num(s.minimum) !== undefined ? { min: s.minimum } : {}), ...(num(s.maximum) !== undefined ? { max: s.maximum } : {}) }, question: question([]), secret };
  if (s.type === 'boolean') return { field: { key, kind: 'boolean', required }, question: question(['Yes', 'No']), secret };
  return undefined;
}

/** What to do with one request. authorized: the MCP servers named for this agent, and the backends its grants connect. */
export function planElicitation(p: any, authorized: (server: string) => boolean): ElicitationPlan {
  const server = typeof p?.serverName === 'string' && SERVER.test(p.serverName) ? p.serverName : undefined;
  if (!server) return { kind: 'refuse', action: 'cancel', reason: 'An MCP request came without a usable server name; it was refused and nothing was granted.' };
  if (!authorized(server)) return { kind: 'refuse', action: 'decline', reason: `The MCP server ${server} is not named for this agent, so its request was declined without being shown.` };
  const args = { serverName: server, mode: String(p.mode ?? '').slice(0, 40), threadId: p.threadId, ...(p.turnId ? { turnId: p.turnId } : {}) };
  if (p.mode === 'openai/userVerification') return { kind: 'refuse', action: 'cancel', reason: `${server} asked for an identity check, which only the Codex app can perform. It was cancelled; nothing was verified or granted.` };
  if (p.mode === 'url') {
    const message = str(p.message), raw = str(p.url);
    let url: URL | undefined;
    try { url = raw ? new URL(raw) : undefined; } catch { url = undefined; }
    const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!url || !(url.protocol === 'https:' || local) || url.username || url.password || !str(p.elicitationId, 512)) return { kind: 'refuse', action: 'cancel', reason: `${server} asked you to open a link this client will not show (it must be https, without a sign-in inside the address). It was cancelled.` };
    return { kind: 'ask', shape: 'url', server, title: `${server} asks you to open a page`, detail: `${message ?? 'The server asks you to continue in your browser.'}\n\n${url.href}\n\nLattice Aspect does not open it for you. "Allow once" tells the server you will open it yourself.`, questions: [], decisions: ['allow-once', 'deny', 'cancel'], fields: [], args: { ...args, elicitationId: str(p.elicitationId, 512), host: url.host } };
  }
  if (p.mode !== 'form' && p.mode !== 'openai/form' && p.mode !== 'openaiForm') return { kind: 'refuse', action: 'cancel', reason: `${server} sent a kind of request this client does not support (${args.mode || 'none'}). It was cancelled and nothing was granted.` };
  const schema = p.requestedSchema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return { kind: 'refuse', action: 'cancel', reason: `${server} sent a form this client cannot show. It was cancelled and nothing was granted.` };
  const keys = Object.keys(schema.properties), required = new Set<string>(Array.isArray(schema.required) ? schema.required.filter((k: unknown): k is string => typeof k === 'string') : []);
  if (keys.length > MAX_FIELDS) return { kind: 'refuse', action: 'cancel', reason: `${server} sent a form with more than ${MAX_FIELDS} fields, which this client does not show. It was cancelled.` };
  if ([...required].some(k => !keys.includes(k))) return { kind: 'refuse', action: 'cancel', reason: `${server} sent a form that requires a field it does not describe. It was cancelled.` };
  const message = str(p.message) ?? `${server} needs your input.`, meta = p._meta && typeof p._meta === 'object' && !Array.isArray(p._meta) ? p._meta : {};
  if (!keys.length) {
    // An empty form is a yes or no; with tool_call_mcp_elicitation on, this is the approval for one tool call.
    const tool = str(meta.tool_title, 200) ?? str(meta.tool_name, 200), params = meta.tool_params === undefined ? undefined : JSON.stringify(meta.tool_params);
    const shown = params && params.length > MAX_PARAMS ? `${params.slice(0, MAX_PARAMS)}…` : params;
    // toolCall: Codex's own approval for one tool call (_meta.codex_approval_kind mcp_tool_call), the only yes or no a Trusted
    // agent's runtime answers by itself (codex.ts); a server's own confirmation is planned the same and goes to the person
    return { kind: 'ask', shape: 'approval', ...(meta.codex_approval_kind === 'mcp_tool_call' ? { toolCall: true as const } : {}), server, title: tool ? `${server} asks to run ${tool}` : `${server} asks for your approval`, detail: `${message}${shown ? `\n\nWhat it would run:\n${shown}` : ''}\n\n"Allow once" answers this request only; nothing is remembered.`, questions: [], decisions: ['allow-once', 'deny', 'cancel'], fields: [], args: { ...args, ...(tool ? { tool } : {}) } };
  }
  const fields: Field[] = [], questions: RuntimeQuestion[] = [];
  for (const key of keys) {
    const read = readField(key, schema.properties[key], required.has(key));
    if (!read) return { kind: 'refuse', action: 'cancel', reason: `${server} sent a form with a field this client cannot show (${KEY.test(key) ? key : 'unnamed'}). It was cancelled and nothing was granted.` };
    if (read.secret) return { kind: 'refuse', action: 'decline', reason: `${server} asked you to type a secret into a form (${read.field.key}). Lattice Aspect does not collect or store secrets, so it was declined; sign in through the server's own page instead.` };
    fields.push(read.field); questions.push(read.question);
  }
  return { kind: 'ask', shape: 'form', server, title: `${server} needs your input`, detail: message, questions, decisions: ['answer', 'deny', 'cancel'], fields, args };
}

function oneValue(field: Field, answers: string[]): unknown {
  const bad = (why: string) => coded(`${field.key}: ${why}`, 'BAD_REQUEST');
  const text = answers[0]?.trim() ?? '';
  if (field.kind === 'multi') {
    const picked = answers.flatMap(a => a.split(',')).map(a => a.trim()).filter(Boolean), out: string[] = [];
    for (const label of picked) { const value = field.values.get(label) ?? ([...field.values.values()].includes(label) ? label : undefined); if (value === undefined) throw bad('choose from the listed options.'); if (!out.includes(value)) out.push(value); }
    if (field.min !== undefined && out.length < field.min || field.max !== undefined && out.length > field.max) throw bad('choose a different number of options.');
    return out;
  }
  if (field.kind === 'enum') { const value = field.values.get(text) ?? ([...field.values.values()].includes(text) ? text : undefined); if (value === undefined) throw bad('choose one of the listed options.'); return value; }
  if (field.kind === 'boolean') { const v = text.toLowerCase(); if (['yes', 'true'].includes(v)) return true; if (['no', 'false'].includes(v)) return false; throw bad('answer yes or no.'); }
  if (field.kind === 'number') { const n = Number(text); if (!text || !Number.isFinite(n) || field.integer && !Number.isInteger(n)) throw bad(`enter ${field.integer ? 'a whole number' : 'a number'}.`); if (field.min !== undefined && n < field.min || field.max !== undefined && n > field.max) throw bad('that number is out of range.'); return n; }
  if (field.min !== undefined && text.length < field.min || field.max !== undefined && text.length > field.max) throw bad('that answer has the wrong length.');
  if (field.format === 'email' && !/^[^\s@]+@[^\s@]+$/.test(text)) throw bad('enter an email address.');
  if (field.format === 'uri') { try { new URL(text); } catch { throw bad('enter a full web address.'); } }
  if (field.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw bad('enter a date as YYYY-MM-DD.');
  if (field.format === 'date-time' && Number.isNaN(Date.parse(text))) throw bad('enter a date and time.');
  return text;
}

/** The response for the user's decision. Throws on an answer that does not fit the form, before anything is sent. */
export function elicitationAnswer(plan: Extract<ElicitationPlan, { kind: 'ask' }>, answer: RuntimeAnswer): ElicitationResponse {
  if (answer.decision === 'cancel') return elicitationRefusal('cancel');
  if (answer.decision === 'deny') return elicitationRefusal('decline');
  if (!plan.decisions.includes(answer.decision)) throw coded('This request does not offer that decision.', 'FORBIDDEN');
  // never persist: `_meta` stays null, so "Allow once" is once
  if (plan.shape === 'approval') return { action: 'accept', content: {}, _meta: null };
  if (plan.shape === 'url') return { action: 'accept', content: null, _meta: null };
  const content: Record<string, unknown> = {};
  for (const field of plan.fields) {
    const given = (answer.answers?.[field.key] ?? []).map(a => a.slice(0, MAX_TEXT)).filter(a => a.trim());
    if (!given.length) { if (field.required) throw coded(`${field.key}: this field is required.`, 'BAD_REQUEST'); continue; }
    content[field.key] = oneValue(field, given);
  }
  return { action: 'accept', content, _meta: null };
}
