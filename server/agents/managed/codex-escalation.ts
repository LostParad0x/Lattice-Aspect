/**
 * What Codex asks when a command or a file change needs to leave its sandbox (2026-12-30, the owner, on a Swarm whose Coordinator
 * stood still at `npm test`: "there is no approve?"). Until then the card offered only Deny and Cancel. It now offers Allow
 * once in Standard Local: Codex's own `accept`, which covers this one request. `acceptForSession` and its rule amendments
 * are never sent.
 *
 * Allow once is offered only when the card can show what would happen: the command itself, or the files the change names
 * (item/fileChange/requestApproval carries none; they come with the item's own item/started). Project Restricted never
 * offers it, since its container is the point of that mode. Pure: no reads, no writes, nothing sent.
 */
import type { RequestParts, RuntimeDecision } from '../../../shared/unified.js';
import { REQUEST_PART_BUDGET, REQUEST_PART_TEXT } from './record-text.js';

/** One file of a Codex fileChange item, as its item/started gave it. */
export interface CodexFileEdit { path: string; to?: string; kind: 'add' | 'delete' | 'update'; diff: string }

/** The files a fileChange item names; undefined when it names none or one it names cannot be read. */
export function codexFileEdits(item: any): CodexFileEdit[] | undefined {
  if (item?.type !== 'fileChange' || !Array.isArray(item.changes) || !item.changes.length) return undefined;
  const out: CodexFileEdit[] = [];
  for (const c of item.changes) {
    const kind = c?.kind?.type ?? c?.kind;
    if (typeof c?.path !== 'string' || !c.path || !['add', 'delete', 'update'].includes(kind)) return undefined;
    out.push({ path: c.path, ...(typeof c.kind?.move_path === 'string' && c.kind.move_path ? { to: c.kind.move_path } : {}), kind, diff: typeof c.diff === 'string' ? c.diff : '' });
  }
  return out;
}

export interface CodexEscalation { title: string; detail: string; parts?: RequestParts; decisions: RuntimeDecision[] }

const RESTRICTED = 'This agent is Project Restricted, so nothing it does leaves its container and you can only say no. To allow things like this, change its access to Standard Local in Permissions.';
const UNSEEN = 'Codex didn’t say exactly what it would do, so you can only say no.';
const COMMAND = 'If you allow it, this command runs once outside Codex’s sandbox, as you. It can change files anywhere you can and use the internet.';
const EDIT = 'If you allow it, Codex makes this change once, as you, outside the folders it may write in.';
const VERB = { add: 'Add', delete: 'Delete', update: 'Change' } as const;

function result(title: string, lines: string[], allow: boolean, parts?: RequestParts): CodexEscalation {
  return { title, detail: lines.filter(Boolean).join('\n'), ...(parts ? { parts } : {}), decisions: allow ? ['allow-once', 'deny', 'cancel'] : ['deny', 'cancel'] };
}

/** The card for item/commandExecution/requestApproval. */
export function codexCommandEscalation(p: any, o: { restricted: boolean; cwd: string }): CodexEscalation {
  const command = typeof p?.command === 'string' ? p.command : '', reason = typeof p?.reason === 'string' ? p.reason.trim() : '';
  // a request of another kind (text typed into a running command) is not a command the card can show whole
  const shown = !!command.trim() && command.length <= REQUEST_PART_TEXT && (p?.kind === undefined || p?.kind === 'command');
  const host = typeof p?.networkApprovalContext?.host === 'string' ? p.networkApprovalContext.host : '';
  const notes = [
    ...(typeof p?.cwd === 'string' && p.cwd && p.cwd.toLowerCase() !== o.cwd.toLowerCase() ? [`Runs in ${p.cwd}`] : []),
    ...(host ? [`It asks to reach ${host}.`] : []),
    o.restricted ? RESTRICTED : shown ? COMMAND : UNSEEN,
  ];
  return result('Codex asks to run a command outside its sandbox', [reason, command, ...notes], shown && !o.restricted, { ...(reason ? { about: reason } : {}), ...(command ? { command } : {}), notes });
}

/** The card for item/fileChange/requestApproval, with the files its item named. */
export function codexFileEscalation(p: any, o: { restricted: boolean; edits?: readonly CodexFileEdit[] | undefined }): CodexEscalation {
  const reason = typeof p?.reason === 'string' ? p.reason.trim() : '', edits = o.edits ?? [];
  const names = edits.map((e) => `${VERB[e.kind]} ${e.path}${e.to ? `, moved to ${e.to}` : ''}`);
  const whole = edits.flatMap((e, i) => [names[i]!, e.diff.trimEnd()]), fits = (lines: string[]) => lines.join('\n').length <= REQUEST_PART_BUDGET - 1000;
  // grantRoot asks for a folder for the rest of the session, which is more than once
  const root = typeof p?.grantRoot === 'string' && p.grantRoot ? p.grantRoot : '';
  const shown = !!edits.length && fits(names) && reason.length < 500 && !root;
  const body = !shown ? names.slice(0, 20) : fits(whole) ? whole : [...names, 'The change itself is too long to show here.'];
  return result('Codex asks to change files outside its sandbox', [reason.slice(0, 500), ...body, ...(root ? [`It asks to write anywhere in ${root} from now on.`] : []), o.restricted ? RESTRICTED : shown ? EDIT : root ? 'That is more than one change, so you can only say no.' : UNSEEN], shown && !o.restricted);
}

/** Codex's word for the person's decision on either request: one time, no, or no and stop. */
export const codexEscalationAnswer = (decision: RuntimeDecision): 'accept' | 'decline' | 'cancel' => (decision === 'allow-once' ? 'accept' : decision === 'cancel' ? 'cancel' : 'decline');
