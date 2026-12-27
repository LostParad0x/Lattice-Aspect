import type { AgentEvent, AgentProvider } from '../../shared/types.js';
import type { HandoffFact, HandoffRefs, SessionIdentity } from '../../shared/orchestration.js';
import type { CommitInfo, TreeState } from '../lib/git.js';
import { redactSecrets } from '../agents/redact.js';
import { HANDOFF_HEADER, RELAY_NOTE } from '../agents/relay-note.js';
import type { RepositoryEvidence } from '../../shared/unified.js';
import { RUNTIME_NAME } from '../../shared/identity.js';

/**
 * A handoff's first draft, assembled without a model: what Agentic OS checked itself (git, read just now) is kept apart
 * from what the source agent's transcript says (its claims, not verified), and both stay short. Nothing is summarized by
 * a paid model; the owner edits the draft before anything is sent. "A predecessor claim is a claim, not a fact", as Orgtree's
 * handoff records put it (engine/backend/orgtree/handoff.py; see THIRD_PARTY_NOTICES.md).
 */

export type HandoffKind = 'review' | 'handoff';

export const DEFAULT_OBJECTIVE: Record<HandoffKind, string> = {
  review: "Review this work for correctness, regressions and missed requirements, and report what you find. Don't change files unless the user asks.",
  handoff: 'Pick up from here and continue the work described above. Check the current state of the repository before changing anything.',
};

const EXCERPT_MAX = 1200;
const CLAIMS_MAX = 5;
const FILES_MAX = 8;
export const BODY_MAX = 8000;

/** Commands that report on the work: tests, type checks, builds, linters, diff checks. */
const CHECK_RE = /\b(npm(\.cmd)? (run )?(check|test|lint|build|typecheck)|npx (vitest|jest|tsc|eslint)|vitest|jest|pytest|tsc( |$)|cargo (test|check|build)|go (test|vet)|dotnet test|git diff --check|ruff|mypy)\b/i;

export interface DraftInput {
  kind: HandoffKind;
  ref: string;
  project?: { name: string; rootPath?: string };
  source: { key: string; title: string; provider: AgentProvider; sessionId: string; app?: boolean; startedAt?: string };
  target: SessionIdentity;
  /** The source transcript's newest events (bounded), already redacted by the parser. */
  events: AgentEvent[];
  /** Paths the source's tool calls named, newest first. */
  paths?: string[];
  git?: TreeState;
  baseline?: RepositoryEvidence;
  /** The project's folder (shown, and the base for touched files), even when it is not a repository of its own. */
  root?: string;
  /** Why there are no repository facts, when Agentic OS knows (a parent folder's repository, say). */
  gitNote?: string;
  commits?: CommitInfo[];
  objective?: string;
  now: string;
}

export interface DraftOutput {
  text: string;
  objective: string;
  facts: HandoffFact[];
  refs?: HandoffRefs;
  warnings: string[];
}

/** A local date and time, e.g. 2026-10-04 20:01 (date and hours both local, as the owner reads them). */
export function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  // local time with its offset, so it cannot be misread beside the handoff header's UTC time (2026-11-03)
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off < 0 ? '-' : '+'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${zone}`;
}

/** A runtime's name, every runtime alike (the carry-on hands over from and to all seven). */
function label(p: AgentProvider): string {
  return RUNTIME_NAME[p] ?? p;
}

/** Control characters other than tab, newline and carriage return go: they can hide text or move a terminal's cursor. */
function stripControls(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) continue;
    out += ch;
  }
  return out;
}

/**
 * Quote another agent's words so they cannot pass for the user's or for Agentic OS's: every line is a Markdown quote,
 * control characters go, and the fixed lead lines Agentic OS uses are marked as quoted text.
 */
export function quoteAgentText(text: string, max = EXCERPT_MAX): string {
  let t = stripControls(redactSecrets(text)).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  for (const lead of [HANDOFF_HEADER, RELAY_NOTE]) t = t.split(lead).join(`[quoted] ${lead}`);
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return t
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/** Check commands the source ran, with how their output ended: claims from its own transcript. */
export function checkClaims(events: AgentEvent[]): HandoffFact[] {
  const results = new Map<string, AgentEvent>();
  for (const e of events) if (e.kind === 'tool_result' && e.tool?.callId) results.set(e.tool.callId, e);
  const out: HandoffFact[] = [];
  for (let i = events.length - 1; i >= 0 && out.length < CLAIMS_MAX; i--) {
    const e = events[i]!;
    if (e.kind !== 'tool_call' || e.sidechain || !e.tool?.summary || !CHECK_RE.test(e.tool.summary)) continue;
    const cmd = e.tool.summary.replace(/\s+/g, ' ').trim().slice(0, 120);
    const res = e.tool.callId ? results.get(e.tool.callId) : undefined;
    const last = res?.text
      ?.split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop()
      ?.slice(0, 160);
    const text = res ? `Ran \`${cmd}\`${res.isError ? ', which reported an error' : ''}${last ? `; its output ended: "${redactSecrets(last).replace(/"/g, "'")}"` : ''}` : `Ran \`${cmd}\` (no result recorded yet)`;
    if (!out.some((f) => f.text === text)) out.push({ text, basis: 'transcript', source: `${e.tool.name} call in the source transcript${e.at ? ` at ${clock(e.at)}` : ''}` });
  }
  return out.reverse();
}

