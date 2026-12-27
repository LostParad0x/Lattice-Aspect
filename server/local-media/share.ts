import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { writeDurable } from '../orchestration/store.js';
import { attachWork, localRoot, WorkRouteError } from '../collab/work/routes.js';
import { BoundaryRefusal, installAt, resolveSource } from '../collab/work/install.js';
import { mediaRunOf } from '../local/agent-tools-common.js';
import { imageType, videoType } from './generate.js';
import { CollabIpcError } from '../../shared/collab/ipc.js';
import { PROJECT_SCOPE } from '../../shared/collab/ids.js';
import { MAIN_CONVERSATION } from '../../shared/collab/room.js';
import { ARTIFACT_LIMITS } from '../../shared/collab/artifacts.js';
import { ROLE_LABEL, ROLE_RANK } from '../../shared/collab/access.js';
import type { CollabProjectSummary } from '../../shared/collab/api.js';
import type { MediaRunRecord } from '../../shared/local-media-generate.js';
import { OWN_PREFIX } from '../../shared/local-media-own.js';
import type { StudioItem } from '../../shared/local-media-studio.js';
import {
  SHARE_EVENTS, SHARE_FOLDER, SHARE_NONE, SHARE_NONE_OFF, SHARE_NO_REMOVAL,
  type AutoShareView, type ShareBy, type ShareEventPayload, type ShareProjectChoice, type ShareRecordView, type StudioShareReport,
} from '../../shared/local-media-share.js';

/**
 * Sharing what you make (2026-11-23; shared/local-media-share.ts holds the owner's words, the shapes and the event names;
 * docs/LOCAL-MEDIA.md, "Sharing what you make", the whole). A Creative Studio result goes into a Shared project only by the
 * owner's act: Share to a project… (a press), the per-project choice he turned on (each result made after it, by him or an
 * agent of his working in that project), or media_share by an agent of his (agent-tools.ts). Each goes the same way:
 *
 * 1. The result's file, as the Studio's own file route finds it (studio.fileOnDisk: only a file the run named, a plain file
 *    inside its install's output folder), is put in the shared project's own folder on this PC, at `Creative Studio/<its
 *    name>`, by the Shared projects code's own boundary (work/install.ts installAt: the path checked as text and walked on
 *    disk, links refused, the free space checked, the bytes hashed while they are written; a file already there with the
 *    same bytes is used as it is, another one is never replaced: the name then takes the run's id).
 * 2. That file becomes an artifact through the Shared projects code's own path: resolveSource (the same walk again) and the
 *    engine's artifact.create, exactly as POST /api/collab/projects/:id/artifacts does, so the host's access check, the size
 *    limit, sync to every member who may see the project and the evidence rules are theirs, unchanged. Its name is its file's
 *    (the engine's default), its note says what made it (description, model, settings, who, when); no path on this PC goes in.
 * 3. One message in the project's own conversation (room.post, as the Room tab posts), saying a new picture or video is
 *    ready and naming the artifact's path (the room's references have no artifact kind yet, so it is named in words). It
 *    mentions nobody, so by the room's rules it notifies nobody and starts no agent.
 * 4. One event in the app's history (`shared.creative.added`, ids only): the seam a later watcher role reads.
 *
 * Request keys are made from the run, the file and the project, so a retry, a second press or the choice and a press at
 * once is one artifact and one message. Shares and the choice are kept in <data>/local-media/shares.json. Nothing here
 * reaches the network, a peer or the engine by any way but the two ops above; nothing is ever taken from a peer.
 */

const FILE_VERSION = 1;
const KEEP = 1000;

interface ShareRecord extends Omit<ShareRecordView, 'projectName'> { projectName: string }
interface ShareFile { version: typeof FILE_VERSION; auto: AutoShareView | null; shares: ShareRecord[] }

