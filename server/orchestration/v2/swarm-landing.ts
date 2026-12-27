import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { coded } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import { withoutServiceSecrets } from '../../lib/service-secrets.js';
import { systemTool } from '../../lib/git-safety.js';
import { runGit } from '../../vault/vault-git.js';
import type { AgentWorktree, CombineResult, SelectiveResult, WorktreeService } from '../worktrees.js';
import type { RunAgentBinding, SwarmRunMeta } from './dispatcher.js';
import type { ManagedSessionLike } from './live-bridges.js';

/**
 * A swarm's work brought out of its agents' copies (the Swarm redesign, phase 2, 2026-12-09), only on the person's
 * press: "Put it into main" writes the combined changes into the project folder through the same selective three-way
 * integration Team Workspaces use (WorktreeService.integrateSelected), and "Open a pull request" pushes a branch named
 * for the swarm, built from the run's starting branch with the combined changes, and opens a pull request with `gh`.
 * Neither stages, commits or switches anything in the project folder: Put into main writes files the person then
 * commits as they like; the pull request's commit is made in a temporary index (WorktreeService.commitCombined).
 *
 * Only the agents the swarm made (scoped workers and a scoped Coordinator, each in its own worktree) bring changes.
 * An existing agent the person attached keeps its own place, and its changes go in through its own team or
 * conversation; it is named, never swept in.
 */

export interface SwarmLandingDeps {
  readonly worktrees: WorktreeService;
  readonly listRunAgents: (runId: string) => readonly RunAgentBinding[];
  readonly getRunMeta: (runId: string) => SwarmRunMeta | undefined;
  readonly sessions: () => readonly ManagedSessionLike[];
  /** How `gh` is started: its executable and any leading arguments (a stand-in script in tests). Undefined: not installed. */
  readonly gh?: () => GhCommand | undefined;
}

export interface GhCommand { readonly exe: string; readonly args: readonly string[] }

export interface LandingPart { readonly wt: AgentWorktree; readonly handle: string; readonly agentId: string; readonly sessionId: string }

export interface LandingPreview {
  readonly files: CombineResult['files'];
  readonly conflicts: CombineResult['conflicts'];
  readonly leftOut: CombineResult['leftOut'];
  /** Agents whose work does not come in here, and why (an attached existing agent, a copy that is gone). */
  readonly outside: ReadonlyArray<{ readonly who: string; readonly why: string }>;
  readonly folder?: { readonly top: string; readonly branch?: string };
  readonly baseBranch?: string;
  readonly putIn: { readonly ok: boolean; readonly why?: string };
  readonly pullRequest: { readonly ok: boolean; readonly why?: string; readonly remote?: string; readonly base?: string };
}

const BUSY = new Set(['starting', 'running', 'working', 'sending', 'interrupt-requested', 'awaiting-approval', 'awaiting-input']);
const GIT_PUSH_MS = 120_000;
const GH_MS = 60_000;
const BODY_MAX = 60_000;

