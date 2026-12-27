import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, pageCookieOf, testApp, tmpDir, waitFor } from './helpers.js';
import { registerThemeRoutes } from '../themes/routes.js';
import { desktopCookieName } from '../../shared/windows.js';
import { THEMES_STORE_VERSION, THEME_FILE_MAX_BYTES, builtinRevision, builtinTheme, exportThemeFile, type ThemeAppearance } from '../../shared/themes.js';
import type { LiveMessage } from '../../shared/live.js';

// Theme Studio's routes (2026-11-20; server/themes/routes.ts): what reaches the store, as whom, and what a refusal leaves.

const look = (accent = '#3366ff'): ThemeAppearance => ({ schema: 1, kind: 'dark', motif: 'none', values: { 'accent.base': accent } });
const signal = () => ({ themeId: 'signal', revision: builtinRevision(builtinTheme('signal')!) });
const DEVICE = 'rd0123456789abcdef';

function setup(opts: { file?: string } = {}) {
  let dataDir: string | undefined;
  if (opts.file !== undefined) {
    dataDir = path.join(tmpDir('aos-themes-data-'), 'data');
    fs.mkdirSync(path.join(dataDir, 'themes'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'themes', 'state.json'), opts.file);
  }
  const t = testApp(dataDir ? { dataDir } : {});
  const file = path.join(t.config.dataDir, 'themes', 'state.json');
  const shell = { cookie: `${pageCookieOf(t.ctx)}; ${desktopCookieName(t.ctx.config.port)}=${t.ctx.page.key}` };
  // a paired device through the remote door, as the door sets it before any route (workspace-profiles.test.ts)
  const door = new Hono();
  door.use('*', async (c, next) => { c.set('listener', { door: true, origins: ['https://pc.example.ts.net'], device: { id: DEVICE, name: 'iPad' } }); await next(); });
  registerThemeRoutes(door, t.ctx);
  const viaDoor = (method: string, url: string, data?: unknown) => Promise.resolve(door.request(`https://pc.example.ts.net${url}`, { method, headers: { 'content-type': 'application/json' }, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) })).then(async (r) => ({ status: r.status, json: await r.json() }));
  const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  return { ...t, file, shell, viaDoor, read };
}

describe('themes over HTTP', () => {
  it('creates, saves and refuses a stale save with the current record, answering with the fresh library', async () => {
    const h = setup();
    const created = await call(h.app, 'POST', '/api/themes', { name: 'Mine', appearance: look() });
    expect(created.status).toBe(200);
    const t = created.json.theme;
    expect(created.json.state.themes.some((x: { id: string }) => x.id === t.id)).toBe(true);
    const saved = await call(h.app, 'PUT', `/api/themes/${t.id}`, { baseRev: t.rev, appearance: look('#ff0000') });
    expect(saved.status).toBe(200);
    const before = h.read();
    const stale = await call(h.app, 'PUT', `/api/themes/${t.id}`, { baseRev: t.rev, appearance: look('#00ff00') });
    expect(stale.status).toBe(409);
    expect(stale.json.current).toMatchObject({ id: t.id, rev: saved.json.theme.rev });
    expect(h.read()).toBe(before);
  });

  it('save and apply to a workspace that does not exist is a 404 and changes nothing', async () => {
    const h = setup();
    const t = (await call(h.app, 'POST', '/api/themes', { name: 'Base', appearance: look() })).json.theme;
    const before = h.read();
    const r = await call(h.app, 'POST', '/api/themes/save-and-apply', { themeId: t.id, baseRev: t.rev, appearance: look('#222222'), scope: 'workspace', workspaceId: 'ws_missing', assignmentsRev: 0 });
    expect(r.status).toBe(404);
    expect(h.read()).toBe(before);
    // with a workspace that exists it goes through, and the assignment names a kept revision
    h.ctx.workspaces.create({ id: 'ws_real', name: 'Real', projectId: null, layout: null, panels: {}, createdAt: new Date().toISOString() } as never);
    const ok = await call(h.app, 'POST', '/api/themes/save-and-apply', { themeId: t.id, baseRev: t.rev, appearance: look('#222222'), scope: 'workspace', workspaceId: 'ws_real', assignmentsRev: 0 });
    expect(ok.status).toBe(200);
    const ref = ok.json.state.assignments.workspaces.ws_real.ref;
    expect(ok.json.state.themes.find((x: { id: string }) => x.id === t.id).revisions[ref.revision]).toBeTruthy();
  });

  it('refuses a theme still in use with where, and repairs with inherit in the same request', async () => {
    const h = setup();
    const t = (await call(h.app, 'POST', '/api/themes', { name: 'Used', appearance: look() })).json.theme;
    await call(h.app, 'PUT', '/api/themes/assignments', { scope: 'app', binding: { mode: 'fixed', ref: { themeId: t.id, revision: t.current } }, baseRev: 0 });
    const refused = await call(h.app, 'DELETE', `/api/themes/${t.id}`, {});
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: 'IN_USE', uses: [{ scope: 'app' }] });
    const done = await call(h.app, 'DELETE', `/api/themes/${t.id}`, { replacement: 'inherit' });
    expect(done.status).toBe(200);
    expect(done.json.state.assignments.app).toBeUndefined();
  });
});

