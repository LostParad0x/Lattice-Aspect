import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { call, testApp } from './helpers.js';
import { IssueService, type IssueServiceDeps } from '../issues/service.js';
import { teamsPort } from '../issues/teams-port.js';
import type { IssueActor } from '../../shared/issues.js';
import type { ModuleId } from '../../shared/modules.js';

/**
 * Issues and Releases test fixtures (2026-11-19; docs/issues/notes/A1.md "Tests"): a test app with two registered projects
 * (Agentic OS, Lodestone), requests that hold the page key and this start's approval token from the app's own origin, the
 * actors the later surfaces build, and a team with one managed teammate. Every app is in its own temp folder.
 */
export const ORIGIN = 'http://127.0.0.1:4871';
export const owner: IssueActor = { kind: 'owner', id: 'owner', label: 'The owner', via: 'page' };
export const agent = (id = 'builder'): IssueActor => ({ kind: 'agent', id: `agent:${id}`, label: `@${id}`, via: 'managed-tool' });
export const importer: IssueActor = { kind: 'import', id: 'import:bundle-1', label: 'An imported result bundle', via: 'import', claimedAuthor: { label: 'Codex on another PC' } };
export const key = (tag = 'k') => `test:${tag}:${randomUUID()}`;

export function issuesApp(opts: { modulesOff?: ModuleId[]; dataDir?: string } = {}) {
  const h = testApp({ ...(opts.modulesOff ? { modulesOff: opts.modulesOff } : {}), ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) });
  const cwd = path.join(h.root, 'work'), lod = path.join(h.root, 'lodestone');
  fs.mkdirSync(cwd, { recursive: true }); fs.mkdirSync(lod, { recursive: true });
  const at = new Date().toISOString();
  h.ctx.store.state.projects.push({ id: 'aos', name: 'Agentic OS', kind: 'software', description: '', rootPath: cwd, tags: [], archived: false, createdAt: at, updatedAt: at } as never);
  h.ctx.store.state.projects.push({ id: 'lod', name: 'Lodestone', kind: 'software', description: '', rootPath: lod, tags: [], archived: false, createdAt: at, updatedAt: at } as never);
  const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const req = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => call(h.app, method, url, body, { ...page, ...headers });
  return { h, req, page, cwd };
}

/** A second service on the same data folder: what a restart reads (the first one's memory is gone). */
export function restartService(h: ReturnType<typeof testApp>, extra: Partial<IssueServiceDeps> = {}): IssueService {
  return new IssueService({ dataDir: h.config.dataDir, attachmentsRoot: h.ctx.attachments.root, projects: () => h.ctx.store.state.projects, teams: teamsPort(() => h.ctx.rooms.teams), attachments: h.ctx.attachments, ...extra });
}

/** A team with one managed teammate (a stand-in runtime that is never started here), in the project's folder. */
export function makeTeam(h: ReturnType<typeof testApp>, projectId: string, name: string, handle = 'builder'): string {
  const s = h.ctx.agents.managed!.create({ provider: 'claude', projectId, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  return h.ctx.rooms.teams.create({ idempotencyKey: randomUUID(), name, objective: 'Fix what the issues describe.', participants: [{ sessionId: s.id, handle }], projectId }).team.id;
}

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
