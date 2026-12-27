import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { effectiveAccess, effectiveNetwork } from '../../../shared/access.js';
import type { OfferView, WakeReason, WakeRule } from '../../../shared/collab/agents.js';
import type { AgentRef } from '../../../shared/collab/ids.js';
import type { CollabBody, CollabEvent, CollabOp, CollabResult } from '../../../shared/collab/ipc.js';
import type { RoomMessageView } from '../../../shared/collab/room.js';
import {
  DEFAULT_WAKE_SETTINGS, WAKE_EVENTS, WAKE_FILE_VERSION, WAKE_LIMITS, WAKE_NOT_KEPT, WAKE_NOT_SAID, WAKE_WHY, isStudioResultMessage, wakeFileSchema, wakeLine,
  type WakeAgentView, type WakeEntry, type WakeFile, type WakeOutcome, type WakeProjectSettings, type WakeView,
} from '../../../shared/collab/wake.js';
import type { Backend, ManagedConfig } from '../../../shared/unified.js';
import { writeJsonAtomic } from '../../store.js';
import { ensureMarker, readMarker } from '../store/paths.js';

/**
 * Room wake-ups, the service's half (list 2, 2026-11-23; docs/collab/WAKE.md; shared/collab/wake.ts has the owner's words).
 * On the PC where an agent lives, its owner decides what may wake it; this decides that, and asks the engine
 * (`agents.wake`, server/collab/agents/wake.ts) only when his choices allow it. Nothing here starts an agent: a wake-up is a
 * run the host accepts, claimed and run by the existing coordination adapter (agents/attach.ts) through the app's own
 * scheduler, so the pause, the runtime slots and the agent's own permissions are the existing ones.
 *
 * What it follows: `room-agent-mention` (a message this device received that names agents of this person: the room's seam)
 * and, only for a project where the owner chose agents for Creative Studio results, `room-change` for new messages (each
 * read once and woken on only when it is such a result). For each (message, agent) once:
 * 1. the agent is one of this PC's offered agents (otherwise nothing is said or kept: it lives on another device);
 * 2. the message reached this PC within an hour of being written (older is history read after a join: nothing);
 * 3. the owner's choices: nothing while wake-ups are paused; his own messages wake his agents; another member's only the
 *    agents he chose for members, and only while that agent's own permissions keep it inside the project's folder
 *    (Project Restricted, network off, no working locations, no MCP servers, no extra tool groups); a message an agent
 *    wrote wakes nobody;
 * 4. the caps: 20 wake-ups an hour per project on this PC, 6 per sender;
 * 5. the engine: the message, the terms, the author's access, one waking per agent and conversation, the bounds; then the
 *    run. The host decides the author's access again as the run's requester.
 * A refusal or a cap is said once in the room, as a reply in the message's thread, in the agent's name and the reason's
 * words only, at most once per sender, agent and reason in ten minutes and six times an hour per project; every decision is
 * kept in <data>/collab/service/wake.json (the newest 500), and the app's history has one event per wake-up started and per
 * refusal or cap said.
 */

export interface WakeEngine {
  request<O extends CollabOp>(op: O, body: CollabBody<O>): Promise<CollabResult<O>>;
  onEvent(fn: (e: CollabEvent) => void): () => void;
}
export interface WakeDeps {
  dataDir: string;
  engine: WakeEngine;
  /** One of this PC's managed agents by its id, with its runtime and permissions; null when it is gone or archived. */
  agent(localAgentId: string): { provider: Backend; config: ManagedConfig } | null;
  /** The app's history (store.appendEvent). */
  event?(e: { type: string; projectId: string; summary: string; payload: Record<string, unknown> }): void;
  /** The live message for the project (the page reads its routes again). */
  changed?(projectId: string): void;
  now?: () => number;
  log?: (line: string) => void;
  /** How long writes of the record wait to be joined (1 s). */
  flushMs?: number;
}