const titleOf = (s: ManagedSessionLike | undefined, b: RunAgentBinding) => s?.title?.trim() || b.preservedIdentity?.title || b.agentId;
const list = (xs: readonly string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The agents whose copies bring this run's changes, in the order they joined, and those whose work stays outside. */
export async function landingParts(deps: SwarmLandingDeps, runId: string): Promise<{ parts: LandingPart[]; outside: Array<{ who: string; why: string }> }> {
  const sessions = deps.sessions();
  const parts: LandingPart[] = [], outside: Array<{ who: string; why: string }> = [];
  const bindings = [...deps.listRunAgents(runId)].sort((a, b) => a.attachedAt.localeCompare(b.attachedAt));
  for (const b of bindings) {
    const s = sessions.find((x) => x.id === b.managedSessionId), who = titleOf(s, b);
    if (b.kind !== 'scoped_worker') { outside.push({ who, why: 'An agent you attached works in its own place; bring its changes in from its own conversation or team.' }); continue; }
    const wt = b.worktreePath ? await deps.worktrees.describeAsync(b.worktreePath) : undefined;
    if (!wt) { outside.push({ who, why: 'Its copy of the project is no longer there.' }); continue; }
    parts.push({ wt, handle: who, agentId: b.agentId, sessionId: b.managedSessionId });
  }
  return { parts, outside };
}

/** Plain words for one conflict, with what to do about it. */
export function conflictWords(c: CombineResult['conflicts'][number], into: 'folder' | 'branch'): string {
  if (c.with.length) return `${c.path}: ${list([...c.with, c.who])} changed the same lines. Settle it in one agent’s copy (or ask that agent to), then press again.`;
  return into === 'folder'
    ? `${c.path}: the project folder changed the same lines since ${c.who} started (${c.detail}). Settle it in the folder or in ${c.who}’s copy, then press again.`
    : `${c.path}: the starting branch changed the same lines since ${c.who} started (${c.detail}). Settle it in ${c.who}’s copy, then press again.`;
}

function busyWords(deps: SwarmLandingDeps, parts: readonly LandingPart[]): string | undefined {
  const sessions = deps.sessions();
  const busy = parts.filter((p) => BUSY.has(sessions.find((s) => s.id === p.sessionId)?.execution ?? 'idle')).map((p) => p.handle);
  return busy.length ? `${list(busy)} ${busy.length === 1 ? 'is' : 'are'} still working. Wait for ${busy.length === 1 ? 'it' : 'them'} to finish, or stop ${busy.length === 1 ? 'it' : 'them'}, then press again.` : undefined;
}

/** The project's GitHub remote: origin if it points at GitHub, else the first remote that does. Read-only. */
async function gitHubRemote(top: string): Promise<{ name: string; url: string } | undefined> {
  const names = (await runGit(top, ['remote'], { timeoutMs: 10_000, literal: false })).out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const ordered = [...names.filter((n) => n === 'origin'), ...names.filter((n) => n !== 'origin')];
  for (const name of ordered) {
    // a name git would read as an option is never pushed to (Nebula's review, 2026-12-10)
    if (name.startsWith('-')) continue;
    // as configured, not as url.<base>.insteadOf rewrites it (get-url would print the rewritten address)
    const url = (await runGit(top, ['config', '--get', `remote.${name}.url`], { timeoutMs: 10_000, literal: false })).out.trim();
    if (/^(https?:\/\/([^@/]+@)?github\.com\/|[\w.-]+@github\.com:|ssh:\/\/[\w.-]+@github\.com\/)/i.test(url)) return { name, url };
  }
  return undefined;
}

/**
 * owner/repo from a GitHub remote's address (https, scp-like or ssh), for `gh pr create --repo`; undefined when the
 * address does not name one plainly.
 */
export function gitHubRepoSlug(url: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|[\w.-]+@github\.com:|ssh:\/\/[\w.-]+@github\.com(?::\d+)?\/)([A-Za-z0-9][\w.-]*)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (!m || m[2] === '.' || m[2] === '..') return undefined;
  return `${m[1]}/${m[2]}`;
}

/** What the Review screen shows: every new agent's changes merged together onto the project folder as it is now. */
export async function previewLanding(deps: SwarmLandingDeps, runId: string): Promise<LandingPreview> {
  const { parts, outside } = await landingParts(deps, runId);
  const baseBranch = deps.getRunMeta(runId)?.baseBranch;
  if (!parts.length) {
    const why = 'No new agent of this swarm has a copy with changes to bring in.';
    return { files: [], conflicts: [], leftOut: [], outside, ...(baseBranch ? { baseBranch } : {}), putIn: { ok: false, why }, pullRequest: { ok: false, why } };
  }
  const top = parts[0]!.wt.repoTop, branch = deps.worktrees.readHeadBranch(top);
  const combined = await deps.worktrees.combine(parts, { kind: 'folder' });
  const putIn = putInBlocker(deps, parts, combined, branch, baseBranch);
  const pullRequest = await pullRequestBlocker(deps, top, combined, branch, baseBranch);
  return {
    files: combined.files, conflicts: combined.conflicts, leftOut: combined.leftOut, outside,
    folder: { top, ...(branch ? { branch } : {}) }, ...(baseBranch ? { baseBranch } : {}), putIn, pullRequest,
  };
}

