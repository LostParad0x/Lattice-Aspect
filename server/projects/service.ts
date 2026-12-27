import fs from 'node:fs';
import path from 'node:path';
import type { ActivityItem, AgentSummary, EventRecord, Overview, OverviewAgent, OverviewDay, Project, ProjectNoteInfo, ProjectPage, ProjectSummary, SummaryRefreshRun } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { VaultService } from '../vault.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { AgentService } from '../agents/service.js';
import type { GraphStore } from '../graph/graph-store.js';
import type { ActivityService } from '../activity/service.js';
import { refreshVaultMap } from '../seed.js';
import { discoverVaultProjects, type VaultDiscovery } from './discover.js';
import { VAULT_WHO } from '../vault/types.js';
import { recentCommits, type CommitInfo } from '../lib/git.js';
import { projectEvidence } from '../lib/evidence.js';
import { nowIso } from '../lib/ids.js';
import { runCli } from '../providers/common.js';
import { redactSecrets } from '../agents/redact.js';
import { SUMMARY_MODEL, agentWho, buildSummaryPrompt, parseCliResult, parseSummaryReply, summaryArgs } from './summary.js';
import { localSummary, summariesUse } from './summary-local.js';
import { inProject } from '../../shared/canvas.js';
import type { PauseGate } from '../../shared/pause.js';

/**
 * The project page and the all-projects overview (the owner’s redesign, 2026-10-02). Both fill themselves in from what
 * already exists: the project's vault note, the agent sessions working on it, its git history and Agentic OS's own
 * events. The only thing written is the summary, and only when asked for.
 */

const DAY = 24 * 60 * 60 * 1000;
const PAGE_DAYS = 7;
/** The Command view's timeline reaches back a week; its activity strip four weeks. */
const TIMELINE_DAYS = 7;
const STRIP_DAYS = 28;
/** New project notes in the vault are looked for at most this often. */
const DISCOVER_EVERY_MS = 60_000;
const SUMMARY_TIMEOUT_MS = 180_000;
/** Activity newer than the summary by more than this makes it out of date. */
const STALE_SLACK_MS = 2 * 60 * 1000;

/** A summary older than this reads as out of date even with nothing new (2026-11-03, agent experiment: a week). */
export const SUMMARY_MAX_AGE_DAYS = 7;

/** Why a summary is out of date (undefined when it is not): its note changed, an agent worked more than the slack after
 * it was written, or it is older than a week (2026-11-03: nine month-old summaries read as fine before this). */
export function summaryStaleReason(summary: ProjectSummary | undefined, noteHash: string | undefined, agents: Pick<AgentSummary, 'lastActivityAt'>[], nowMs = Date.now()): string | undefined {
  if (!summary) return undefined;
  if ((noteHash ?? undefined) !== (summary.basis.noteHash ?? undefined)) return 'The project note changed since this was written';
  const latest = agents.reduce((m, a) => (a.lastActivityAt && a.lastActivityAt > m ? a.lastActivityAt : m), '');
  // "New activity since this was written": from when it landed, not from its inputs, which are read before a run of a
  // minute or more, so a project with an agent working read out of date as each summary arrived (2026-11-03)
  if (latest && Date.parse(latest) - Date.parse(summary.createdAt) > STALE_SLACK_MS) return 'New activity since this was written';
  if (nowMs - Date.parse(summary.createdAt) > SUMMARY_MAX_AGE_DAYS * DAY) return 'Older than a week';
  return undefined;
}

/** A summary is out of date when summaryStaleReason gives a reason. */
export function summaryStale(summary: ProjectSummary | undefined, noteHash: string | undefined, agents: Pick<AgentSummary, 'lastActivityAt'>[], nowMs = Date.now()): boolean {
  return !!summaryStaleReason(summary, noteHash, agents, nowMs);
}

/** The app's own summary run works in a folder inside the data folder, often inside the project: it is not one of the
 * project's agents (2026-11-03). */