export const WAKE_FILE = path.join('collab', 'service', 'wake.json');

export class WakeRefusal extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 503;
  constructor(message: string, code: string, status: WakeRefusal['status']) { super(message); this.code = code; this.status = status; }
}

/** Whether an agent's own permissions keep it inside its folder, so a member's message may wake it; or why not. */
export function confinedToProject(provider: Backend, config: Partial<ManagedConfig>): { ok: true } | { ok: false; why: string } {
  if (effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }) !== 'restricted') return { ok: false, why: 'It runs in Standard Local, which reads beyond its folder.' };
  if (effectiveNetwork(config) !== 'off') return { ok: false, why: 'Its network is not off.' };
  if (config.locations?.length) return { ok: false, why: 'It has working locations beyond its folder.' };
  if (config.mcp?.length || config.mcpRead?.length) return { ok: false, why: 'It is handed MCP servers of yours.' };
  if (config.grants?.length) return { ok: false, why: 'It has extra tool groups switched on.' };
  return { ok: true };
}

const sha = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex');
const short = (id: string) => (id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);
const HOUR = 60 * 60_000;
const SEEN_KEPT = 4000;

export class RoomWake {
  private readonly d: WakeDeps;
  private readonly now: () => number;
  private file: WakeFile | null = null;
  private readOnly = false;
  private busy = false;
  private problem: string | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private off: (() => void) | null = null;
  /** (project, message, agent) and (project, message) pairs already handled: each is decided once. */
  private readonly seen = new Set<string>();
  private readonly offers = new Map<string, { at: number; list: OfferView[] }>();
  /** One decision at a time per project, so the caps count what the one before started. */
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly said = new Map<string, number>();
  private readonly saidByProject = new Map<string, number[]>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(d: WakeDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
  }

  attach(): this {
    if (this.off) return this;
    this.off = this.d.engine.onEvent((e) => {
      if (e.event === 'room-agent-mention') for (const agent of e.agents) this.track(this.handle(e.projectId, e.messageId, agent, 'mention'));
      else if (e.event === 'room-change' && e.change === 'message' && e.id) this.track(this.studio(e.projectId, e.id));
    });
    return this;
  }

  detach(): void {
    this.off?.();
    this.off = null;
    this.flush();
  }