const KIND_WORD = { image: 'picture', video: 'video' } as const;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is taken out of a name or a message
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** A value that looks like a path on this PC (a drive, a share or a root): never put in what a project receives. */
const LOOKS_LIKE_A_PATH = /^(?:[a-z]:[\\/]|[\\/])/i;
const keyOf = (what: string, runId: string, file: number, projectId: string) => `${what}-${createHash('sha256').update(`${runId}\0${file}\0${projectId}`).digest('hex').slice(0, 40)}`;

async function hashOf(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const piece of fs.createReadStream(file)) h.update(piece as Buffer);
  return h.digest('hex');
}

/** A Shared projects refusal as this service's coded error (its sentence kept). */
function asCoded(error: unknown): Error {
  if (error instanceof WorkRouteError) return coded(error.message, error.status === 404 ? 'NOT_FOUND' : error.status === 403 ? 'FORBIDDEN' : 'CONFLICT');
  if (error instanceof BoundaryRefusal) return coded(error.message, error.code === 'not-found' ? 'NOT_FOUND' : 'CONFLICT');
  if (error instanceof CollabIpcError) return coded(error.code === 'DEADLINE' ? 'The Shared projects engine did not answer in time. Share again: it is the same artifact.' : 'The Shared projects engine is not running, so nothing was shared.', 'UNAVAILABLE');
  return error as Error;
}

const REJECTED: Record<string, string> = {
  'not-allowed': 'The project\'s host did not allow it: your role there does not add files.',
  'unknown-scope': 'The project\'s host did not allow it: you do not hold the whole project.',
  limit: 'The project holds as many artifacts as it may.',
  exists: 'That project already has an artifact at that path.',
};

export class StudioShare {
  private loaded?: ShareFile;
  private readonly inFlight = new Map<string, Promise<ShareRecordView>>();
  private problems: string[] = [];

  constructor(private readonly ctx: AppContext) {}

  private file() { return path.join(this.ctx.config.dataDir, 'local-media', 'shares.json'); }

