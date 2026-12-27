import type { AgentTurn } from '../../shared/types.js';
import type { PauseObserved } from '../../shared/pause.js';
import { runtimeLabel } from '../../shared/identity.js';
import { EXTERNAL_AGENTS } from '../../shared/teams.js';
import type { TurnRunner } from '../agents/runner.js';
import type { AgentService } from '../agents/service.js';
import type { ManagedWork } from '../agents/managed/service.js';
import type { OrchestrationService } from '../orchestration/service.js';
import type { RoomService } from '../orchestration/rooms.js';
import type { ProjectService } from '../projects/service.js';
import type { HermesPlanner } from '../voice/hermes.js';
import type { PauseSource, SourceWork } from './control.js';

/**
 * The services' sides of the pause (upgrade plan 1.2, control.ts): what each one runs and what it keeps waiting, with
 * who started it, and its own existing way to stop one piece. One turn is listed once: a delivery or an outbox entry
 * that has become a turn is listed as that turn, by the runner or the managed service, and here only while it waits.
 *
 * What each level reaches:
 *  - cancel (cooperative): a managed turn through its runtime's own interrupt, without the forced end a Stop adds (for
 *    Grok and Hermes the cancel request alone, without the wait after which their adapters end the process); a Codex
 *    daemon turn through the daemon's interrupt; a Team Run by pausing it; a Hermes run through Hermes's stop.
 *    A one-shot CLI turn, and a managed runtime with no interrupt of its own (Nebula's agy, Cursor's CLI, whose Stop ends
 *    the process), have no cooperative stop: they are not asked and are left running, saying so.
 *  - force (the owner confirmed each by name): a managed turn's runtime as its own Windows job, only when its ownership
 *    is verified (ManagedSessions.forceEnd); a one-shot CLI turn's process by the handle the runner kept when it started
 *    it. Never a PID read from anywhere, never a name, and nothing the app only observes.
 */
export interface PauseServices {
  runner: TurnRunner;
  /** Its managed sessions are read when asked, not kept: that service is set after the agents service is made. */
  agents: AgentService;
  /** Read when asked, for the same reason. */
  rooms?: () => RoomService | undefined;
  orchestration: OrchestrationService;
  projects?: ProjectService;
  hermes?: HermesPlanner;
}

const firstLine = (text: string, max = 70) => { const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? ''; return line.length > max ? `${line.slice(0, max - 1)}…` : line; };
const iso = (ms: number) => new Date(ms).toISOString();
/** The reason a Team Run carries when the pause's cancel paused it. It begins "Paused by you": the activity and the
 * notifications read that as the owner's own pause, which is not news. */
export const RUN_PAUSED_BY_PAUSE = 'Paused by you with Pause everything (cancel). Replies in progress were asked to stop. Nothing new starts until you resume this run.';