describe('scope: the profile is the service’s, never the request’s', () => {
  it('a door device’s client choice lands on door:<id> only; a body naming a profile is refused', async () => {
    const h = setup();
    const desk = await call(h.app, 'PUT', '/api/themes/assignments', { scope: 'client', binding: { mode: 'fixed', ref: signal() }, baseRev: 0 }, h.shell);
    expect(desk.status).toBe(200);
    expect(desk.json.state.profile).toBe('desktop');
    const paper = { themeId: 'paper', revision: builtinRevision(builtinTheme('paper')!) };
    const fromDoor = await h.viaDoor('PUT', '/themes/assignments', { scope: 'client', binding: { mode: 'fixed', ref: paper }, baseRev: desk.json.assignments.rev });
    expect(fromDoor.status).toBe(200);
    expect(fromDoor.json.state.profile).toBe(`door:${DEVICE}`);
    expect(fromDoor.json.assignments.clients).toEqual({ desktop: { mode: 'fixed', ref: signal() }, [`door:${DEVICE}`]: { mode: 'fixed', ref: paper } });
    const before = h.read();
    // no field names another profile: each is an unknown key and refused, from the PC or the door
    for (const extra of [{ profile: 'desktop' }, { clientId: 'desktop' }, { client: 'desktop' }]) {
      const r = await h.viaDoor('PUT', '/themes/assignments', { scope: 'client', binding: null, baseRev: fromDoor.json.assignments.rev, ...extra });
      expect(r.status).toBe(400);
      expect((await call(h.app, 'POST', '/api/themes/legacy', { identity: 'ember', ...extra })).status).toBe(400);
      expect((await call(h.app, 'POST', '/api/themes/save-and-apply', { name: 'X', appearance: look(), scope: 'client', assignmentsRev: fromDoor.json.assignments.rev, ...extra })).status).toBe(400);
    }
    // a workspace id on a client choice is refused rather than ignored
    expect((await call(h.app, 'PUT', '/api/themes/assignments', { scope: 'client', workspaceId: 'ws_a', binding: null, baseRev: fromDoor.json.assignments.rev })).status).toBe(400);
    expect(h.read()).toBe(before);
    // the old look arrives for the door's own profile, and the desktop's choice stays
    const legacy = await h.viaDoor('POST', '/themes/legacy', { identity: 'ember' });
    expect(legacy.json.outcome).toBe('kept');
    expect(legacy.json.assignments.clients.desktop).toEqual({ mode: 'fixed', ref: signal() });
  });
});

describe('files the store cannot use', () => {
  it('a newer schema: every change is refused and the file stays byte-identical', async () => {
    const text = JSON.stringify({ schemaVersion: THEMES_STORE_VERSION + 1, themes: {} });
    const h = setup({ file: text });
    expect((await call(h.app, 'GET', '/api/themes')).json.readOnly).toBe(true);
    const id = 't-000000000000';
    const attempts: Array<[string, string, unknown]> = [
      ['POST', '/api/themes', { name: 'X', appearance: look() }],
      ['PUT', `/api/themes/${id}`, { baseRev: 1, appearance: look() }],
      ['PATCH', '/api/themes/signal', { baseRev: 0, favorite: true }],
      ['DELETE', `/api/themes/${id}`, {}],
      ['PUT', '/api/themes/assignments', { scope: 'app', binding: null, baseRev: 0 }],
      ['POST', '/api/themes/save-and-apply', { name: 'X', appearance: look(), scope: 'app', assignmentsRev: 0 }],
      ['POST', '/api/themes/import', { text: exportThemeFile({ name: 'X' }, look()) }],
      ['POST', '/api/themes/legacy', { identity: 'ember' }],
    ];
    for (const [method, url, data] of attempts) expect((await call(h.app, method, url, data)).status, `${method} ${url}`).toBe(403);
    expect(h.read()).toBe(text);
  });

  it('corrupt JSON: the built-ins are served, the recovery is said once, the bad file is kept aside', async () => {
    const h = setup({ file: '{"schemaVersion": 1, "themes": ' });
    const first = await call(h.app, 'GET', '/api/themes');
    expect(first.status).toBe(200);
    expect(first.json.themes.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining(['signal', 'constellation', 'ember', 'paper', 'contrast']));
    expect(first.json.recovery).toMatch(/could not be read/);
    expect((await call(h.app, 'GET', '/api/themes')).json.recovery).toBeUndefined();
    expect(fs.readdirSync(path.dirname(h.file)).some((f) => f.startsWith('state.json.unreadable-'))).toBe(true);
  });
});