function putInBlocker(deps: SwarmLandingDeps, parts: readonly LandingPart[], combined: CombineResult, branch: string | undefined, baseBranch: string | undefined): { ok: boolean; why?: string } {
  if (!combined.files.some((f) => f.outcome !== 'unchanged') && !combined.conflicts.length) return { ok: false, why: 'Nothing left to put in: the project folder already holds every change.' };
  if (!branch) return { ok: false, why: 'The project folder is not on a branch (a detached checkout). Switch it to the branch the swarm started from, then press again.' };
  if (baseBranch && branch !== baseBranch) return { ok: false, why: `The project folder is on branch ${branch}, and this swarm started from ${baseBranch}. Switch the folder to ${baseBranch} (git switch ${baseBranch}), then press again.` };
  if (combined.conflicts.length) return { ok: false, why: `${plural(combined.conflicts.length, 'file')} can’t be combined: ${combined.conflicts.map((c) => conflictWords(c, 'folder')).join(' ')}` };
  const busy = busyWords(deps, parts);
  return busy ? { ok: false, why: busy } : { ok: true };
}

async function pullRequestBlocker(deps: SwarmLandingDeps, top: string, combined: CombineResult, branch: string | undefined, baseBranch: string | undefined): Promise<LandingPreview['pullRequest']> {
  const base = baseBranch ?? branch;
  if (!deps.gh?.()) return { ok: false, why: 'GitHub’s command-line tool (gh) is not installed on this PC. Install it from cli.github.com and sign in with “gh auth login”, then open this again.' };
  const remote = await gitHubRemote(top);
  if (!remote) return { ok: false, why: 'This project has no GitHub remote, so there is nowhere to open a pull request.' };
  if (!base) return { ok: false, why: 'The swarm has no starting branch and the project folder is not on a branch, so there is no branch to open it against.' };
  if (!combined.files.length && !combined.conflicts.length) return { ok: false, why: 'No changes to put in a pull request.', remote: remote.name, base };
  return { ok: true, remote: remote.name, base };
}

export interface PutIntoMainResult {
  readonly into: { readonly top: string; readonly branch: string };
  readonly agents: ReadonlyArray<{ readonly who: string; readonly state: SelectiveResult['state']; readonly files: number }>;
  readonly leftOut: CombineResult['leftOut'];
  readonly outside: ReadonlyArray<{ readonly who: string; readonly why: string }>;
}

/**
 * The person's press: each new agent's changes, in the order they joined, into the project folder through
 * integrateSelected (three-way, never staged or committed; each worktree's base moves on, as for a Team). Refused
 * with the reason before anything is written when the folder is on another branch, an agent is still working, or the
 * combined changes conflict. Between agents it stops at the first one integration refuses and says what went in.
 */
export async function putIntoMain(deps: SwarmLandingDeps, runId: string): Promise<PutIntoMainResult> {
  const { parts, outside } = await landingParts(deps, runId);
  if (!parts.length) throw coded('No new agent of this swarm has a copy with changes to bring in.', 'CONFLICT');
  const top = parts[0]!.wt.repoTop, branch = deps.worktrees.readHeadBranch(top), baseBranch = deps.getRunMeta(runId)?.baseBranch;
  const combined = await deps.worktrees.combine(parts, { kind: 'folder' });
  const blocked = putInBlocker(deps, parts, combined, branch, baseBranch);
  if (!blocked.ok) throw coded(blocked.why!, 'CONFLICT');
  const agents: Array<{ who: string; state: SelectiveResult['state']; files: number }> = [];
  for (const p of parts) {
    const scan = await deps.worktrees.scan(p.wt);
    const files = scan.entries.filter((e) => !e.unsafe).map((e) => ({ path: e.path, after: e.after }));
    if (!files.length) { agents.push({ who: p.handle, state: 'nothing', files: 0 }); continue; }
    const res = await deps.worktrees.integrateSelected(p.wt, p.handle, { files });
    agents.push({ who: p.handle, state: res.state, files: res.files.length });
    if (res.state === 'conflict' || res.state === 'stale') {
      const went = agents.filter((a) => a.state === 'integrated').map((a) => a.who);
      const why = res.files.filter((f) => f.outcome === 'conflict').map((f) => `${f.path}: ${f.detail ?? 'both sides changed the same lines.'}`).join(' ');
      throw coded(`${went.length ? `${list(went)}’s changes went into the project folder; ` : 'Nothing was written; '}${p.handle}’s did not: ${why || 'its copy changed while it was being put in.'} Settle it, then press again to bring in the rest.`, 'CONFLICT');
    }
  }
  return { into: { top, branch: branch! }, agents, leftOut: combined.leftOut, outside };
}