/** Files the source's tool calls touched inside the project folder, relative and newest first. */
export function touchedFiles(paths: string[] | undefined, root: string | undefined): string[] {
  if (!paths?.length || !root) return [];
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '');
  const r = norm(root).toLowerCase();
  const out: string[] = [];
  for (const p of paths) {
    const n = norm(p);
    if (!n.toLowerCase().startsWith(`${r}\\`)) continue;
    const rel = n.slice(r.length + 1).replace(/\\/g, '/');
    if (rel && !rel.startsWith('.git/') && !out.includes(rel)) out.push(rel);
    if (out.length >= FILES_MAX) break;
  }
  return out;
}

export function buildHandoffDraft(input: DraftInput): DraftOutput {
  const facts: HandoffFact[] = [];
  const warnings: string[] = [];
  const objective = (input.objective ?? '').trim() || DEFAULT_OBJECTIVE[input.kind];
  const root = input.root ?? input.git?.root ?? input.project?.rootPath;
  const lines: string[] = [];
  const what = input.kind === 'review' ? 'Review request' : 'Handoff';
  lines.push(`${what}${input.project ? ` for ${input.project.name}` : ''} (ref ${input.ref})`);
  lines.push(`From: "${input.source.title.slice(0, 120)}", ${label(input.source.provider)} session ${input.source.sessionId.slice(0, 8)}${input.source.app ? ` (${label(input.source.provider)} app)` : ''}`);
  if (root) lines.push(`Folder: ${root}`);
  lines.push('');

  const machineStart = lines.length;
  const checked: string[] = [];
  if (input.git) {
    const g = input.git;
    const at = `git, read by Lattice Aspect at ${clock(input.now)}`;
    const branch = `Branch ${g.branch ?? 'unknown'}${g.head ? ` at ${g.head}` : ''}; ${g.dirty} uncommitted file${g.dirty === 1 ? '' : 's'}${g.inProgress ? `; a ${g.inProgress} is in progress` : ''}.`;
    checked.push(branch);
    facts.push({ text: branch, basis: 'verified', source: at });
    const since = input.source.startedAt;
    const commits = (input.commits ?? []).filter((c) => !since || c.at >= since).slice(0, 5);
    const c = commits.length ? `Commits since the source started: ${commits.map((x) => `${x.hash} ${x.subject.slice(0, 80)}`).join('; ')}.` : 'No commits since the source started.';
    checked.push(c);
    facts.push({ text: c, basis: 'verified', source: at });
  } else if (root) {
    warnings.push(input.gitNote ?? 'The project folder is not a git repository Lattice Aspect could read, so the draft has no branch or commit facts.');
  }
  if (checked.length) {
    lines.push(`Checked by Lattice Aspect (${clock(input.now)}):`);
    for (const l of checked) lines.push(`- ${l}`);
    lines.push('');
  }
  if (input.baseline) {
    const b = input.baseline;
    lines.push(`Source turn baseline (${clock(b.observedAt)}): ${b.tree ? `HEAD ${b.head ?? 'unborn'}, ${b.dirty} pre-existing dirty files, fingerprint ${b.tree}.` : b.unavailable}`);
    if (b.files.length) lines.push(`Pre-existing dirty paths: ${b.files.slice(0, 12).map((f) => f.path).join(', ')}${b.files.length > 12 || b.truncated ? ' (bounded excerpt)' : ''}.`);
    if (input.git?.files?.length) lines.push(`Current dirty file manifest: ${input.git.files.slice(0, 12).map((f) => `${f.path} [${f.hash.slice(0, 12)}]`).join('; ')}.`);
    lines.push('Differences between these observations are not authorship evidence. Other actors may have changed files. Agent tool results and prose remain separate claims.', '');
  }

  // Machine observations are displayed beside the editor and rendered afresh by prepare().
  // The editable body is retained byte-for-byte when those observations are refreshed.
  lines.splice(machineStart);
  const fromTranscript: string[] = [];
  const last = [...input.events].reverse().find((e) => e.role === 'assistant' && e.kind === 'text' && !e.sidechain && e.text?.trim());
  const claims = checkClaims(input.events);
  const files = touchedFiles(input.paths, root);
  if (last?.text) {
    fromTranscript.push(`- Its last message${last.at ? ` (${clock(last.at)})` : ''}:\n${quoteAgentText(last.text)}`);
    facts.push({ text: `Its last message${last.at ? ` at ${clock(last.at)}` : ''} (quoted, ${Math.min(last.text.length, EXCERPT_MAX)} characters)`, basis: 'transcript', source: 'the source transcript' });
  } else warnings.push('The source transcript has no assistant message to quote yet.');
  for (const c of claims) {
    fromTranscript.push(`- ${c.text}`);
    facts.push(c);
  }
  if (files.length) {
    const f = `Files its tool calls touched: ${files.join(', ')}`;
    fromTranscript.push(`- ${f}`);
    facts.push({ text: f, basis: 'transcript', source: 'tool calls in the source transcript' });
  }
  if (fromTranscript.length) {
    lines.push("From the source's transcript (its own record, not verified):");
    lines.push(...fromTranscript);
    lines.push('');
  }
  if (input.source.key === input.target.key) warnings.push('The source and the target are the same session.');

  lines.push('Asked of you:');
  lines.push(objective);
  lines.push('');
  lines.push('Reply in this conversation. Check anything above against the repository yourself before relying on it.');

  let text = lines.join('\n');
  if (text.length > BODY_MAX) {
    text = `${text.slice(0, BODY_MAX - 1)}…`;
    warnings.push(`The draft was cut to ${BODY_MAX} characters.`);
  }
  const refs: HandoffRefs | undefined = input.git ? { root: input.git.root, ...(input.git.branch ? { branch: input.git.branch } : {}), ...(input.git.head ? { head: input.git.head } : {}), dirty: input.git.dirty, tree: input.git.tree, files: input.git.files, strength: input.git.strength, omittedFiles: input.git.omittedFiles, baseline: input.baseline, observedAt: input.now } : undefined;
  return { text, objective, facts, ...(refs ? { refs } : {}), warnings };
}