export function isSummaryRun(a: Pick<AgentSummary, 'cwd'>, dataDir: string): boolean {
  if (!a.cwd) return false;
  const own = path.resolve(dataDir, 'agents', 'summary').toLowerCase();
  const cwd = path.resolve(a.cwd).toLowerCase();
  return cwd === own || cwd.startsWith(own + path.sep);
}
/** How long the overview shows a repository's last answer while it has not answered again. */
const LAST_ANSWER_MS = 5 * 60 * 1000;
// How long one repository answer serves the overview before git is asked again (upgrade plan 0.3, 2026-11-10). The
// bell asks every 20 seconds and each ask cost six git processes per project; the answer is for display only.
const REPO_ANSWER_FRESH_MS = 60 * 1000;

const STATE_ORDER: Record<AgentSummary['state'], number> = { working: 0, idle: 1, active: 2, ended: 3 };

function startOfDay(t: number): Date {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Local midnight `n` calendar days before `t`, by the calendar rather than by milliseconds: across a daylight-saving
 * change a day is 23 or 25 hours, and counting 86,400,000 ms back from the 23:00 hour reached the wrong day (the
 * overview's "28 days" test failed late every night after 2026-11-01; fixed 2026-11-04). */
export function startOfDaysAgo(t: number, n: number): Date {
  const d = startOfDay(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n);
}

export function dayKey(t: number | string): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The keys of the `n` calendar days ending on the day of `t`, oldest first. */
export function dayKeys(t: number, n: number): string[] {
  return Array.from({ length: n }, (_, i) => dayKey(startOfDaysAgo(t, n - 1 - i).getTime()));
}

function err(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

export { agentWho } from './summary.js';

function short(s: string | undefined, max: number): string {
  const t = redactSecrets((s ?? '').replace(/\s+/g, ' ').trim());
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Outbox events worth a line in "What happened": delivered, replied, resolved and the problems; not every step. */
const DISPATCH_SHOWN = new Set(['dispatch.acknowledged', 'dispatch.failed', 'dispatch.delivery-unknown', 'dispatch.held', 'dispatch.cancelled', 'dispatch.work.replied', 'dispatch.work.stopped', 'dispatch.resolution.resolved', 'dispatch.resolution.blocked']);

/** Agentic OS events worth showing as activity, in plain words. Older kinds (tasks, checkpoints, packets) are skipped. */
function eventText(ev: EventRecord): string | undefined {
  if (ev.type === 'agent.turn.done' || ev.type.startsWith('task.') || ev.type.startsWith('checkpoint.') || ev.type.startsWith('handoff.') || ev.type.startsWith('context.')) return undefined;
  if (ev.entityType === 'dispatch') return DISPATCH_SHOWN.has(ev.type) ? short(ev.summary, 220) : undefined;
  if (ev.entityType !== 'project' && ev.entityType !== 'session' && ev.entityType !== 'summary' && ev.entityType !== 'memory' && ev.entityType !== 'graph' && ev.entityType !== 'relationship') return undefined;
  // summaries written before 2026-11-03 carried their price in the line ("refreshed ($0.011)"); no price is shown
  if (ev.type === 'summary.refreshed') return short(ev.summary.replace(/ \(\$\d+(?:\.\d+)?\)$/, ''), 220);
  return short(ev.summary, 220);
}

interface NoteRead {
  info: ProjectNoteInfo;
  body?: string;
  hash?: string;
}

export class ProjectService {
  private readonly inFlight = new Map<string, Promise<ProjectSummary>>();
  private overviewWork?: Promise<Overview>;
  private readonly lastAnswers = new Map<string, { root: string; at: number; since?: string; commits: CommitInfo[]; unavailable?: string }>();
  private discoveredAt = 0;
  private lastDiscovery?: VaultDiscovery;
  private refreshing?: SummaryRefreshRun;
  private refreshWork?: Promise<void>;
  /** When each summary being written began (the pause control's list). */
  private readonly summarizing = new Map<string, string>();

  constructor(
    // pause (upgrade plan 1.2): a summary is a model run of the app's own, so none starts while the pause holds
    private readonly ctx: { config: AppConfig; store: Store; vault: VaultService; providers: ProviderRegistry; agents: AgentService; graphs: GraphStore; activity?: ActivityService; pause?: PauseGate; localOff?: () => string | undefined },
    private readonly opts: { discoverVault: boolean } = { discoverVault: false },
  ) {}

  /**
   * Register project notes added to the vault since the last look (see discover.ts). Runs at start and then at most
   * once a minute, from the workspace and overview requests. New projects' folders become readable roots, and the
   * vault map is rebuilt so their notes appear in the Command view's map.
   */
  discover(force = false): Project[] {
    if (!this.opts.discoverVault) return [];
    if (!force && Date.now() - this.discoveredAt < DISCOVER_EVERY_MS) return [];
    this.discoveredAt = Date.now();
    const found = discoverVaultProjects(this.ctx.store, this.ctx.vault, VAULT_WHO.app('project-discovery'));
    // a configured projects folder the vault lacks is said (once, until it changes), never read as "no projects"
    if (found.status === 'missing' && (this.lastDiscovery?.status !== 'missing' || this.lastDiscovery.folder !== found.folder)) console.warn(`[projects] ${found.message} No projects were read from the vault.`);
    this.lastDiscovery = found;
    const added = found.added;
    for (const p of added) if (p.rootPath && !this.ctx.config.roots.includes(p.rootPath)) this.ctx.config.roots.push(p.rootPath);
    if (added.length && !force) refreshVaultMap(this.ctx.graphs, this.ctx.vault);
    return added;
  }

  /** The last look at the vault's projects folder (upgrade plan 2.1): what it found, or why it read nothing; none before the first. */
  vaultDiscovery(): (Omit<VaultDiscovery, 'added'> & { added: number }) | undefined {
    const d = this.lastDiscovery;
    return d ? { status: d.status, ...(d.folder ? { folder: d.folder } : {}), ...(d.message ? { message: d.message } : {}), at: d.at, added: d.added.length } : undefined;
  }

  private project(id: string): Project {
    const p = this.ctx.store.state.projects.find((x) => x.id === id);
    if (!p) throw err('Project not found', 'NOT_FOUND');
    return p;
  }

  private readNote(project: Project): NoteRead | undefined {
    if (!project.vaultNotePath) return undefined;
    const title = path.basename(project.vaultNotePath, '.md');
    if (!this.ctx.vault.available) return { info: { path: project.vaultNotePath, title, exists: false } };
    try {
      const n = this.ctx.vault.readNote(VAULT_WHO.app('projects'), project.vaultNotePath);
      return { info: { path: n.path, title: n.title, exists: true, updatedAt: n.mtime }, body: n.body, hash: n.sha256 };
    } catch {
      return { info: { path: project.vaultNotePath, title, exists: false } };
    }
  }

  private agentsOf(project: Project, all: AgentSummary[]): AgentSummary[] {
    return all
      .filter((a) => inProject(a, project.id) && !isSummaryRun(a, this.ctx.config.dataDir))
      .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
  }

  private staleness(summary: ProjectSummary | undefined, noteHash: string | undefined, agents: AgentSummary[]): Pick<ProjectPage, 'summaryStale' | 'summaryStaleReason'> {
    const reason = summaryStaleReason(summary, noteHash, agents);
    return { summaryStale: !!reason, ...(reason ? { summaryStaleReason: reason } : {}) };
  }

  /** What happened since `since`: agent sessions, Agentic OS events, commits and note updates, newest first. */
  private activity(project: Project, agents: AgentSummary[], since: Date, note: NoteRead | undefined, commits?: CommitInfo[]): ActivityItem[] {
    const sinceIso = since.toISOString();
    const out: ActivityItem[] = [];
    for (const a of agents) {
      if (!a.lastActivityAt || a.lastActivityAt < sinceIso) continue;
      const said = a.preview?.text ? `: ${short(a.preview.text, 160)}` : '';
      out.push({ id: `agent:${a.key}`, at: a.lastActivityAt, kind: 'agent', projectId: project.id, text: `${agentWho(a)} · ${short(a.title, 80)}${said}`, agentKey: a.key, provider: a.provider });
    }
    for (const ev of this.ctx.store.readEvents({ projectId: project.id, since: sinceIso, limit: 200 })) {
      const text = eventText(ev);
      if (text) out.push({ id: `event:${ev.id}`, at: ev.at, kind: 'event', projectId: project.id, text });
    }
    for (const c of commits ?? recentCommits(project.rootPath, sinceIso, 30)) out.push({ id: `git:${c.hash}`, at: c.at, kind: 'git', projectId: project.id, text: `Commit ${c.hash}: ${short(c.subject, 160)}` });
    if (note?.info.exists && note.info.updatedAt && note.info.updatedAt >= sinceIso) out.push({ id: `vault:${note.info.path}`, at: note.info.updatedAt, kind: 'vault', projectId: project.id, text: `Project note updated: ${note.info.title}` });
    return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40);
  }

  async page(projectId: string): Promise<ProjectPage> {
    const project = this.project(projectId);
    const list = await this.ctx.agents.list();
    const agents = this.agentsOf(project, list.agents);
    const note = this.readNote(project);
    const summary = this.ctx.store.state.summaries.find((s) => s.projectId === project.id);
    // Live Activity's view of the last day, from the same events Command draws (it reads nothing of its own here)
    const live = this.ctx.activity ? await this.ctx.activity.projectSummary(project.id).catch(() => undefined) : undefined;
    // For display only, as the overview's (observeRepo): a check that got no answer (out of time on a busy PC, queue full,
    // worker gone) says nothing about the repository. The page shows without it and says so, rather than being refused
    // whole for it (2026-11-11: it answered 503 while other test suites ran). Its commits are then none, never a Git call here.
    const since = startOfDaysAgo(Date.now(), PAGE_DAYS - 1);
    let evidence: Awaited<ReturnType<typeof projectEvidence>> = { commits: [] }, evidenceUnchecked: string | undefined;
    try { evidence = await projectEvidence(project.rootPath, since.toISOString()); }
    catch (error) { evidenceUnchecked = `Not checked this time, and tried again on the next refresh. ${(error as Error).message}`; }
    return {
      project,
      note: note?.info,
      git: evidence.git,
      ...(evidenceUnchecked ? { evidenceUnchecked } : {}),
      summary,
      ...this.staleness(summary, note?.hash, agents.filter((a) => a.projectId === project.id)),
      summarizing: this.inFlight.has(project.id),
      agents: agents.slice(0, 30),
      activity: this.activity(project, agents, since, note, evidence.commits),
      ...(live ? { live } : {}),
      checkedAt: nowIso(),
    };
  }

  overview(): Promise<Overview> {
    if (!this.overviewWork) this.overviewWork = this.readOverview().finally(() => { this.overviewWork = undefined; });
    return this.overviewWork;
  }
  /**
   * One project's repository for the overview, for display only: nothing that runs or sends reads these answers.
   * Only an answer can say a repository is unavailable. A check that got none (out of time, queue full, worker gone)
   * says nothing about the repository, so it shows the last answer for a while and after that says it was not checked.
   */
  private async observeRepo(project: Project, since: string): Promise<{ commits: CommitInfo[]; unavailable?: string; unchecked?: string }> {
    const root = project.rootPath;
    if (!root) return { commits: [] };
    const recent = this.lastAnswers.get(project.id);
    if (recent && recent.root === root && recent.since === since && Date.now() - recent.at < REPO_ANSWER_FRESH_MS) return recent;
    try {
      const evidence = await projectEvidence(root, since, { lane: 'background' }, 400);
      const answer = { root, at: Date.now(), since, commits: evidence.commits, unavailable: evidence.git ? undefined : 'Repository details aren’t available for this project folder.' };
      this.lastAnswers.set(project.id, answer);
      return answer;
    } catch (error) {
      const last = this.lastAnswers.get(project.id), known = last?.root === root ? last : undefined;
      if (known && Date.now() - known.at < LAST_ANSWER_MS) return known;
      return { commits: known?.commits ?? [], unchecked: `Not checked this time, and tried again on the next refresh. ${(error as Error).message}` };
    }
  }
  private async readOverview(): Promise<Overview> {
    this.discover();
    const list = await this.ctx.agents.list();
    const today = startOfDay(Date.now());
    const todayIso = today.toISOString();
    const now = Date.now();
    const week = startOfDaysAgo(now, TIMELINE_DAYS - 1);
    const weekIso = week.toISOString();
    const stripStart = startOfDaysAgo(now, STRIP_DAYS - 1);
    const days = new Map<string, OverviewDay>();
    for (const k of dayKeys(now, STRIP_DAYS)) days.set(k, { day: k, agents: 0, events: 0, commits: 0 });
    const count = (at: string | undefined, field: 'agents' | 'events' | 'commits') => {
      const d = at ? days.get(dayKey(at)) : undefined;
      if (d) d[field]++;
    };
    const projects = this.ctx.store.state.projects.filter((p) => !p.archived);
    // Background checks run one at a time against one deadline, so the longest unanswered goes first: a busy machine
    // reaches every project over a few polls, rather than running out of time on the same ones every poll.
    const longestUnanswered = [...projects].sort((a, b) => (this.lastAnswers.get(a.id)?.at ?? 0) - (this.lastAnswers.get(b.id)?.at ?? 0));
    const observed = new Map(await Promise.all(longestUnanswered.map(async project => [project.id, await this.observeRepo(project, stripStart.toISOString())] as const)));
    const activity: ActivityItem[] = [];
    const out: Overview['projects'] = projects.map((project) => {
      const agents = this.agentsOf(project, list.agents);
      const note = this.readNote(project);
      const summary = this.ctx.store.state.summaries.find((s) => s.projectId === project.id);
      const repo = observed.get(project.id)!, commits = repo.commits;
      for (const c of commits) count(c.at, 'commits');
      // each session once across projects: the overview's activity counts a session under its observed project only
      activity.push(...this.activity(project, agents.filter((a) => a.projectId === project.id), week, note, commits.filter((c) => c.at >= weekIso)));
      const last = [...agents.map((a) => a.lastActivityAt), note?.info.updatedAt].filter((x): x is string => !!x).sort().pop();
      const newest = commits.reduce<CommitInfo | undefined>((m, c) => (!m || c.at > m.at ? c : m), undefined);
      return {
        project,
        evidenceUnavailable: repo.unavailable,
        evidenceUnchecked: repo.unchecked,
        summary,
        ...this.staleness(summary, note?.hash, agents.filter((a) => a.projectId === project.id)),
        agents: { working: agents.filter((a) => a.state === 'working').length, idle: agents.filter((a) => a.state === 'idle').length, today: agents.filter((a) => (a.lastActivityAt ?? '') >= todayIso).length },
        lastActivityAt: last,
        // Home (2026-11-07) reads the two other touches apart, so its 30-day rule can say which one was newest
        ...(newest ? { lastCommit: { at: newest.at, subject: newest.subject } } : {}),
        ...(note?.info.updatedAt ? { lastNoteAt: note.info.updatedAt } : {}),
      };
    });
    const known = new Set(projects.map((p) => p.id));
    for (const a of list.agents) count(a.lastActivityAt, 'agents');
    for (const ev of this.ctx.store.readEvents({ since: stripStart.toISOString(), limit: 5000 })) if (eventText(ev)) count(ev.at, 'events');
    for (const a of list.agents) {
      if (a.projectId && known.has(a.projectId)) continue;
      if (!a.lastActivityAt || a.lastActivityAt < weekIso) continue;
      activity.push({ id: `agent:${a.key}`, at: a.lastActivityAt, kind: 'agent', text: `${agentWho(a)} · ${short(a.title, 80)}${a.preview?.text ? `: ${short(a.preview.text, 160)}` : ''}`, agentKey: a.key, provider: a.provider });
    }
    const agents: OverviewAgent[] = list.agents
      .filter((a) => a.state === 'working' || a.state === 'idle' || (a.lastActivityAt ?? '') >= todayIso)
      .slice(0, 80)
      .map((a) => ({
        key: a.key,
        provider: a.provider,
        projectId: a.projectId && known.has(a.projectId) ? a.projectId : undefined,
        title: short(a.title, 120),
        state: a.state,
        origin: a.origin,
        lastActivityAt: a.lastActivityAt,
        preview: a.preview?.text ? short(a.preview.text, 200) : undefined,
        ...(a.app ? { app: a.provider } : {}),
      }));
    // sessions in no project at all (not by folder, not by hand), and not the app's own summary runs
    const outside = list.agents.filter((a) => !isSummaryRun(a, this.ctx.config.dataDir) && !projects.some((p) => inProject(a, p.id)));
    const unassigned = { sessions: outside.length, working: outside.filter((a) => a.state === 'working').length };
    return { checkedAt: nowIso(), projects: out, agents, activity: activity.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 60), days: [...days.values()], unassigned };
  }

  /** The projects whose summary is out of date now, in the projects' own order. A project with no summary is not stale. */
  async staleProjects(): Promise<string[]> {
    const list = await this.ctx.agents.list();
    return this.ctx.store.state.projects
      .filter((p) => !p.archived)
      .filter((project) => {
        const summary = this.ctx.store.state.summaries.find((s) => s.projectId === project.id);
        if (!summary) return false;
        const agents = this.agentsOf(project, list.agents).filter((a) => a.projectId === project.id);
        return !!summaryStaleReason(summary, this.readNote(project)?.hash, agents);
      })
      .map((p) => p.id);
  }

  /** The last "Refresh all stale" run, while it runs and after it ends (until the next one or a restart). */
  refreshRun(): SummaryRefreshRun | undefined {
    return this.refreshing;
  }

  /**
   * "Refresh all stale" (2026-11-03): writes the summary of every stale project, one at a time so only one small model
   * run is ever going, and returns at once with the run the landing polls. A second request while one runs joins it.
   */
  async refreshStale(): Promise<SummaryRefreshRun> {
    if (this.refreshing && !this.refreshing.finishedAt) return this.refreshing;
    const run: SummaryRefreshRun = { startedAt: nowIso(), projectIds: await this.staleProjects(), done: [], failed: [] };
    if (this.refreshing && !this.refreshing.finishedAt) return this.refreshing;
    this.refreshing = run;
    this.refreshWork = (async () => {
      for (const id of run.projectIds) {
        // held by the pause: the rest of the run waits here, in order, and carries on when the pause is released
        while (this.ctx.pause?.holding() && this.ctx.pause.whenOpen) { run.current = undefined; await this.ctx.pause.whenOpen(); }
        run.current = id;
        try {
          await this.summarize(id);
          run.done.push(id);
        } catch (e) {
          run.failed.push({ projectId: id, error: (e as Error).message });
        }
      }
      run.current = undefined;
      run.finishedAt = nowIso();
    })();
    return run;
  }

  /** For tests: the running "Refresh all stale", to wait for its end. */
  refreshSettled(): Promise<void> {
    return this.refreshWork ?? Promise.resolve();
  }

  /** Write a new summary for the project. One at a time per project; a second request joins the first. */
  summarize(projectId: string): Promise<ProjectSummary> {
    const running = this.inFlight.get(projectId);
    if (running) return running;
    const p = this.writeSummary(projectId).finally(() => { this.inFlight.delete(projectId); this.summarizing.delete(projectId); });
    this.inFlight.set(projectId, p);
    this.summarizing.set(projectId, nowIso());
    return p;
  }

  /**
   * The summaries being written now and the ones a "Refresh all stale" run still has ahead of it, for the pause control's
   * one list (upgrade plan 1.2). Read-only. A summary in progress has no stop: it ends by itself within its time limit.
   */
  work(): Array<{ projectId: string; name: string; state: 'running' | 'waiting'; since: string }> {
    const name = (id: string) => this.ctx.store.state.projects.find((p) => p.id === id)?.name ?? id;
    const run = this.refreshing && !this.refreshing.finishedAt ? this.refreshing : undefined;
    const ahead = run ? run.projectIds.filter((id) => !run.done.includes(id) && !run.failed.some((f) => f.projectId === id) && !this.summarizing.has(id)) : [];
    return [...[...this.summarizing].map(([projectId, since]) => ({ projectId, name: name(projectId), state: 'running' as const, since })), ...ahead.map((projectId) => ({ projectId, name: name(projectId), state: 'waiting' as const, since: run!.startedAt }))];
  }

  private async writeSummary(projectId: string): Promise<ProjectSummary> {
    const project = this.project(projectId);
    if (!this.ctx.config.providers.allowManagedSessions) throw err('Provider calls are turned off in config (providers.allowManagedSessions).', 'UNSUPPORTED');
    const held = this.ctx.pause?.holding();
    if (held) throw err(`${held} No summary was written.`, 'PAUSED');
    // the model that writes it (WP11, 2026-11-04): Claude by default, the Local runtime when data/config.json says so
    const useLocal = summariesUse(this.ctx.config) === 'local';
    // a summary set to Local waits while the Local models module is off (upgrade plan 5.2): it is not handed to Claude instead
    const localOff = useLocal ? this.ctx.localOff?.() : undefined;
    if (localOff) throw err(`${localOff} No summary was written.`, 'MODULE_OFF');
    const bin = useLocal ? undefined : this.ctx.providers.resolve('claude');
    if (!useLocal && !bin) throw err('Claude Code isn’t installed on this PC, so no summary can be written.', 'UNAVAILABLE');
    const note = this.readNote(project);
    // only sessions observed working in this project: a hand-made association never brings another project's words into a summary
    const agents = this.agentsOf(project, (await this.ctx.agents.list()).agents).filter((a) => a.projectId === project.id);
    const commits = recentCommits(project.rootPath, new Date(Date.now() - 14 * DAY).toISOString(), 15);
    const now = nowIso();
    const { prompt, sources } = buildSummaryPrompt({ project, now, note: note?.body !== undefined ? { path: note.info.path, body: note.body } : undefined, agents, commits });
    // An empty folder of its own, so no project instructions or settings reach the model.
    const cwd = path.join(this.ctx.config.dataDir, 'agents', 'summary');
    fs.mkdirSync(cwd, { recursive: true });
    let reply: ReturnType<typeof parseSummaryReply>;
    let result: ReturnType<typeof parseCliResult>;
    let model = SUMMARY_MODEL;
    if (useLocal) {
      try {
        const r = await localSummary(this.ctx.config, prompt, SUMMARY_TIMEOUT_MS);
        result = { text: r.text, durationMs: r.durationMs }; model = `local:${r.model}`;
        reply = parseSummaryReply(result.text, sources);
      } catch (e) { throw err(`The summary could not be written: ${(e as Error).message} Nothing was saved.`, 'UNAVAILABLE'); }
    } else {
      const r = await runCli(bin!, summaryArgs(), { cwd, timeoutMs: SUMMARY_TIMEOUT_MS, input: prompt });
      if (r.timedOut) throw err('The summary took too long and was stopped. Nothing was saved.', 'UNAVAILABLE');
      try {
        result = parseCliResult(r.stdout);
        reply = parseSummaryReply(result.text, sources);
      } catch (e) {
        const detail = r.ok ? (e as Error).message : short(r.stderr || r.stdout, 300) || (e as Error).message;
        throw err(`The summary could not be written: ${detail} Nothing was saved.`, 'UNAVAILABLE');
      }
    }
    const latest = agents.reduce((m, a) => (a.lastActivityAt && a.lastActivityAt > m ? a.lastActivityAt : m), '');
    const summary: ProjectSummary = {
      projectId: project.id,
      createdAt: nowIso(),
      ...reply,
      sources,
      model,
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      basis: { ...(note?.hash ? { noteHash: note.hash } : {}), sessions: Math.min(agents.length, 8), commits: commits.length, ...(latest ? { latestActivityAt: latest } : {}) },
    };
    this.ctx.store.mutate((s) => {
      s.summaries = [...s.summaries.filter((x) => x.projectId !== project.id), summary];
    });
    this.ctx.store.appendEvent({ type: 'summary.refreshed', entityType: 'summary', entityId: project.id, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: `Summary of ${project.name} refreshed` });
    return summary;
  }
}