export interface PullRequestResult {
  readonly url?: string;
  readonly branch: string;
  readonly base: string;
  readonly remote: string;
  readonly commit: string;
  readonly files: number;
  readonly message: string;
}

/** A branch name for the swarm: swarm/<words of its title>-<run id's tail>. */
export function swarmBranchName(title: string, runId: string): string {
  const words = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '') || 'work';
  return `swarm/${words}-${runId.replace(/[^a-zA-Z0-9]/g, '').slice(-8).toLowerCase()}`;
}

function runGh(cmd: GhCommand, cwd: string, args: readonly string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const env = { ...withoutServiceSecrets(process.env), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: 'cat' };
    const child = spawn(cmd.exe, [...cmd.args, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    const timer = setTimeout(() => {
      // gh and what it started (git, a credential helper), by its PID, as runGit ends a stuck git (vault-git.ts)
      if (process.platform === 'win32' && child.pid) spawnSync(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      else child.kill();
      err.push(Buffer.from(`gh did not answer within ${GH_MS / 1000} seconds.`));
    }, GH_MS);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, out: '', err: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }); });
  });
}

/**
 * The person's press: the combined changes as one commit on the run's starting branch, pushed as a branch named for
 * the swarm, and a pull request opened with `gh` with the Coordinator's write-up as its body. The project folder, its
 * index, HEAD and its local branches are never touched.
 */