export function pauseSources(s: PauseServices): PauseSource[] {
  const managed = () => s.agents.managed, rooms = () => s.rooms?.();
  const titleOf = (t: AgentTurn) => {
    const id = t.sessionId ?? t.targetSessionId;
    const known = id ? s.agents.knownAgents().agents.find((a) => a.provider === t.provider && a.sessionId.toLowerCase() === id.toLowerCase())?.title : undefined;
    return `${known ?? `${runtimeLabel(t.provider)} ${t.kind === 'new' ? 'new agent' : `session ${(id ?? t.id).slice(0, 8)}`}`}: ${firstLine(t.message)}`;
  };
  /** Who started a managed send, in words: the room it came through says most. */
  const startedBy = (w: ManagedWork, viaRoom: Map<string, string>) =>
    w.origin === 'aura' ? `${EXTERNAL_AGENTS.aura.name} (${EXTERNAL_AGENTS.aura.platform}), through the MCP gateway`
    : w.origin === 'agent-review' ? 'An agent you started here, through a message card you approved'
    : w.origin === 'swarm' ? 'Swarm mailbox (a wake you approved)'
    : w.origin === 'handoff' ? 'The outbox (a handoff you confirmed)'
    : w.origin === 'room' ? viaRoom.get(w.actionId) ?? 'A shared conversation'
    : w.key.startsWith('orch-msg:') ? "A team's Orchestrator (a message to an agent you attached to it)"
    : w.dispatchId ? 'The outbox (a follow-up you confirmed)' : 'You';

  const turns: PauseSource = {
    name: 'turn',
    work: () => s.runner.inFlight().map(({ turn, cooperative, stopping }): SourceWork => ({
      id: turn.id, kind: turn.kind === 'queue' ? 'delivery' : 'turn', title: titleOf(turn), since: turn.startedAt, phase: 'running', cooperative, stopping,
      startedBy: turn.dispatchId ? `The outbox (a ${turn.provenance === 'handoff' ? 'handoff' : 'follow-up'} you confirmed)` : 'You',
      ...(cooperative
        ? { force: { ok: false, why: "it runs in Codex's own daemon, which Lattice Aspect does not own" } }
        : { detail: 'It runs as a one-shot CLI process, and stopping it ends that process.', force: turn.pid ? { ok: true, ends: `its CLI process (PID ${turn.pid}), by the handle Lattice Aspect kept when it started it; what that process started is not ended` } : { ok: false, why: 'its process is not known yet' } }),
    })),
    cancel: (id) => { if (!s.runner.interrupt(id)) throw new Error('it is not running any more, or has no cooperative stop'); return 'interrupt sent through Codex'; },
    force: async (id) => (s.runner.stop(id) ? { ended: true } : { ended: false, why: 'it is not running any more' }),
    outcome: (id) => { const t = s.runner.get(id); return t && t.state !== 'running' ? ({ done: 'finished', failed: 'failed', stopped: 'was stopped' } as const)[t.state] : undefined; },
    // the slots admit again: whoever waited for one (the outbox's confirmed entries, queued managed launches) goes, in order
    resume: () => s.runner.reopen(),
  };

  const managedTurns: PauseSource = {
    name: 'managed',
    work: () => {
      const m = managed(); if (!m) return [];
      const viaRoom = new Map((rooms()?.work() ?? []).filter((d) => d.actionId).map((d) => [d.actionId!, d.startedBy]));
      return m.work().map((w): SourceWork => {
        const base = { id: w.actionId, title: w.title, startedBy: startedBy(w, viaRoom), since: w.since };
        if (w.phase === 'queued' || (w.phase === 'starting' && w.paused)) return { ...base, kind: 'queued-message', phase: 'held', ...(w.paused ? {} : { detail: "Queued for its agent's next turn." }) };
        if (w.phase === 'starting') return { ...base, kind: 'managed-turn', phase: 'running', detail: 'Its reply is starting.', force: { ok: false, why: 'its runtime has not started yet' } };
        return { ...base, kind: 'managed-turn', phase: 'running', cooperative: !w.ended && w.cooperative, stopping: w.stopRequested && !w.ended, ...(w.ended ? { ending: true, detail: 'Its turn has ended and is being closed.' } : w.cooperative ? {} : { detail: 'Its runtime cannot be interrupted mid-step: stopping it ends its process.' }), force: m.forcePlan(w.sessionId) ?? { ok: false, why: 'no runtime of this agent is attached' } };
      });
    },
    cancel: async (id, by) => {
      const m = managed(), w = m?.work().find((x) => x.actionId === id);
      if (!w || !m) throw new Error('it is not running any more');
      await m.interrupt(w.sessionId, `Pause everything (${by})`, { cooperative: true });
      return 'interrupt sent to its runtime; any message queued behind it was cancelled, with its text kept';
    },
    force: async (id, by) => {
      const m = managed(), w = m?.work().find((x) => x.actionId === id);
      return w && m ? m.forceEnd(w.sessionId, `Pause everything, force (${by})`) : { ended: false, why: 'it is not running any more' };
    },
    outcome: (id) => {
      const state = managed()?.actionOutcome(id)?.action.terminalResult?.state;
      return state ? ({ finished: 'finished', interrupted: 'was interrupted', failed: 'failed', unknown: 'ended with an unknown outcome' } as const)[state] : undefined;
    },
    resume: () => { managed()?.resumeHeld(); },
  };

  const deliveries: PauseSource = {
    name: 'delivery',
    work: () => (rooms()?.work() ?? []).filter((d) => d.state === 'queued').map((d): SourceWork => ({ id: d.id, kind: 'room-delivery', title: `${d.to} in ${d.conversation}`, startedBy: d.startedBy, since: d.since, phase: 'held', ...(d.waiting ? { detail: d.waiting } : {}) })),
    resume: () => rooms()?.resume(),
  };

  const runs: PauseSource = {
    name: 'run',
    work: () => (rooms()?.teams.runs() ?? []).map((r): SourceWork => ({ id: r.teamId, kind: 'team-run', title: `${r.mode === 'orchestrated' ? 'Orchestration' : 'Team Run'} of ${r.team}`, startedBy: r.lead ? `You (${r.lead} directs it)` : 'You', since: r.since, phase: 'running', dispatcher: true, cooperative: true })),
    cancel: (id) => { const r = rooms(); if (!r) throw new Error('team conversations are not available'); r.teams.pauseRun(id, RUN_PAUSED_BY_PAUSE); return 'its run is paused'; },
    outcome: (id) => {
      const state = rooms()?.teams.team(id).run?.state;
      return state === 'paused' ? 'was paused; resume it in its team when it should carry on' : state === 'finished' ? 'finished' : state === 'stopped' ? 'was stopped' : state === 'limit' ? 'reached a limit' : undefined;
    },
  };

  const outbox: PauseSource = {
    name: 'outbox',
    work: () => s.orchestration.work().filter((d) => d.state === 'approved').map((d): SourceWork => ({ id: d.id, kind: 'outbox', title: `${d.kind === 'handoff' ? 'Handoff' : 'Follow-up'} to ${d.title}`, startedBy: 'You (confirmed in the outbox)', since: d.since, phase: 'held', ...(d.waiting ? { detail: d.waiting } : {}) })),
  };

  const voice: PauseSource = {
    name: 'voice',
    work: () => (s.hermes?.work() ?? []).map((r): SourceWork => r.state === 'running'
      ? { id: r.id, kind: 'voice-run', title: `Hermes: ${r.what}`, startedBy: 'You (a request in a voice call)', since: iso(r.since), phase: 'running', cooperative: true, stopping: r.stopAsked, force: { ok: false, why: 'it runs in Hermes, which Lattice Aspect does not own' } }
      : { id: r.id, kind: 'voice-run', title: `Hermes: ${r.what}`, startedBy: 'You (a request in a voice call)', since: iso(r.since), phase: 'held' }),
    cancel: async (id) => { if (!(await s.hermes?.stop(id))) throw new Error('it is not running any more'); return 'stop sent to Hermes'; },
    resume: () => s.hermes?.resume(),
  };

  const summaries: PauseSource = {
    name: 'summary',
    work: () => (s.projects?.work() ?? []).map((p): SourceWork => p.state === 'running'
      ? { id: p.projectId, kind: 'summary', title: `Summary of ${p.name}`, startedBy: 'You', since: p.since, phase: 'running', detail: 'A short model run that finishes within three minutes.', force: { ok: false, why: 'Lattice Aspect can’t stop this short run. It ends when its time limit runs out' } }
      : { id: p.projectId, kind: 'summary', title: `Summary of ${p.name}`, startedBy: 'You (Refresh all stale)', since: p.since, phase: 'held' }),
  };

  return [turns, managedTurns, deliveries, runs, outbox, voice, summaries];
}

/** The sessions Agentic OS did not start, as its last list read them: shown as not ours to stop, never touched. */
export function observedSessions(agents: AgentService): { at: number; sessions: PauseObserved[] } {
  const known = agents.knownAgents(), rank = { working: 0, idle: 1, active: 2, ended: 3 } as const;
  const sessions = known.agents
    .filter((a) => !a.managedId && a.origin !== 'agentic-os' && !a.turn && a.state !== 'ended')
    .sort((x, y) => rank[x.state] - rank[y.state] || (y.lastActivityAt ?? '').localeCompare(x.lastActivityAt ?? ''))
    .map((a): PauseObserved => ({ key: a.key, title: a.title, runtime: runtimeLabel(a.provider), state: a.state === 'working' ? 'Working' : 'Idle', where: a.app || a.origin.endsWith('-desktop') ? 'its desktop app' : a.origin.endsWith('-cli') ? 'a terminal' : a.origin === 'claude-headless' || a.origin === 'claude-background' ? 'a background run' : 'another program' }));
  return { at: known.at, sessions };
}