describe('import and export', () => {
  it('refuses a future-version file and an oversized one with nothing created', async () => {
    const h = setup();
    const future = JSON.stringify({ format: 'agentic-theme', version: 99, name: 'Future', theme: look() });
    const r1 = await call(h.app, 'POST', '/api/themes/import', { text: future });
    expect(r1.status).toBe(400);
    expect(r1.json.error).toMatch(/newer Lattice Aspect/);
    const big = exportThemeFile({ name: 'Big', description: 'x' }, look()).replace('"x"', JSON.stringify('x'.repeat(THEME_FILE_MAX_BYTES)));
    expect((await call(h.app, 'POST', '/api/themes/import', { text: big })).status).toBe(413);
    expect(h.read()).toBeNull();
    expect((await call(h.app, 'GET', '/api/themes')).json.themes.filter((t: { origin: string }) => t.origin === 'custom')).toEqual([]);
  });

  it('export carries the appearance and name only, and imports back to the same appearance', async () => {
    const h = setup();
    h.ctx.workspaces.create({ id: 'ws_secret', name: 'Secret', projectId: null, layout: null, panels: {}, createdAt: new Date().toISOString() } as never);
    const t = (await call(h.app, 'POST', '/api/themes', { name: 'Harbor Night', appearance: look('#2255aa') })).json.theme;
    const ref = { themeId: t.id, revision: t.current };
    const a = await call(h.app, 'PUT', '/api/themes/assignments', { scope: 'workspace', workspaceId: 'ws_secret', binding: { mode: 'fixed', ref }, baseRev: 0 });
    await h.viaDoor('PUT', '/themes/assignments', { scope: 'client', binding: { mode: 'fixed', ref }, baseRev: a.json.assignments.rev });
    const out = await call(h.app, 'GET', `/api/themes/${t.id}/export?revision=${t.current}`);
    expect(out.status).toBe(200);
    expect(out.json.filename).toBe('harbor-night.agentic-theme.json');
    for (const leak of ['ws_secret', 'door:', DEVICE, 'desktop', h.config.dataDir, h.root, t.id, t.current]) expect(out.json.text).not.toContain(leak);
    const back = await call(h.app, 'POST', '/api/themes/import', { text: out.json.text });
    expect(back.status).toBe(200);
    expect(back.json.theme.name).toBe('Harbor Night (imported)');
    expect(back.json.theme.revisions[back.json.theme.current].appearance).toEqual(t.revisions[t.current].appearance);
  });
});

describe('guards', () => {
  it('a change without the page key is refused before the store sees it', async () => {
    const h = setup();
    for (const [method, url, data] of [['POST', '/api/themes', { name: 'X', appearance: look() }], ['PUT', '/api/themes/assignments', { scope: 'app', binding: null, baseRev: 0 }], ['POST', '/api/themes/legacy', { identity: 'ember' }]] as const) {
      expect((await call(h.app, method, url, data, NO_PAGE_KEY)).status, url).toBe(403);
    }
    expect((await call(h.app, 'GET', '/api/themes', undefined, NO_PAGE_KEY)).status).toBe(403);
    expect(h.read()).toBeNull();
  });
});

describe('the live stream', () => {
  /** Opens GET /api/live with the page's key and collects its messages until closed. */
  async function stream(h: ReturnType<typeof setup>, url: string) {
    const controller = new AbortController();
    const res = await h.app.request(`http://127.0.0.1:4871${url}`, { headers: { cookie: pageCookieOf(h.ctx) }, signal: controller.signal });
    const messages: LiveMessage[] = [];
    const reading = (async () => {
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, at); buffer = buffer.slice(at + 2);
            const type = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
            if (type && data) messages.push({ type, ...JSON.parse(data) } as LiveMessage);
          }
        }
      } catch { /* aborted */ }
    })();
    return { res, messages, close: async () => { controller.abort(); await reading; } };
  }

  it('sends `themes` with the new revision after a commit, and nothing of the theme', async () => {
    const h = setup();
    const s = await stream(h, '/api/live?th=1');
    try {
      expect(s.res.status).toBe(200);
      await waitFor(() => s.messages.some((m) => m.type === 'hello'), 5000);
      await call(h.app, 'POST', '/api/themes', { name: 'Pushed', appearance: look() });
      const got = await waitFor(() => s.messages.find((m) => m.type === 'themes'), 5000);
      expect(got).toEqual({ type: 'themes', rev: 1 });
    } finally { await s.close(); }
  });

  it('a themes-only stream opens without managed conversations; one that asks for a conversation still needs them', async () => {
    const h = setup();
    const managed = h.ctx.agents.managed;
    h.ctx.agents.managed = undefined;
    try {
      const r = await call(h.app, 'GET', `/api/live?s=${'a'.repeat(32)}:0&th=1`);
      expect(r.status).toBe(503);
      expect((await call(h.app, 'GET', '/api/live')).status).toBe(503);
      const s = await stream(h, '/api/live?th=1');
      try {
        expect(s.res.status).toBe(200);
        await waitFor(() => s.messages.some((m) => m.type === 'hello'), 5000);
        await call(h.app, 'PUT', '/api/themes/assignments', { scope: 'app', binding: { mode: 'fixed', ref: signal() }, baseRev: 0 });
        expect(await waitFor(() => s.messages.find((m) => m.type === 'themes'), 5000)).toEqual({ type: 'themes', rev: 1 });
      } finally { await s.close(); }
    } finally { h.ctx.agents.managed = managed; }
  });
});