  private state(): ShareFile {
    if (this.loaded) return this.loaded;
    let v: ShareFile = { version: FILE_VERSION, auto: null, shares: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<ShareFile>;
      if (raw?.version !== FILE_VERSION || !Array.isArray(raw.shares)) throw new Error('not a file this build writes');
      v = { version: FILE_VERSION, auto: raw.auto && typeof raw.auto.projectId === 'string' && typeof raw.auto.since === 'string' ? raw.auto : null, shares: raw.shares.filter((s) => s && typeof s.runId === 'string' && typeof s.projectId === 'string' && typeof s.artifactId === 'string').slice(-KEEP) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.problems.push(`data/local-media/shares.json could not be read (${(error as Error).message}); nothing is shared by the choice until it is set again.`);
    }
    this.loaded = v;
    return v;
  }

  private save(): void {
    const v = this.state();
    v.shares = v.shares.slice(-KEEP);
    writeDurable(this.file(), JSON.stringify(v, null, 2));
  }

  /** The shared projects this PC belongs to (joined, not ended), each with whether a share can be tried from here. */
  private choices(): { on: boolean; list: Array<CollabProjectSummary & { choice: ShareProjectChoice }> } {
    const s = this.ctx.collab;
    if (!s) return { on: false, list: [] };
    let projects: CollabProjectSummary[] = [];
    try { projects = s.projects().projects; } catch { projects = []; }
    const list = projects.filter((p) => p.joined && !p.ended).map((p) => {
      const name = p.name ?? p.localName ?? 'A shared project';
      const why = !p.localProjectId ? 'It is not attached to a folder on this PC, so there is nowhere to put the file.'
        : p.memberRole && ROLE_RANK[p.memberRole] < ROLE_RANK.contributor ? `Your role there (${ROLE_LABEL[p.memberRole]}) does not add files.` : undefined;
      return { ...p, choice: { projectId: p.projectId, name, canShare: !why, ...(why ? { why } : {}) } };
    });
    return { on: true, list };
  }

  report(): StudioShareReport {
    const { on, list } = this.choices();
    const v = this.state();
    const names = new Map(list.map((p) => [p.projectId, p.choice.name]));
    return {
      collab: on,
      projects: list.map((p) => p.choice),
      ...(!on ? { none: SHARE_NONE_OFF } : !list.length ? { none: SHARE_NONE } : {}),
      auto: v.auto ? { ...v.auto, name: names.get(v.auto.projectId) ?? v.auto.name } : null,
      shares: v.shares.map((r) => ({ ...r, projectName: names.get(r.projectId) ?? r.projectName })).reverse(),
      removal: SHARE_NO_REMOVAL,
      ...(this.problems.length ? { problems: [...this.problems] } : {}),
    };
  }

  /** Where a result stands: the projects it was shared to. */
  sharedTo(runId: string): ShareRecordView[] { return this.report().shares.filter((r) => r.runId === runId); }

  /** "While I work in <project>, share what I create to it": on for one project at a time, or off (null). Off stops it at once. */
  setAuto(projectId: string | null): StudioShareReport {
    const v = this.state();
    if (projectId === null) { v.auto = null; this.save(); return this.report(); }
    if (!this.ctx.collab) throw this.ctx.modules.offError('collaboration');
    const p = this.choices().list.find((x) => x.projectId === projectId);
    if (!p) throw coded('There is no such shared project on this PC.', 'NOT_FOUND');
    if (!p.choice.canShare) throw coded(p.choice.why!, 'CONFLICT');
    v.auto = { projectId, name: p.choice.name, since: new Date().toISOString() };
    this.save();
    return this.report();
  }

  /**
   * Share one result's picture or video to one project: the artifact and its one room message. Shared already: the record
   * as it is (nothing is sent again).
   */
  share(runId: string, o: { projectId: string; file?: number; by: ShareBy; auto?: boolean }): Promise<ShareRecordView> {
    const media = this.ctx.localMedia;
    if (!media) return Promise.reject(this.ctx.modules.offError('local-media'));
    if (!this.ctx.collab) return Promise.reject(this.ctx.modules.offError('collaboration'));
    let file: ReturnType<typeof media.studio.fileOnDisk>;
    try { file = media.studio.fileOnDisk(runId, o.file); } catch (error) { return Promise.reject(error); }
    const already = this.state().shares.find((r) => r.runId === runId && r.file === file.index && r.projectId === o.projectId);
    if (already) return Promise.resolve({ ...already });
    const key = `${runId}:${file.index}:${o.projectId}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = this.run(runId, file, o).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private async run(runId: string, file: { index: number; path: string; size: number; filename: string; kind: 'image' | 'video' }, o: { projectId: string; by: ShareBy; auto?: boolean }): Promise<ShareRecordView> {
    const s = this.ctx.collab!;
    const item = this.ctx.localMedia!.studio.item(runId)!;
    const project = this.choices().list.find((x) => x.projectId === o.projectId);
    if (!project) throw coded('There is no such shared project on this PC.', 'NOT_FOUND');
    if (!project.choice.canShare) throw coded(project.choice.why!, 'CONFLICT');
    if (file.size > ARTIFACT_LIMITS.maxBytes) throw coded('That file is larger than a shared project takes (4 GiB).', 'TOO_LARGE');
    attachWork(this.ctx);
    try {
      // 1. into the project's own folder on this PC, through the artifacts' own boundary
      const root = localRoot(this.ctx, s, o.projectId);
      const hash = await hashOf(file.path);
      const ext = path.extname(file.filename), stem = file.filename.slice(0, file.filename.length - ext.length);
      let rel = `${SHARE_FOLDER}/${file.filename}`;
      try { await installAt({ root, rel, source: file.path, hash, length: file.size, known: new Set(), replace: false }); }
      catch (error) {
        if (!(error instanceof BoundaryRefusal && error.code === 'local-changes')) throw error;
        // another file under that name is someone's own: never replaced, the name takes the run's id
        rel = `${SHARE_FOLDER}/${stem}-${runId}${ext}`;
        await installAt({ root, rel, source: file.path, hash, length: file.size, known: new Set(), replace: false });
      }
      // 2. the artifact, exactly as the Artifacts tab's create does with no name typed: the engine names it by its file, which
      // Shared projects' preview reads its kind of file from (work/routes.ts), so the description goes in the note
      const src = await resolveSource(root, rel);
      const created = await s.supervisor.request('artifact.create', {
        projectId: o.projectId as never, file: src.abs, scopeId: PROJECT_SCOPE, path: rel, kind: 'file',
        mediaType: file.kind === 'image' ? imageType(file.filename) : videoType(file.filename), note: this.note(item, file.kind, o.by), requestKey: keyOf('lsa', runId, file.index, o.projectId),
      });
      if (!created.ok) throw coded(created.message || 'The Shared projects engine could not add it.', created.code === 'not-found' ? 'NOT_FOUND' : created.code === 'not-allowed' ? 'FORBIDDEN' : 'CONFLICT');
      if (created.durability === 'rejected') throw coded(REJECTED[created.code ?? ''] ?? 'The project\'s host did not accept it.', created.code === 'not-allowed' ? 'FORBIDDEN' : 'CONFLICT');
      // 3. one message in the project's conversation
      let messageId: string | null = null, messageProblem: string | undefined;
      try {
        const posted = await s.supervisor.request('room.post', {
          projectId: o.projectId as never, conversationId: MAIN_CONVERSATION, parentId: null, body: this.message(item, file.kind, rel, o.by),
          mentions: { people: [], agents: [] }, refs: [], requestKey: keyOf('lsm', runId, file.index, o.projectId),
        });
        if (!posted.ok) messageProblem = posted.message || 'The message was not posted.';
        else if (posted.durability === 'rejected') messageProblem = `The project's host did not accept the message (${posted.code ?? 'refused'}).`;
        else messageId = posted.messageId;
      } catch (error) { messageProblem = asCoded(error).message; }
      const record: ShareRecord = {
        runId, file: file.index, projectId: o.projectId, projectName: project.choice.name, artifactId: created.artifactId, versionId: created.versionId, path: rel,
        messageId, ...(messageProblem ? { messageProblem } : {}), by: o.by, auto: !!o.auto, at: new Date().toISOString(), durability: created.durability,
      };
      const v = this.state();
      v.shares.push(record);
      try { this.save(); } catch (error) { this.problems.push(`data/local-media/shares.json could not be written (${(error as Error).message}).`); }
      // 4. the event: ids and kinds only
      this.event(record, file.kind, project.localProjectId);
      return { ...record };
    } catch (error) { throw asCoded(error); }
  }

  /**
   * The artifact's note: what made it, in words a member reads. No path on this PC: an own workflow's text setting that
   * looks like one (a drive, a share or a root) is left out. A result with no description (an own workflow that takes
   * none) has no Description line.
   */
  private note(item: StudioItem, kind: 'image' | 'video', by: ShareBy): string {
    const settings = item.shown.filter((x) => !LOOKS_LIKE_A_PATH.test(x.value.trim())).map((x) => `${x.label} · ${x.value}`).join('; ');
    const who = by.kind === 'owner' ? 'the person who shared it, in Creative Studio' : `their agent “${cut(oneLine(by.name), 80) || 'an agent'}”, with its media_create tool`;
    const lines = [
      `A ${KIND_WORD[kind]} made with Creative Studio in Lattice Aspect.`,
      `Model: ${item.recipeName}${item.recipe.startsWith(OWN_PREFIX) ? ' (their own ComfyUI workflow)' : ''}`,
      ...(settings ? [`Settings: ${settings}`] : []),
      `Made by: ${who}`,
      `Made: ${item.endedAt ?? item.requestedAt}${item.seconds !== undefined ? ` (took ${item.seconds} s)` : ''}`,
    ];
    const fixed = lines.join('\n').length + 15, described = oneLine(item.prompt);
    return [...(described ? [`Description: ${cut(described, Math.max(40, ARTIFACT_LIMITS.noteChars - fixed))}`] : []), ...lines].join('\n').slice(0, ARTIFACT_LIMITS.noteChars);
  }

  /** The one room message (with no description, the model's name alone says what it is). */
  private message(item: StudioItem, kind: 'image' | 'video', rel: string, by: ShareBy): string {
    const who = by.kind === 'owner' ? '' : `, made by their agent “${cut(oneLine(by.name), 80) || 'an agent'}”`, described = oneLine(item.prompt);
    return `New ${KIND_WORD[kind]} ready${described ? `: “${cut(described, 160)}”` : ''} (${item.recipeName}${who}). It is in this project's artifacts as ${rel}.`;
  }

  private event(r: ShareRecord, kind: 'image' | 'video', localProjectId: string | null): void {
    try {
      const payload: ShareEventPayload = { sharedProjectId: r.projectId, artifactId: r.artifactId, versionId: r.versionId, messageId: r.messageId, kind, runId: r.runId, by: r.by.kind, auto: r.auto };
      this.ctx.store.appendEvent({
        type: SHARE_EVENTS.creativeShared, entityType: 'project', entityId: localProjectId ?? r.projectId, ...(localProjectId ? { projectId: localProjectId } : {}),
        actor: r.by.kind === 'agent' ? { kind: 'agent', name: cut(oneLine(r.by.name), 120) || 'An agent' } : { kind: 'user', name: 'You' },
        summary: `A ${KIND_WORD[kind]} from Creative Studio was shared to ${r.projectName}${r.auto ? ' (shared by your choice for that project)' : ''}.`,
        payload: payload as unknown as Record<string, unknown>,
      });
    } catch { /* the history never undoes a share */ }
  }

  // ------------------------------------------------------------------------------------------------ the per-project choice

  /** A Studio run ended: with the choice on and the run asked for after it was turned on, share it (once). */
  finished(r: MediaRunRecord): void {
    const auto = this.state().auto;
    // made here for someone a computer is shared with (2026-12-22): theirs, so never shared from here
    if (!auto || r.guest || !r.studio || r.state !== 'done' || !r.files.some((f) => f.kind !== 'other')) return;
    if (Date.parse(r.studio.requestedAt) < Date.parse(auto.since)) return;
    let by: ShareBy = { kind: 'owner' };
    const sessionId = mediaRunOf(this.ctx.config.dataDir, r.id);
    if (sessionId) {
      // an agent's run is shared only when that agent works in the project's own local project
      let s: { projectId?: string; title?: string } | undefined;
      try { s = this.ctx.agents.managed?.get(sessionId); } catch { s = undefined; }
      const local = this.ctx.collab?.table.get(auto.projectId)?.localProjectId;
      if (!s || !local || s.projectId !== local) return;
      by = { kind: 'agent', sessionId, name: s.title ?? 'An agent' };
    }
    void this.share(r.id, { projectId: auto.projectId, by, auto: true }).then(() => {
      const v = this.state();
      if (v.auto?.projectId === auto.projectId && v.auto.problem) { delete v.auto.problem; try { this.save(); } catch { /* kept in memory */ } }
    }, (error: Error) => {
      const v = this.state();
      if (v.auto?.projectId === auto.projectId) { v.auto.problem = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC: ${cut(error.message, 300)}`; try { this.save(); } catch { /* kept in memory */ } }
    });
  }
}

const services = new WeakMap<AppContext, StudioShare>();
/** The context's one StudioShare. */
export function studioShare(ctx: AppContext): StudioShare {
  let s = services.get(ctx);
  if (!s) { s = new StudioShare(ctx); services.set(ctx, s); }
  return s;
}

const following = new WeakSet<object>();
/** Follows the Studio's run ends for the per-project choice (the module's start; tests call it for a replaced service). */
export function attachStudioShare(ctx: AppContext): void {
  const gen = ctx.localMedia?.generate;
  if (!gen || following.has(gen)) return;
  following.add(gen);
  gen.onFinished((r) => { if (r.studio) studioShare(ctx).finished(r); });
}