/**
 * A carry-on's draft (upgrade plan addition A, 2026-11-11): a handoff body for an agent taking over a task from a
 * conversation that stopped at a limit, assembled without a model from that conversation's own record. What was asked
 * (the messages it was sent: the owner's words, or a confirmed handoff, quoted), what was done (its last message and the
 * checks it ran, quoted as its claims), what is left (its own plan's open steps, and the request its turn stopped on), the
 * files its tool calls touched, and where it stopped. Kept to `budget` characters, shortening the quotes before cutting.
 * The repository's facts are not part of the body: prepare() puts them in front, read afresh (renderedHandoff).
 */
export interface CarryOnDraftInput {
  ref: string;
  project?: { name: string };
  source: { title: string; runtime: string; sessionId: string };
  /** The limit in plain words: its title and detail, and its reset line when there is one. */
  stopped: string;
  /** The provider's own words for the stop, quoted after it (they may give a reset time Agentic OS could not read). */
  stoppedWords?: string;
  /** Messages the conversation was sent, oldest first. */
  asked: Array<{ text: string; at?: string; handoff?: boolean }>;
  /** The text of the send whose turn stopped at the limit. */
  stoppedRequest?: string;
  /** The conversation's own record (bounded), for its last message and the checks it ran. */
  events: AgentEvent[];
  files: string[];
  plan?: { open: string[]; done: number; total: number };
  root?: string;
  receiver: string;
  budget: number;
  /** The stopped turn's outcome is unknown: it may have changed files before it stopped. */
  outcomeUnknown?: boolean;
}