  /** For tests: every decision begun so far has finished. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(p: Promise<unknown>): void {
    const q = p.catch((error: unknown) => this.say(`A wake-up was not decided (${(error as Error)?.name ?? 'Error'}).`)).finally(() => this.pending.delete(q));
    this.pending.add(q);
  }

  private say(line: string): void {
    try { (this.d.log ?? (() => {}))(`[collab-wake] ${line.slice(0, 300)}`); } catch { /* nowhere to say it */ }
  }

  // ---------------------------------------------------------------- the file

  private state(): WakeFile {
    if (this.file) return this.file;
    const empty: WakeFile = { version: WAKE_FILE_VERSION, projects: {}, record: [] };
    const file = path.join(this.d.dataDir, WAKE_FILE);
    let text: string | null = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // held open just now: nothing is cached or written over, nothing but the owner's own messages wakes, and it is read again next time
        this.busy = true;
        this.problem = 'The wake-up settings could not be read just now; until they are, only your own messages wake your agents.';
        return empty;
      }
    }
    this.busy = false;
    if (this.problem?.startsWith('The wake-up settings could not be read')) this.problem = null;
    if (text !== null) {
      let raw: unknown = null;
      try { raw = JSON.parse(text); } catch { raw = null; }
      const version = raw && typeof raw === 'object' ? (raw as { version?: unknown }).version : undefined;
      if (typeof version === 'number' && version > WAKE_FILE_VERSION) { this.readOnly = true; this.problem = 'The wake-up settings were written by a newer version of Lattice Aspect, so this version changes none of them. Update Lattice Aspect.'; }
      const parsed = wakeFileSchema.safeParse(raw);
      if (parsed.success) this.file = parsed.data;
      else if (!this.readOnly) {
        // a damaged file is kept beside, never deleted, and read as empty (nothing a member sends wakes anything until set again)
        try { fs.renameSync(file, `${file}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`); } catch { /* written over at the next write */ }
        this.problem = 'The wake-up settings file was damaged and set aside; they are back to their defaults.';
      }
    }
    if (readMarker(path.join(this.d.dataDir, 'collab')).state === 'newer') this.readOnly = true;
    this.file ??= empty;
    return this.file;
  }

  private write(now = false): void {
    if (this.readOnly) return;
    if (!now) {
      this.flushTimer ??= setTimeout(() => { this.flushTimer = null; this.flush(); }, this.d.flushMs ?? 1000);
      this.flushTimer.unref?.();
      return;
    }
    this.flush();
  }

  private flush(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.readOnly || !this.file) return;
    try {
      if (ensureMarker(path.join(this.d.dataDir, 'collab')).state === 'newer') { this.readOnly = true; return; }
      const v = this.file;
      v.record = v.record.slice(-WAKE_LIMITS.recordKept);
      writeJsonAtomic(path.join(this.d.dataDir, WAKE_FILE), v);
    } catch (error) { this.say(`The wake-up record could not be written (${(error as NodeJS.ErrnoException)?.code ?? 'error'}).`); }
  }

  settingsOf(projectId: string): Omit<WakeProjectSettings, 'updatedAt'> {
    const s = this.state().projects[projectId];
    return s ? { members: [...s.members], studio: [...s.studio], paused: s.paused, grants: { ...s.grants } } : { ...DEFAULT_WAKE_SETTINGS, members: [], studio: [], grants: {} };
  }

  private setSettings(projectId: string, next: Omit<WakeProjectSettings, 'updatedAt'>): void {
    const v = this.state();
    if (this.busy) throw new WakeRefusal('The wake-up settings could not be read or written just now (a file is held open). Try again in a moment.', 'BUSY', 503);
    if (this.readOnly) throw new WakeRefusal(this.problem ?? 'The wake-up settings cannot be changed by this version.', 'READ_ONLY', 403);
    v.projects[projectId] = { ...next, updatedAt: this.now() };
    this.write(true);
  }

  // ---------------------------------------------------------------- reading the engine

  /** The project's offers, read again after 3 s or when `fresh` (an agent not in what was read may have been offered since). */
  private async offersOf(projectId: string, fresh = false): Promise<OfferView[]> {
    const c = this.offers.get(projectId);
    if (c && !fresh && this.now() - c.at < 3000) return c.list;
    const r = await this.d.engine.request('agents.offers', { projectId: projectId as never });
    const list = r.ok ? r.offers : [];
    this.offers.set(projectId, { at: this.now(), list });
    return list;
  }

  private async rulesOf(projectId: string): Promise<WakeRule[]> {
    const r = await this.d.engine.request('agents.wake.rules', { projectId: projectId as never });
    if (!r.ok) throw new WakeRefusal(r.message || 'The Shared projects engine could not read the project.', r.code === 'not-open' || r.code === 'not-joined' ? 'NOT_OPEN' : 'ENGINE_FAILED', r.code === 'not-open' || r.code === 'not-joined' ? 409 : 503);
    return r.agents;
  }

  // ---------------------------------------------------------------- deciding

  private serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(projectId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(projectId, next.catch(() => undefined));
    return next;
  }

  private remember(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > SEEN_KEPT) this.seen.delete(this.seen.values().next().value!);
    return true;
  }

  /** A new message, for a project where the owner chose agents for Creative Studio results: read once, woken on if it is one. */
  private async studio(projectId: string, messageId: string): Promise<void> {
    const chosen = this.settingsOf(projectId).studio;
    if (!chosen.length || !this.remember(`${projectId}|${messageId}`)) return;
    const r = await this.d.engine.request('room.message', { projectId: projectId as never, messageId: messageId as never });
    if (!r.ok || r.message.deleted || !isStudioResultMessage(r.message.body)) return;
    const mine = (await this.offersOf(projectId, true)).filter((o) => o.mine && o.here && chosen.includes(o.ref.localAgentId));
    for (const o of mine) await this.handle(projectId, messageId, o.ref, 'studio-result');
  }

  /** One message and one agent it concerns: decided once, on the PC where the agent lives. Null when it is not a case here. */
  handle(projectId: string, messageId: string, agent: AgentRef, reason: WakeReason): Promise<WakeEntry | null> {
    if (!this.remember(`${projectId}|${messageId}|${agent.deviceId}:${agent.localAgentId}`)) return Promise.resolve(null);
    return this.serial(projectId, () => this.decide(projectId, messageId, agent, reason));
  }

  private async decide(projectId: string, messageId: string, agent: AgentRef, reason: WakeReason): Promise<WakeEntry | null> {
    // 1. one of this PC's offered agents
    const isIt = (o: OfferView) => o.mine && o.here && o.ref.deviceId === agent.deviceId && o.ref.localAgentId === agent.localAgentId && o.ref.personId === agent.personId;
    const offer = (await this.offersOf(projectId)).find(isIt) ?? (await this.offersOf(projectId, true)).find(isIt);
    if (!offer) return null;
    const read = await this.d.engine.request('room.message', { projectId: projectId as never, messageId: messageId as never });
    if (!read.ok || read.message.deleted) return null;
    const m: RoomMessageView = read.message;
    // 2. history read late wakes nobody (the author's clock, used for nothing else)
    if (this.now() - m.at > WAKE_LIMITS.staleMs) return null;
    const owner = m.author.personId === agent.personId;
    const base = { projectId, messageId, conversationId: m.conversationId, from: { personId: m.author.personId, deviceId: m.author.deviceId, owner }, agent: agent.localAgentId, agentLabel: offer.label.slice(0, 120), reason };
    const thread = m.parentId ?? m.messageId;
    // 3. the owner's choices on this PC
    const settings = this.settingsOf(projectId);
    const refuse = (why: string, words = '') => this.conclude(base, thread, 'refused', why, words, null);
    if (m.author.agent) return refuse('agent-author');
    if (this.busy && !owner) return refuse('engine', this.problem ?? '');
    if (settings.paused) return refuse('paused');
    if (reason === 'studio-result' && !settings.studio.includes(agent.localAgentId)) return refuse('studio-off');
    if (!owner && !settings.members.includes(agent.localAgentId)) return refuse('members-off');
    const local = this.d.agent(agent.localAgentId);
    if (!local) return refuse('agent-unavailable');
    if (!owner) {
      const c = confinedToProject(local.provider, local.config);
      if (!c.ok) return refuse('wider-access', c.why);
    }
    // 4. the caps, from what was started in the last hour
    const since = this.now() - HOUR, started = this.state().record.filter((e) => e.projectId === projectId && e.outcome === 'started' && e.at >= since);
    const cap = started.length >= WAKE_LIMITS.perProjectPerHour ? 'project-cap' : started.filter((e) => e.from.personId === m.author.personId).length >= WAKE_LIMITS.perSenderPerHour ? 'sender-cap' : null;
    // 5. the engine: the message, the terms, the author's access, one waking per conversation, the bounds; then the run
    let r: CollabResult<'agents.wake'>;
    try { r = await this.d.engine.request('agents.wake', { projectId: projectId as never, messageId: messageId as never, agent, reason, turns: WAKE_LIMITS.turns, start: !cap }); }
    catch { return this.conclude(base, thread, 'refused', 'engine', '', null, false); }
    if (!r.ok) return this.conclude(base, thread, 'refused', 'engine', r.message, null, false);
    if (r.outcome === 'quiet') return null;
    if (r.outcome === 'would-start') return this.conclude(base, thread, 'capped', cap ?? 'project-cap', '', null);
    if (r.outcome === 'started') return this.conclude(base, thread, 'started', null, '', r.runId);
    if (r.outcome === 'coalesced') return this.conclude(base, thread, 'coalesced', null, '', r.runId);
    return this.conclude(base, thread, 'refused', r.why ?? 'host-refused', r.words, null);
  }

  private async conclude(base: Omit<WakeEntry, 'at' | 'outcome' | 'why' | 'words' | 'runId' | 'said'>, thread: string, outcome: WakeOutcome, why: string | null, words: string, runId: string | null, mayPost = true): Promise<WakeEntry | null> {
    if (why && WAKE_NOT_KEPT.has(why)) return null;
    const now = this.now();
    const entry: WakeEntry = { ...base, at: now, outcome, why, words: (outcome === 'refused' || outcome === 'capped') && why ? wakeLine(base.agentLabel, outcome, why, words) : '', runId, said: false };
    // a refusal or a cap: one line in the room (at most once per sender, agent and reason in ten minutes, six an hour per project)
    let tell = false;
    if ((outcome === 'refused' || outcome === 'capped') && why) {
      const key = `${base.projectId}|${base.from.personId}|${base.agent}|${why}`, last = this.said.get(key);
      tell = last === undefined || now - last >= WAKE_LIMITS.noticeRepeatMs;
      if (tell) {
        this.said.set(key, now);
        if (this.said.size > SEEN_KEPT) this.said.delete(this.said.keys().next().value!);
        const recent = (this.saidByProject.get(base.projectId) ?? []).filter((t) => now - t < HOUR);
        if (mayPost && !WAKE_NOT_SAID.has(why) && recent.length < WAKE_LIMITS.noticesPerProjectPerHour) {
          try {
            const posted = await this.d.engine.request('room.post', {
              projectId: base.projectId as never, conversationId: base.conversationId as never, parentId: thread as never, body: entry.words, mentions: { people: [], agents: [] }, refs: [],
              requestKey: `wkn_${sha(base.projectId, base.messageId, base.agent, why).slice(0, 40)}`,
            });
            entry.said = posted.ok && posted.durability !== 'rejected';
          } catch { entry.said = false; }
          if (entry.said) { recent.push(now); this.saidByProject.set(base.projectId, recent); }
        }
      }
    }
    const v = this.state();
    v.record.push(entry);
    if (v.record.length > WAKE_LIMITS.recordKept + 50) v.record = v.record.slice(-WAKE_LIMITS.recordKept);
    this.write();
    if (outcome === 'started' || tell) this.history(entry);
    try { this.d.changed?.(base.projectId); } catch { /* the page reads again on its own */ }
    return entry;
  }

  /** The app's history: ids and kinds only, never the message's words. */
  private history(e: WakeEntry): void {
    if (!this.d.event || e.outcome === 'coalesced') return;
    const who = e.from.owner ? 'your own message' : `a message from member ${short(e.from.personId)} (device ${short(e.from.deviceId)})`;
    const summary = e.outcome === 'started' ? `${e.agentLabel} was woken in a shared project by ${who}.` : `${e.agentLabel} was not woken in a shared project by ${who}: ${WAKE_WHY[e.why ?? ''] ?? 'refused.'}`;
    try {
      this.d.event({
        type: e.outcome === 'started' ? WAKE_EVENTS.started : e.outcome === 'capped' ? WAKE_EVENTS.capped : WAKE_EVENTS.refused, projectId: e.projectId, summary: summary.slice(0, 400),
        payload: { sharedProjectId: e.projectId, messageId: e.messageId, conversationId: e.conversationId, agent: e.agent, from: e.from.personId, device: e.from.deviceId, owner: e.from.owner, reason: e.reason, outcome: e.outcome, why: e.why, runId: e.runId },
      });
    } catch { /* the history never undoes a decision */ }
  }

  // ---------------------------------------------------------------- the page

  async view(projectId: string): Promise<WakeView> {
    const rules = await this.rulesOf(projectId);
    const settings = this.settingsOf(projectId), since = this.now() - HOUR;
    const started = this.state().record.filter((e) => e.projectId === projectId && e.outcome === 'started' && e.at >= since);
    const senders = new Map<string, number>();
    for (const e of started) senders.set(e.from.personId, (senders.get(e.from.personId) ?? 0) + 1);
    const agents: WakeAgentView[] = rules.map((r) => {
      const local = this.d.agent(r.ref.localAgentId), c = local ? confinedToProject(local.provider, local.config) : { ok: false as const, why: 'It is not on this PC any more.' };
      const members = settings.members.includes(r.ref.localAgentId), studio = settings.studio.includes(r.ref.localAgentId);
      return {
        localAgentId: r.ref.localAgentId, label: r.label, runtime: r.runtime, termsSet: r.termsSet, paused: r.paused, discussion: r.discussion, confined: c.ok, confinedWhy: c.ok ? null : c.why,
        present: !!local, membersGrant: !!r.membersGrant, personGrants: r.personGrants, members, studio, wakers: this.wakers(settings, r, c.ok, !!local, members, studio),
      };
    });
    return {
      projectId, settings: { members: settings.members, studio: settings.studio, paused: settings.paused, grants: settings.grants },
      limits: this.limits(),
      lastHour: { started: started.length, senders: [...senders].map(([personId, n]) => ({ personId, started: n })) },
      agents,
      record: this.state().record.filter((e) => e.projectId === projectId).slice(-WAKE_LIMITS.recordShown).reverse(),
      ...(this.problem ? { problems: [this.problem] } : {}),
    };
  }

  /** Who can wake one agent now, in one sentence. */
  private wakers(s: Omit<WakeProjectSettings, 'updatedAt'>, r: WakeRule, confined: boolean, present: boolean, members: boolean, studio: boolean): string {
    if (s.paused) return 'Nobody: wake-ups are paused in this project.';
    if (!present) return 'Nobody: it is not on this PC any more.';
    if (!r.termsSet) return 'Nobody yet: say what it may do here in Agents.';
    if (r.paused) return 'Nobody: you paused it in Agents.';
    if (!r.discussion) return 'Nobody: it is not offered for discussion here, and a wake-up is a discussion.';
    const parts = ['your messages that name it'];
    if (members) parts.push(!confined ? 'no member (it reaches beyond this project\'s folder)' : r.membersGrant ? 'members\' messages that name it' : r.personGrants ? `messages from the ${r.personGrants === 1 ? 'member' : `${r.personGrants} members`} you gave a grant` : 'no member yet (none holds your grant to run it)');
    if (studio) parts.push('Creative Studio results posted here');
    return `Woken by ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}.`;
  }

  /**
   * One of this PC's offered agents: whether members' messages wake it (on gives every member this person's grant to run it
   * in the scopes it is offered for, which also lets them ask it for work in Agents within what it is offered for; off takes
   * back the grant this gave), and whether Creative Studio results posted here wake it.
   */
  async setAgent(projectId: string, localAgentId: string, change: { members?: boolean; studio?: boolean }): Promise<WakeView> {
    return this.serial(projectId, async () => {
      const rule = (await this.rulesOf(projectId)).find((r) => r.ref.localAgentId === localAgentId);
      if (!rule) throw new WakeRefusal('That is not one of your agents offered to this project on this PC.', 'NOT_FOUND', 404);
      const s = this.settingsOf(projectId);
      if (change.studio !== undefined) {
        s.studio = change.studio ? [...new Set([...s.studio, localAgentId])] : s.studio.filter((x) => x !== localAgentId);
        if (s.studio.length > WAKE_LIMITS.studioAgents) throw new WakeRefusal(`At most ${WAKE_LIMITS.studioAgents} agents are woken by Creative Studio results in a project.`, 'LIMIT', 409);
      }
      if (change.members === false) {
        s.members = s.members.filter((x) => x !== localAgentId);
        const given = s.grants[localAgentId];
        delete s.grants[localAgentId];
        this.setSettings(projectId, s);
        if (given) {
          const r = await this.d.engine.request('project.submit', { projectId: projectId as never, type: 'grant.revoke', payload: { grantId: given }, requestKey: `wkr_${sha(projectId, given).slice(0, 40)}` });
          if (!r.ok || r.durability === 'rejected') this.say('A grant given for wake-ups was not taken back; members\' messages wake nothing anyway (the switch is off).');
        }
      } else if (change.members === true && !s.members.includes(localAgentId)) {
        const local = this.d.agent(localAgentId);
        if (!local) throw new WakeRefusal('That agent is not on this PC any more.', 'NOT_FOUND', 404);
        const c = confinedToProject(local.provider, local.config);
        if (!c.ok) throw new WakeRefusal(`A member's message wakes only an agent kept inside this project's folder. ${c.why} Change its permissions first, or offer another agent for members.`, 'WIDER_ACCESS', 409);
        if (!rule.termsSet || !rule.scopes.length) throw new WakeRefusal('Say what it may do in this project first, in Agents.', 'NO_TERMS', 409);
        if (!rule.membersGrant) {
          const grantId = `grant_${sha(projectId, localAgentId, String(this.now())).slice(0, 32)}`;
          const r = await this.d.engine.request('project.submit', {
            projectId: projectId as never, type: 'grant.set', requestKey: `wkg_${sha(projectId, grantId).slice(0, 40)}`,
            payload: { grantId, grantee: { kind: 'members' }, agents: [localAgentId], actions: ['agent.run'], scopes: rule.scopes, duration: { kind: 'membership' }, expiresAt: null },
          });
          if (!r.ok) throw new WakeRefusal(r.message || 'The Shared projects engine could not give the grant.', 'ENGINE_FAILED', 503);
          if (r.durability === 'rejected') throw new WakeRefusal(`The project's host did not accept the grant (${r.code ?? 'refused'}), so members' messages still wake nothing.`, 'REJECTED', 409);
          s.grants[localAgentId] = grantId;
        }
        s.members = [...s.members, localAgentId];
      }
      this.setSettings(projectId, s);
      this.offers.delete(projectId);
      return this.view(projectId);
    });
  }

  /** One press: wake-ups in this project stop (or start again). Pausing widens nothing, so it also works through the remote door. */
  async setPaused(projectId: string, paused: boolean): Promise<WakeView> {
    return this.serial(projectId, async () => {
      const s = this.settingsOf(projectId);
      s.paused = paused;
      this.setSettings(projectId, s);
      // the pause holds whether or not the engine answers now: said, with what could not be read
      try { return await this.view(projectId); } catch (error) {
        return { projectId, settings: { members: s.members, studio: s.studio, paused: s.paused, grants: s.grants }, limits: this.limits(), lastHour: { started: 0, senders: [] }, agents: [], record: [], problems: [`${paused ? 'Wake-ups are paused' : 'Wake-ups are on again'} in this project; your agents could not be listed just now (${(error as Error).message})`] };
      }
    });
  }

  private limits(): WakeView['limits'] {
    return { perProjectPerHour: WAKE_LIMITS.perProjectPerHour, perSenderPerHour: WAKE_LIMITS.perSenderPerHour, noticesPerProjectPerHour: WAKE_LIMITS.noticesPerProjectPerHour, turns: WAKE_LIMITS.turns, staleMinutes: WAKE_LIMITS.staleMs / 60_000 };
  }
}
