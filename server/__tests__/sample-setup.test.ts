import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import { seedSample, type SampleManifest } from '../sample/seed.js';

/**
 * The seeded sample setup (upgrade plan 5.3, 2026-11-10; docs/SAMPLE-SETUP.md): the seed runs into a temporary folder
 * and the app's own test harness starts on what it wrote, to prove the agents list, Home's projects and the team read
 * what was seeded. It also refuses a folder that is not empty and writes nothing beside its own.
 */

let parent: string, sample: SampleManifest, h: ReturnType<typeof testApp>;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  parent = tmpDir('aos-sample-');
  sample = await seedSample(path.join(parent, 'sample'));
  // the harness reads the sample's session stores, as a stand-in server would (server/sample/cli.ts)
  for (const [k, v] of Object.entries(sample.env)) { saved[k] = process.env[k]; process.env[k] = v; }
  h = testApp({ dataDir: sample.data, vaultPath: sample.vault });
  h.config.roots.push(sample.root);
}, 120_000);
afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe('the sample setup', () => {
  it('writes the whole sample inside its folder and nothing beside it', () => {
    expect(fs.readdirSync(parent)).toEqual(['sample']);
    expect(fs.readdirSync(sample.root).sort()).toEqual(expect.arrayContaining(['attachments', 'data', 'home', 'indexes', 'projects', 'sample.json', 'vault', 'worktrees']));
    for (const p of sample.projects) {
      expect(p.path.startsWith(sample.root)).toBe(true);
      expect(fs.existsSync(path.join(p.path, '.git'))).toBe(true);
    }
    expect(JSON.parse(fs.readFileSync(path.join(sample.data, 'config.json'), 'utf8'))).toMatchObject({ vaultPath: sample.vault, vault: { layout: { projects: 'Projects' } } });
    expect(fs.existsSync(path.join(sample.vault, 'Start Here.md'))).toBe(true);
    expect(fs.existsSync(path.join(sample.vault, 'Projects', 'Lantern.md'))).toBe(true);
    expect(sample.sessions.map((s) => s.state).sort()).toEqual(['failed', 'finished', 'finished', 'waiting', 'waiting', 'working']);
  });

  it('refuses a folder that is not empty and writes nothing there', async () => {
    const full = tmpDir('aos-sample-full-');
    fs.writeFileSync(path.join(full, 'mine.txt'), 'keep');
    await expect(seedSample(full)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/isn’t empty.*Nothing was written/) });
    expect(fs.readdirSync(full)).toEqual(['mine.txt']);
  });

  it('Home’s projects read the three seeded projects', async () => {
    const r = await call(h.app, 'GET', '/api/home/projects');
    expect(r.status).toBe(200);
    const names = JSON.stringify(r.json);
    for (const p of sample.projects) expect(names).toContain(p.name);
    const ws = await call(h.app, 'GET', '/api/workspace');
    expect(ws.json.projects.map((p: { name: string }) => p.name).sort()).toEqual(['Field Notes', 'Lantern', 'Tidepool']);
    // a set-up install: the first-run setup is not due on it
    expect((await call(h.app, 'GET', '/api/setup')).json.due).toBe(false);
  });

  it('the agents list reads every seeded session with its project, the working one as working', async () => {
    const r = await call(h.app, 'GET', '/api/agents');
    expect(r.status).toBe(200);
    const agents = r.json.agents as Array<{ provider: string; sessionId: string; projectId?: string; state: string; title: string }>;
    for (const s of sample.sessions) {
      const a = agents.find((x) => x.provider === s.provider && x.sessionId === s.id);
      expect(a, `${s.provider} ${s.title}`).toBeDefined();
      expect(a!.projectId).toBe(s.project);
    }
    const working = sample.sessions.find((s) => s.state === 'working')!;
    expect(agents.find((a) => a.sessionId === working.id)!.state).toBe('working');
    const failed = sample.sessions.find((s) => s.state === 'failed')!;
    expect(agents.find((a) => a.sessionId === failed.id)!.state).toBe('ended');
  });

  it('the team reads its three members, and the to-dos, notes and usage are there', async () => {
    const teams = await call(h.app, 'GET', '/api/teams');
    expect(teams.status).toBe(200);
    const team = teams.json.teams.find((t: { id: string }) => t.id === sample.team.id);
    expect(team).toMatchObject({ name: 'Lantern crew', participants: 3 });
    const snap = await call(h.app, 'GET', `/api/teams/${sample.team.id}`);
    expect(snap.json.team.participants.map((p: { handle: string }) => p.handle).sort()).toEqual(['atlas', 'ember', 'quill']);
    const notes = await call(h.app, 'GET', '/api/notes');
    expect(JSON.stringify(notes.json)).toContain('Ideas for Tidepool');
    expect(h.ctx.notes.listLists().map((l) => l.title).sort()).toEqual(['Lantern launch', 'This week']);
    expect(h.ctx.usageHistory?.readings('claude', 'Five-hour').length).toBeGreaterThan(5);
  });
});