export const CARRY_ON_OBJECTIVE = 'Carry on with the task above from where it stopped. Check the current state of the repository yourself before changing anything: what is quoted above is that conversation\'s record (the messages it was sent and its own account of its work), not verified.';

/**
 * The text of a message as its sender wrote it, without the context packet Agentic OS put in front of it for Claude and
 * Codex (`{"format":"agentic-context/1",...}` on one line, then a blank line: claude.ts and codex.ts join them so, and the
 * native transcript records the joined text). A text with no packet in front is returned as it is.
 */
export function withoutContextPacket(text: string): string {
  if (!/^\s*\{"format":"agentic-context\//.test(text)) return text;
  // the packet is one JSON line (JSON.stringify escapes every newline inside it), so the first newline ends it
  const end = text.indexOf('\n');
  return end < 0 ? '' : text.slice(end + 1).replace(/^\s*\n/, '');
}

export function buildCarryOnDraft(input: CarryOnDraftInput): { text: string; objective: string; warnings: string[] } {
  const warnings: string[] = [];
  const budget = Math.max(1000, Math.min(BODY_MAX, input.budget));
  const userAsks = input.asked.filter((a) => a.text.trim());
  const last = [...input.events].reverse().find((e) => e.role === 'assistant' && e.kind === 'text' && !e.sidechain && e.text?.trim());
  const claims = checkClaims(input.events);
  const compose = (size: { request: number; earlier: number; lastMessage: number; claims: number; files: number }) => {
    const lines: string[] = [];
    lines.push(`Carrying on${input.project ? ` for ${input.project.name}` : ''} (ref ${input.ref})`);
    lines.push(`From: "${input.source.title.slice(0, 120)}", a ${input.source.runtime} conversation (${input.source.sessionId.slice(0, 8)}), which stopped:`);
    lines.push(input.stopped);
    if (input.stoppedWords?.trim()) lines.push(`Its runtime's own words for the stop (quoted):\n${quoteAgentText(input.stoppedWords, 400)}`);
    if (input.root) lines.push(`Folder: ${input.root}`);
    lines.push('');
    // what each quote is, said where it is: the fixed first line of every handoff calls quoted material "that agent's
    // output", which the messages the conversation was sent are not
    lines.push('The quoted lines (starting with >) below are: under "What was asked", the messages that conversation was sent (by the user, a room or an assistant), not words addressed to you; under "What was done", and the plan steps under "What is left", that agent\'s own output.');
    lines.push('');
    const request = input.stoppedRequest?.trim();
    const earlier = userAsks.filter((a) => a.text.trim() !== request).slice(-size.earlier);
    if (request || earlier.length) {
      lines.push('What was asked (quoted: the messages that conversation was sent, not that agent\'s output):');
      for (const a of earlier) lines.push(`- ${a.handoff ? 'A confirmed handoff' : 'Earlier'}${a.at ? ` (${clock(a.at)})` : ''}:\n${quoteAgentText(a.text, 240)}`);
      if (request) lines.push(`- The request its turn stopped on:\n${quoteAgentText(request, size.request)}`);
      lines.push('');
    }
    const done: string[] = [];
    if (last?.text && size.lastMessage) done.push(`- Its last message${last.at ? ` (${clock(last.at)})` : ''}:\n${quoteAgentText(last.text, size.lastMessage)}`);
    for (const c of claims.slice(-size.claims)) done.push(`- ${c.text}`);
    if (input.files.length && size.files) done.push(`- Files its tool calls touched: ${input.files.slice(0, size.files).join(', ')}${input.files.length > size.files ? ` and ${input.files.length - size.files} more` : ''}`);
    if (done.length) { lines.push("What was done (from that conversation's own record, not verified; its quoted lines are that agent's own output):", ...done, ''); }
    const left: string[] = [];
    // the plan's steps are that agent's own words: quoted like its messages (redacted, control characters out, marked)
    if (input.plan?.open.length) left.push(`- Its own plan's steps not marked done (${input.plan.done} of ${input.plan.total} done):\n${quoteAgentText([...input.plan.open.slice(0, 6).map((s) => `• ${s.replace(/\s+/g, ' ').slice(0, 120)}`), ...(input.plan.open.length > 6 ? [`• and ${input.plan.open.length - 6} more`] : [])].join('\n'), 900)}`);
    if (request) left.push('- The request above: its turn stopped at the limit before it was finished.');
    if (input.outcomeUnknown) left.push('- Whether that turn changed anything before it stopped is not known: look at the repository first.');
    if (left.length) lines.push('What is left:', ...left, '');
    lines.push(`Asked of you (${input.receiver}):`);
    lines.push(CARRY_ON_OBJECTIVE);
    lines.push('');
    lines.push('Reply in this conversation.');
    return lines.join('\n');
  };
  const sizes = [
    { request: 1500, earlier: 3, lastMessage: 1200, claims: 5, files: 8 },
    { request: 900, earlier: 1, lastMessage: 600, claims: 3, files: 8 },
    { request: 500, earlier: 0, lastMessage: 300, claims: 1, files: 5 },
    { request: 300, earlier: 0, lastMessage: 0, claims: 0, files: 3 },
  ];
  let text = '';
  for (const size of sizes) { text = compose(size); if (text.length <= budget) break; }
  if (text.length > budget) { text = `${text.slice(0, budget - 1)}…`; warnings.push(`The draft was cut to ${budget.toLocaleString()} characters, what ${input.receiver} is given at most.`); }
  else if (text.length < compose(sizes[0]!).length) warnings.push(`The quotes were shortened to keep the draft within ${budget.toLocaleString()} characters, what ${input.receiver} is given at most.`);
  if (!last?.text) warnings.push('The conversation has no message of its own to quote yet.');
  return { text, objective: CARRY_ON_OBJECTIVE, warnings };
}

/** What changed between the repository a handoff was reviewed against and the one there now, in plain words. */
export function describeTreeChange(before: HandoffRefs | undefined, after: TreeState | undefined): string {
  if (!before) return 'The repository changed since you reviewed this handoff.';
  if (!after) return 'The repository can no longer be read, so the facts in this handoff cannot be rechecked.';
  const parts: string[] = [];
  if (before.head !== after.head) parts.push(`HEAD moved from ${before.head ?? 'none'} to ${after.head ?? 'none'}`);
  if (before.branch !== after.branch) parts.push(`the branch is now ${after.branch ?? 'unknown'}`);
  if (before.dirty !== after.dirty) parts.push(`${after.dirty} uncommitted files (was ${before.dirty ?? 0})`);
  if (!parts.length) parts.push('the uncommitted changes are different');
  return `The repository changed since you reviewed this handoff: ${parts.join('; ')}. Open a fresh handoff review, refresh its facts and approve the new message.`;
}

export function renderHandoffFacts(refs: HandoffRefs | undefined): string {
  if (!refs?.tree) return 'Current repository observation: unavailable. No source repository was authorized or bounded evidence could not be obtained. No target-repository facts were substituted.';
  const files = refs.files ?? [], lines = [`Current repository observation by Lattice Aspect (${refs.observedAt})`, `Folder: ${refs.root}`, `Branch: ${refs.branch ?? 'unknown'}; HEAD: ${refs.head ?? 'unborn'}; dirty paths: ${refs.dirty ?? 'unknown'}.`, `Fingerprint: ${refs.tree}`, `Evidence: ${refs.strength ?? 'qualified'}. Up to 20,000 directory entries, 2,000 dirty paths, 16 MB per content-read file and 64 MB total. Omitted paths/scan-bound marker: ${refs.omittedFiles ?? 0}.`, 'Sensitive paths, links, nested repositories and large files use explicitly qualified evidence; their contents are not established.'];
  for (const file of files.slice(0, 12)) lines.push(`- ${file.path.slice(0, 240)}: ${file.strength ?? 'content'}${file.omission ? `; ${file.omission}` : ''}`);
  if (files.length > 12) lines.push(`${files.length - 12} further fingerprinted paths are retained in the approval evidence, outside this message excerpt.`);
  if (refs.baseline) lines.push(`Source turn baseline: ${refs.baseline.tree ?? 'unavailable'} at ${refs.baseline.observedAt}; ${refs.baseline.dirty ?? 'unknown'} pre-existing dirty paths. Later differences are not authorship proof.`);
  return lines.join('\n');
}
export function renderedHandoff(body: string, refs: HandoffRefs | undefined) { return `${renderHandoffFacts(refs)}\n\nReviewed handoff body (source claims and edited prose; repository observations above are current):\n${body}`; }
