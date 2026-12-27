import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { pageCookie } from '../lib/page-key.js';
import { Store } from '../store.js';

const tempDirs: string[] = [];
const activeStops: Array<() => Promise<void> | void> = [];

function makeMountedApp(extraRoots: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'la09-workspace-'));
  tempDirs.push(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = 49491;
  const origin = `http://127.0.0.1:${port}`;
  const cfg = loadConfig({ port, dataDir, roots: [root, ...extraRoots] });
  const ctx: AppContext = createContext(cfg, {
    seedReal: false,
    discoverVault: false,
    activityBackground: false,
  });
  const app = createApp(ctx);
  const headers = {
    host: `127.0.0.1:${port}`,
    origin,
    cookie: pageCookie(port, ctx.page.key).split(';')[0]!,
    'content-type': 'application/json',
    'x-agentic-os-approval': ctx.orchestration.approvalToken,
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await ctx.nativeHosts?.stop();
  };
  activeStops.push(stop);
  const requestJson = (method: string, urlPath: string, body?: unknown) =>
    app.request(`${origin}${urlPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { root, dataDir, port, origin, ctx, app, headers, requestJson, stop };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeStops.length) {
    const fn = activeStops.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LA-09: WorkspaceStore mutation atomicity and side-effect ordering', () => {
  it('control vs failed workspace.json rename: refused rename never leaks into live memory or subsequent unrelated writes', async () => {
    for (const fail of [false, true]) {
      const { dataDir, ctx, requestJson, stop } = makeMountedApp();
      try {
        const firstRes = await requestJson('POST', '/api/projects', { name: 'First' });
        const secondRes = await requestJson('POST', '/api/projects', { name: 'Second' });
        expect(firstRes.status).toBe(201);
        expect(secondRes.status).toBe(201);
        const a = (await firstRes.json()) as { id: string };
        const b = (await secondRes.json()) as { id: string };

        const workspaceFile = path.join(dataDir, 'workspace.json');
        const readDiskNames = () =>
          (JSON.parse(fs.readFileSync(workspaceFile, 'utf8')).projects as Array<{ name: string }>).map((p) => p.name).sort();
        const readApiNames = async () =>
          (((await (await requestJson('GET', '/api/workspace')).json()) as { projects: Array<{ name: string }> }).projects)
            .map((p) => p.name)
            .sort();

        expect(readDiskNames()).toEqual(['First', 'Second']);
        const stateRefBefore = ctx.store.state;
        const updatedAtBefore = ctx.store.state.updatedAt;

        let failCount = 0;
        const origRename = fs.renameSync;
        const spy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
          if (fail && String(dst) === workspaceFile) {
            failCount += 1;
            throw Object.assign(new Error('fixture refused replacement'), { code: 'EIO' });
          }
          return origRename(src, dst);
        });
        let patchRes: Response;
        try {
          patchRes = await requestJson('PATCH', `/api/projects/${a.id}`, { name: 'New first' });
        } finally {
          spy.mockRestore();
        }

        // Preserves outer store.state object reference identity.
        expect(ctx.store.state).toBe(stateRefBefore);

        if (fail) {
          expect(failCount).toBe(1);
          expect(patchRes.status).toBe(500);
          expect(ctx.store.state.updatedAt).toBe(updatedAtBefore);
          // Immediate GET and cold disk read MUST both still show 'First'!
          expect(await readApiNames()).toEqual(['First', 'Second']);
          expect(readDiskNames()).toEqual(['First', 'Second']);
        } else {
          expect(failCount).toBe(0);
          expect(patchRes.status).toBe(200);
          expect(await readApiNames()).toEqual(['New first', 'Second']);
          expect(readDiskNames()).toEqual(['New first', 'Second']);
        }

        // Subsequent unrelated rename of Second MUST NOT silently persist the refused rename of First!
        const otherRes = await requestJson('PATCH', `/api/projects/${b.id}`, { name: 'New second' });
        expect(otherRes.status).toBe(200);

        const expectedFinal = fail ? ['First', 'New second'] : ['New first', 'New second'];
        expect(await readApiNames()).toEqual(expectedFinal);
        expect(readDiskNames()).toEqual(expectedFinal);

        // Cold restart (fresh Store) agrees with disk and API.
        const restarted = new Store(dataDir);
        expect(restarted.state.projects.map((p) => p.name).sort()).toEqual(expectedFinal);

        // Event counts match committed updates deterministically.
        const updates = fs
          .readFileSync(ctx.store.eventsFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { type: string; entityId: string })
          .filter((e) => e.type === 'project.updated');
        expect(updates.filter((e) => e.entityId === a.id)).toHaveLength(fail ? 0 : 1);
        expect(updates.filter((e) => e.entityId === b.id)).toHaveLength(1);
      } finally {
        await stop();
      }
    }
  });

  it('keeps description, archive, and preferences mutations atomic on failed save and defers coolAll until durable commit', async () => {
    const { dataDir, ctx, requestJson, stop } = makeMountedApp();
    try {
      const created = (await (await requestJson('POST', '/api/projects', { name: 'Alpha', description: 'orig desc' })).json()) as { id: string };
      const workspaceFile = path.join(dataDir, 'workspace.json');

      const coolSpy = ctx.agents.managed ? vi.spyOn(ctx.agents.managed, 'coolAll').mockResolvedValue(undefined as any) : undefined;

      const origRename = fs.renameSync;
      const failRename = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        if (String(dst) === workspaceFile) {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return origRename(src, dst);
      });

      try {
        const descRes = await requestJson('PATCH', `/api/projects/${created.id}`, { description: 'dirty desc', archived: true });
        expect(descRes.status).toBe(500);

        const prefRes = await requestJson('PATCH', '/api/preferences', {
          reducedMotion: 'on',
          warmStart: false,
          selectedProjectId: created.id,
        });
        expect(prefRes.status).toBe(500);
      } finally {
        failRename.mockRestore();
      }

      // Neither project description/archive nor preferences leaked into memory or disk, and coolAll was NOT invoked.
      const ws = (await (await requestJson('GET', '/api/workspace')).json()) as {
        projects: Array<{ id: string; description: string; archived: boolean }>;
        preferences: { reducedMotion: string; warmStart?: boolean; selectedProjectId?: string };
      };
      const alpha = ws.projects.find((p) => p.id === created.id)!;
      expect(alpha.description).toBe('orig desc');
      expect(alpha.archived).toBe(false);
      expect(ws.preferences.reducedMotion).toBe('system');
      expect(ws.preferences.warmStart).toBeUndefined();
      expect(ws.preferences.selectedProjectId).toBeUndefined();
      if (coolSpy) expect(coolSpy).not.toHaveBeenCalled();

      // Now succeed cleanly and verify durable commit + coolAll post-save.
      const okDesc = await requestJson('PATCH', `/api/projects/${created.id}`, { description: 'saved desc', archived: true });
      expect(okDesc.status).toBe(200);
      const okPref = await requestJson('PATCH', '/api/preferences', { reducedMotion: 'on', warmStart: false });
      expect(okPref.status).toBe(200);
      if (coolSpy) expect(coolSpy).toHaveBeenCalledTimes(1);

      const restarted = new Store(dataDir);
      const savedAlpha = restarted.state.projects.find((p) => p.id === created.id)!;
      expect(savedAlpha.description).toBe('saved desc');
      expect(savedAlpha.archived).toBe(true);
      expect(restarted.state.preferences.reducedMotion).toBe('on');
      expect(restarted.state.preferences.warmStart).toBe(false);
    } finally {
      await stop();
    }
  });

  it('keeps config.roots untouched when PATCH /projects/:id fails to save rootPath, and appends only after durable commit', async () => {
    const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), 'la09-root-'));
    tempDirs.push(extraDir);
    const subRepo = path.join(extraDir, 'repo-child');
    fs.mkdirSync(subRepo, { recursive: true });

    const { dataDir, ctx, requestJson, stop } = makeMountedApp([extraDir]);
    try {
      const created = (await (await requestJson('POST', '/api/projects', { name: 'Rooted' })).json()) as { id: string };
      const workspaceFile = path.join(dataDir, 'workspace.json');
      const resolvedSubRepo = path.resolve(subRepo);
      expect(ctx.config.roots).not.toContain(resolvedSubRepo);

      const origRename = fs.renameSync;
      const failRename = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        if (String(dst) === workspaceFile) {
          throw Object.assign(new Error('denied'), { code: 'EIO' });
        }
        return origRename(src, dst);
      });
      try {
        const res = await requestJson('PATCH', `/api/projects/${created.id}`, { rootPath: subRepo });
        expect(res.status).toBe(500);
      } finally {
        failRename.mockRestore();
      }

      // config.roots and project.rootPath MUST remain untouched after failed save!
      expect(ctx.config.roots).not.toContain(resolvedSubRepo);
      expect(ctx.store.state.projects.find((p) => p.id === created.id)?.rootPath).toBeUndefined();

      // Succeeding PATCH updates workspace.json, live memory, AND config.roots.
      const okRes = await requestJson('PATCH', `/api/projects/${created.id}`, { rootPath: subRepo });
      expect(okRes.status).toBe(200);
      expect(ctx.config.roots).toContain(resolvedSubRepo);
      expect(ctx.store.state.projects.find((p) => p.id === created.id)?.rootPath).toBe(resolvedSubRepo);
    } finally {
      await stop();
    }
  });

  it('preserves committed disk and memory state when post-commit appendEvent fails, and handles concurrent updates and backup recovery', async () => {
    const { dataDir, ctx, requestJson, stop } = makeMountedApp();
    try {
      const p1 = (await (await requestJson('POST', '/api/projects', { name: 'One' })).json()) as { id: string };
      const p2 = (await (await requestJson('POST', '/api/projects', { name: 'Two' })).json()) as { id: string };
      const workspaceFile = path.join(dataDir, 'workspace.json');

      // 1. Post-commit appendEvent failure must NEVER revert committed disk or live memory state.
      const appendSpy = vi.spyOn(ctx.store, 'appendEvent').mockImplementation(() => {
        throw Object.assign(new Error('events.jsonl EIO'), { code: 'EIO' });
      });
      let postEventRes: Response;
      try {
        postEventRes = await requestJson('PATCH', `/api/projects/${p1.id}`, { name: 'One Committed' });
      } finally {
        appendSpy.mockRestore();
      }
      expect(postEventRes.status).toBe(200);
      expect(ctx.store.state.projects.find((p) => p.id === p1.id)?.name).toBe('One Committed');
      expect(new Store(dataDir).state.projects.find((p) => p.id === p1.id)?.name).toBe('One Committed');

      // 2. Concurrent updates where the first rename fails and the second succeeds: failed change never leaks.
      const origRename = fs.renameSync;
      let calls = 0;
      const raceSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        if (String(dst) === workspaceFile) {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error('transient EIO on first write'), { code: 'EIO' });
        }
        return origRename(src, dst);
      });
      let r1: Response;
      let r2: Response;
      try {
        [r1, r2] = await Promise.all([
          requestJson('PATCH', `/api/projects/${p1.id}`, { name: 'One Should Fail' }),
          requestJson('PATCH', `/api/projects/${p2.id}`, { name: 'Two Should Succeed' }),
        ]);
      } finally {
        raceSpy.mockRestore();
      }
      expect([r1.status, r2.status].sort()).toEqual([200, 500]);
      const diskProjects = new Store(dataDir).state.projects;
      const diskNames = diskProjects.map((p) => p.name).sort();
      const memNames = ctx.store.state.projects.map((p) => p.name).sort();
      expect(memNames).toEqual(diskNames);
      expect(diskNames).not.toContain('One Should Fail');
      expect(diskNames).toContain('Two Should Succeed');

      // 3. Recovery backup (workspace.json.bak) remains intact and restores cleanly if workspace.json is corrupted.
      const backupFile = `${workspaceFile}.bak`;
      expect(fs.existsSync(backupFile)).toBe(true);
      fs.writeFileSync(workspaceFile, '{corrupt json', 'utf8');
      const recovered = new Store(dataDir);
      expect(recovered.recovery.length).toBeGreaterThan(0);
      expect(recovered.state.projects.length).toBe(2);
    } finally {
      await stop();
    }
  });

  it('delegates mutate() persistence through store.save(candidate) so a stubbed store.save throw leaves memory and disk untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la09-save-stub-'));
    tempDirs.push(dir);
    const store = new Store(dir);
    store.mutate((s) => {
      s.projects.push({
        id: 'proj_stub',
        name: 'Original',
        kind: 'code',
        description: '',
        tags: [],
        archived: false,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
      });
    });

    const diskBefore = fs.readFileSync(store.workspaceFile, 'utf8');
    const updatedAtBefore = store.state.updatedAt;
    const origSave = store.save.bind(store);
    let stubCalls = 0;
    store.save = () => {
      stubCalls += 1;
      throw Object.assign(new Error('EACCES: stubbed save failure'), { code: 'EACCES' });
    };
    try {
      expect(() =>
        store.mutate((s) => {
          s.projects[0]!.name = 'Mutated';
          s.preferences.reducedMotion = 'on';
        }),
      ).toThrow(/stubbed save failure/);
    } finally {
      store.save = origSave;
    }

    expect(stubCalls).toBe(1);
    expect(store.state.projects[0]!.name).toBe('Original');
    expect(store.state.preferences.reducedMotion).toBe('system');
    expect(store.state.updatedAt).toBe(updatedAtBefore);
    expect(fs.readFileSync(store.workspaceFile, 'utf8')).toBe(diskBefore);
  });
});
