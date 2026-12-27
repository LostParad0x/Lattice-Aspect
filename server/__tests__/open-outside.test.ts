import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, testApp } from './helpers.js';

/**
 * Opening outside Agentic OS (2026-10-22, gap 2): the service only resolves a target with the Explorer's scoping and records
 * what the desktop window did. It opens nothing itself; it answers only the app's own page (Origin and approval token),
 * never the remote door (remote-door.test.ts), and never a path the Explorer refuses.
 */
const ORIGIN = 'http://127.0.0.1:4871';
function fixture() {
  const f = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note\n' } });
  const proj = path.join(f.root, 'proj');
  fs.mkdirSync(path.join(proj, 'models'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'models', 'part.stl'), 'solid x');
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=1');
  f.ctx.store.state.projects.push({ id: 'p1', name: 'Printer parts', rootPath: proj, archived: false } as any);
  const page = { origin: ORIGIN, 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
  const target = (root: string, p: string, purpose: string, headers: Record<string, string> = page) => call(f.app, 'POST', '/api/desktop/target', { root, path: p, purpose }, headers);
  return { ...f, proj, page, target };
}

describe('opening outside Lattice Aspect: the service side', () => {
  it('answers only the app page: no Origin, a foreign Origin or a stale token are refused', async () => {
    const f = fixture();
    expect((await f.target('project:p1', 'models/part.stl', 'open', {})).status).toBe(403);
    expect((await f.target('project:p1', 'models/part.stl', 'open', { origin: ORIGIN })).status).toBe(403);
    expect((await f.target('project:p1', 'models/part.stl', 'open', { origin: 'http://evil.example', 'x-agentic-os-approval': f.page['x-agentic-os-approval'] })).status).toBe(403);
    expect((await f.target('project:p1', 'models/part.stl', 'open', { origin: ORIGIN, 'x-agentic-os-approval': 'stale' })).status).toBe(403);
  });

  it('resolves files and folders in project roots and the vault to their real paths', async () => {
    const f = fixture();
    const file = await f.target('project:p1', 'models/part.stl', 'open');
    expect(file.status).toBe(200);
    expect(file.json).toMatchObject({ abs: fs.realpathSync.native(path.join(f.proj, 'models', 'part.stl')), rootPath: fs.realpathSync.native(f.proj), kind: 'file', rel: 'models/part.stl', projectId: 'p1' });
    expect((await f.target('project:p1', '', 'launch')).json).toMatchObject({ kind: 'dir', rel: '' }); // the project's folder
    expect((await f.target('vault', '03 - Projects/Note.md', 'reveal')).json).toMatchObject({ kind: 'file' });
  });

  it('refuses what the Explorer refuses, folders for "open", and anything missing', async () => {
    const f = fixture();
    expect((await f.target('project:p1', '.env', 'reveal')).status).toBe(403); // credentials-like
    expect((await f.target('project:p1', '../outside.txt', 'open')).status).toBe(400); // out of scope
    expect((await f.target('project:p1', 'models', 'open')).status).toBe(400);
    expect((await f.target('project:p1', 'models/missing.stl', 'open')).status).toBe(404);
    expect((await f.target('project:nope', 'x.stl', 'open')).status).toBe(404);
    expect((await call(f.app, 'POST', '/api/desktop/target', { root: 'project:p1', path: 'models/part.stl', purpose: 'run' }, f.page)).status).toBe(400);
    // a junction inside the project to a folder outside it
    const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'x.stl'), 'x');
    fs.symlinkSync(outside, path.join(f.proj, 'linked'), 'junction');
    expect((await f.target('project:p1', 'linked/x.stl', 'open')).status).toBe(400);
  });

  it('records each outcome in the event log, from the page only', async () => {
    const f = fixture();
    const rec = (body: Record<string, unknown>, headers: Record<string, string> = f.page) => call(f.app, 'POST', '/api/desktop/record', body, headers);
    expect((await rec({ purpose: 'open', root: 'project:p1', path: 'models/part.stl', outcome: 'done' }, {})).status).toBe(403);
    expect((await rec({ purpose: 'open', root: 'project:p1', path: 'models/part.stl', outcome: 'done' })).status).toBe(200);
    expect((await rec({ purpose: 'launch', root: 'project:p1', path: '', app: { name: 'Bambu Studio', exe: 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe' }, outcome: 'cancelled' })).status).toBe(200);
    expect((await rec({ purpose: 'open', root: 'project:p1', path: 'run.bat', outcome: 'refused', detail: '.bat files can run code' })).status).toBe(200);
    const events = f.ctx.store.readEvents({ entityType: 'desktop' });
    expect(events.map((e) => [e.type, e.summary])).toEqual([
      ['desktop.open.done', 'Opened with its default app: models/part.stl'],
      ['desktop.launch.cancelled', 'Opened in Bambu Studio cancelled: Printer parts'],
      ['desktop.open.refused', 'Opened with its default app refused: run.bat (.bat files can run code)'],
    ]);
    expect(events[0]).toMatchObject({ projectId: 'p1', actor: { kind: 'user', name: 'desktop window' } });
  });
});