export async function openPullRequest(deps: SwarmLandingDeps, runId: string, input: { readonly title: string; readonly body?: string }): Promise<PullRequestResult> {
  const { parts } = await landingParts(deps, runId);
  if (!parts.length) throw coded('No new agent of this swarm has a copy with changes to bring in.', 'CONFLICT');
  const top = parts[0]!.wt.repoTop, folderBranch = deps.worktrees.readHeadBranch(top), base = deps.getRunMeta(runId)?.baseBranch ?? folderBranch;
  const gh = deps.gh?.();
  if (!gh) throw coded('GitHub’s command-line tool (gh) is not installed on this PC. Install it from cli.github.com and sign in with “gh auth login”, then press again.', 'UNSUPPORTED');
  const remote = await gitHubRemote(top);
  if (!remote) throw coded('This project has no GitHub remote, so there is nowhere to open a pull request.', 'UNSUPPORTED');
  if (!base) throw coded('The swarm has no starting branch and the project folder is not on a branch, so there is no branch to open it against.', 'CONFLICT');
  if (base.startsWith('-')) throw coded(`The starting branch "${base}" begins with a dash, which git and gh would read as an option. Rename the branch, then press again.`, 'CONFLICT');
  // the repository the branch is pushed to, named to gh so it never picks another remote's (Nebula's review, 2026-12-10)
  const repo = gitHubRepoSlug(remote.url);
  if (!repo && remote.name !== 'origin') throw coded(`Lattice Aspect could not read which GitHub repository ${remote.name} is (${remote.url}), so it can't tell gh where to open the pull request.`, 'UNSUPPORTED');
  const tip = await deps.worktrees.resolveCommit(top, `refs/heads/${base}`);
  if (!tip) throw coded(`The starting branch ${base} is not in this project’s repository.`, 'CONFLICT');
  const busy = busyWords(deps, parts);
  if (busy) throw coded(busy, 'CONFLICT');
  const combined = await deps.worktrees.combine(parts, { kind: 'ref', top, commit: tip });
  if (combined.conflicts.length) throw coded(`${plural(combined.conflicts.length, 'file')} can’t be combined on ${base}: ${combined.conflicts.map((c) => conflictWords(c, 'branch')).join(' ')}`, 'CONFLICT');
  if (!combined.contents.size) throw coded(`Every change is already on ${base}, so there is nothing to put in a pull request.`, 'CONFLICT');
  const title = input.title.trim().slice(0, 200) || 'Swarm changes';
  const branch = swarmBranchName(title, runId);
  let commit: string;
  try {
    commit = await deps.worktrees.commitCombined(top, tip, combined.contents, `${title}\n\nMade by a Lattice Aspect swarm: ${plural(combined.contents.size, 'file')} from ${list(parts.map((p) => p.handle))}.`);
  } catch (err) {
    throw coded(`The commit for the pull request could not be made: ${(err as Error).message}`, 'UNAVAILABLE');
  }
  const pushed = await runGit(top, ['push', '--no-follow-tags', '--', remote.name, `${commit}:refs/heads/${branch}`], { timeoutMs: GIT_PUSH_MS, literal: false });
  if (!pushed.ok) {
    const said = (pushed.err || pushed.out).trim().slice(0, 600);
    const rejected = /rejected|non-fast-forward|fetch first|already exists/i.test(said);
    throw coded(rejected
      ? `${remote.name} already has a branch named ${branch}, from an earlier press. Open the pull request from it on GitHub, or delete that branch there and press again.`
      : `The branch could not be pushed to ${remote.name}: ${said || 'git gave no reason.'}${/auth|credential|permission denied|403|401/i.test(said) ? ' Git needs a sign-in for this remote, which Lattice Aspect does not handle: push once from GitHub Desktop or a terminal, then press again.' : ''}`, 'UNAVAILABLE');
  }
  const footer = `\n\n---\nMade by a Lattice Aspect swarm: ${plural(combined.contents.size, 'file')} from ${list(parts.map((p) => p.handle))}.`;
  const body = `${(input.body ?? '').trim().slice(0, BODY_MAX) || 'The Coordinator did not write a summary.'}${footer}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-pr-'));
  const bodyFile = path.join(dir, `${randomUUID()}.md`);
  try {
    fs.writeFileSync(bodyFile, body, 'utf8');
    const r = await runGh(gh, top, ['pr', 'create', ...(repo ? [`--repo=${repo}`] : []), `--head=${branch}`, `--base=${base}`, `--title=${title}`, `--body-file=${bodyFile}`]);
    const url = /https?:\/\/\S+/.exec(r.out)?.[0];
    if (r.code !== 0 || !url) {
      const said = (r.err || r.out).trim().slice(0, 600);
      throw coded(`The branch ${branch} is on ${remote.name}, but gh could not open the pull request: ${said || 'it gave no reason.'}${/auth login|not logged|authentication/i.test(said) ? ' Sign in with “gh auth login”, then press again, or open it on GitHub from that branch.' : ' Open it on GitHub from that branch.'}`, 'UNAVAILABLE');
    }
    return { url, branch, base, remote: remote.name, commit, files: combined.contents.size, message: `Opened a pull request from ${branch} into ${base}.` };
  } finally {
    if (isInside(os.tmpdir(), dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** gh on this PC: AGENTIC_OS_GH_BIN when set, else gh on an absolute PATH entry, else GitHub CLI's own install folder. */
export function findGh(env: NodeJS.ProcessEnv = process.env): GhCommand | undefined {
  const named = env.AGENTIC_OS_GH_BIN?.trim();
  if (named) return path.isAbsolute(named) && fs.existsSync(named) ? { exe: named, args: [] } : undefined;
  const exe = process.platform === 'win32' ? 'gh.exe' : 'gh';
  const pathVar = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = pathVar.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter((d) => d && path.isAbsolute(d));
  const roots = process.platform === 'win32' ? [env.ProgramW6432, env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter((d): d is string => Boolean(d)).map((d) => path.join(d, 'GitHub CLI')) : [];
  for (const d of [...dirs, ...roots]) { const f = path.join(d, exe); try { if (fs.statSync(f).isFile()) return { exe: f, args: [] }; } catch { /* not here */ } }
  return undefined;
}
