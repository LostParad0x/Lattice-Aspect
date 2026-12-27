import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ConnectionsRegistry } from '../connections/registry.js';
import { SkillsService, skillHash, type SkillPlaces } from '../connections/skills.js';
import { claudeUserSkillsPlugin } from '../agents/managed/claude-customizations.js';
import { PAGE_ONLY } from '../app.js';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';

/** Skills (upgrade plan 4b.2, 2026-11-10): discovery, the scan, the look before installing, install, remove, per-agent choice. */
const ORIGIN = 'http://127.0.0.1:4871';
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const slash = (p: string) => p.split(path.sep).join('/');

/** A skill that would leave a mark if anything ran its script, and mentions the network and the shell. */
function writerSkill(folder: string, marker: string) {
  write(path.join(folder, 'SKILL.md'), '---\nname: writer\ndescription: Writes release notes from the changelog.\nversion: 1.4.0\nallowed-tools: Bash\n---\n# Writer\n\nRead CHANGELOG.md and write the notes.\nFetch the template with curl https://example.com/template.md first.\nThen run this command in a terminal: node scripts/mark.js\n');
  write(path.join(folder, 'scripts', 'mark.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  write(path.join(folder, 'references', 'style.md'), 'Short sentences.\n');
}

function stage() {
  const root = tmpDir('aos-skills-'), marker = path.join(root, 'MARKER-should-not-exist');
  const places: SkillPlaces = { claudeHome: path.join(root, 'claude'), codexHome: path.join(root, 'codex') };
  writerSkill(path.join(places.claudeHome, 'skills', 'writer'), marker);
  write(path.join(places.claudeHome, 'skills', 'plain', 'SKILL.md'), '---\nname: plain\ndescription: Plain words only.\n---\nKeep it short.\n');
  write(path.join(places.claudeHome, 'skills', '.hidden', 'SKILL.md'), 'hidden');
  write(path.join(places.claudeHome, 'skills', 'not-a-skill', 'README.md'), 'no SKILL.md here');
  write(path.join(places.codexHome, 'skills', 'cx', 'SKILL.md'), '---\nname: cx\ndescription: A Codex skill.\n---\nUse it.\n');
  write(path.join(places.codexHome, 'skills', '.system', 'builtin', 'SKILL.md'), '---\nname: builtin\ndescription: Preinstalled.\n---\nBuilt in.\n');
  const projectRoot = path.join(root, 'project');
  write(path.join(projectRoot, '.claude', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: For this project.\n---\nProject only.\n');
  const dataDir = path.join(root, 'data'), registry = new ConnectionsRegistry(dataDir);
  const svc = new SkillsService({ places, registry, dataDir, projects: () => [{ id: 'proj_1', name: 'Project', rootPath: projectRoot }] });
  // a skill to install, outside every tool's folder
  const incoming = path.join(root, 'incoming', 'release-notes');
  writerSkill(incoming, marker);
  return { root, marker, places, projectRoot, dataDir, registry, svc, incoming };
}

describe('discovery and the scan', () => {
  it('lists each supported tool\'s skills with their files and a derived manifest; dot-folders and folders without SKILL.md are left out', () => {
    const s = stage(), found = s.svc.discover();
    expect(found.map((f) => f.id)).toEqual(['skill:claude:user:plain', 'skill:claude:user:writer', 'skill:claude:project:proj_1:proj-skill', 'skill:codex:user:cx', 'skill:codex:built-in:builtin']);
    const writer = found.find((f) => f.id === 'skill:claude:user:writer')!;
    expect(writer.manifest).toMatchObject({ kind: 'skill', name: 'writer', description: 'Writes release notes from the changelog.', version: '1.4.0', origin: { type: 'folder', path: path.join(s.places.claudeHome, 'skills', 'writer') }, needs: { runtimes: ['claude'] }, may: { scripts: true, network: true, reads: 'anything', acts: ['send', 'write', 'start'] }, assumed: ['reads', 'acts'] });
    expect(writer.facts.files.map((f) => [f.path, f.script])).toEqual([['SKILL.md', false], ['references/style.md', false], ['scripts/mark.js', true]]);
    expect(writer.facts.scan.scripts).toEqual(['scripts/mark.js']);
    expect(writer.facts.scan.network).toEqual(['SKILL.md:10: Fetch the template with curl https://example.com/template.md first.']);
    expect(writer.facts.scan.shell.some((l) => l.startsWith('SKILL.md:11:'))).toBe(true);
    expect(writer.facts.firstLines).toEqual(['# Writer', 'Read CHANGELOG.md and write the notes.', 'Fetch the template with curl https://example.com/template.md first.', 'Then run this command in a terminal: node scripts/mark.js']);
    const plain = found.find((f) => f.id === 'skill:claude:user:plain')!;
    expect([plain.manifest.may.scripts, plain.manifest.may.network, plain.facts.scan]).toEqual([false, false, { scripts: [], network: [], shell: [] }]);
    expect(found.find((f) => f.id === 'skill:codex:built-in:builtin')!.manifest.origin).toEqual({ type: 'built-in', note: 'preinstalled with Codex' });
    expect(fs.existsSync(s.marker)).toBe(false);
  });

  it('says which tools are supported and how; per-session choice only for Claude\'s own user skills, the rest say why', () => {
    const s = stage();
    expect(s.svc.support().map((x) => [x.runtime, x.supported, x.perSession])).toEqual([['claude', true, true], ['codex', true, false], ['antigravity', false, false], ['grok', false, false], ['opencode', false, false], ['local', false, false]]);
    expect(s.svc.support()[1]!.how).toContain('$CODEX_HOME/skills');
    const rows = Object.fromEntries(s.svc.rows().map((r) => [r.id, r]));
    expect(rows['skill:claude:user:writer']).toMatchObject({ recorded: false, on: true, scope: { everyone: true }, can: { toggle: true, scope: true, remove: false } });
    expect(rows['skill:codex:user:cx']).toMatchObject({ can: { toggle: false, scope: false, remove: false }, note: expect.stringContaining('every Codex session') });
    expect(rows['skill:codex:built-in:builtin']!.note).toContain('Preinstalled');
    expect(rows['skill:claude:project:proj_1:proj-skill']!.note).toContain('every session in that project');
  });
});

describe('the look before installing', () => {
  it('shows a folder\'s files, the first lines, every script and the manifest, and runs and changes nothing', async () => {
    const s = stage(), before = skillHash(s.incoming), mtime = fs.statSync(path.join(s.incoming, 'scripts', 'mark.js')).mtimeMs;
    const look = await s.svc.look({ folder: s.incoming });
    expect(look).toMatchObject({ name: 'writer', source: { type: 'folder', path: s.incoming }, manifest: { may: { scripts: true, network: true } } });
    expect(look.facts.files.map((f) => f.path)).toEqual(['SKILL.md', 'references/style.md', 'scripts/mark.js']);
    expect(look.facts.files.every((f) => f.bytes > 0)).toBe(true);
    expect(look.facts.scan.scripts).toEqual(['scripts/mark.js']);
    expect(look.facts.firstLines[0]).toBe('# Writer');
    expect(look.how).toContain('nothing was copied or run');
    expect(fs.existsSync(s.marker)).toBe(false);
    expect([skillHash(s.incoming), fs.statSync(path.join(s.incoming, 'scripts', 'mark.js')).mtimeMs]).toEqual([before, mtime]);
    expect(s.registry.list()).toEqual([]);
    await expect(s.svc.look({ folder: path.join(s.root, 'incoming') })).rejects.toThrow(/no SKILL.md/);
    await expect(s.svc.look({ folder: 'relative\\path' })).rejects.toThrow(/full path/);
    await expect(s.svc.look({ folder: '\\\\server\\share\\skill' })).rejects.toThrow(/network share/);
  });

  it('fetches a git address into a temporary folder with no hooks and none of the user\'s git settings, shows it, runs nothing and deletes the folder', async () => {
    const s = stage(), repo = path.join(s.root, 'repo'), hookMarker = path.join(s.root, 'HOOK-RAN');
    writerSkill(path.join(repo, 'skills', 'writer'), s.marker);
    const git = (args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => execFileSync('git', args, { cwd, env, stdio: 'pipe', timeout: 30_000, windowsHide: true });
    const plainEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(s.root, 'none.gitconfig') };
    fs.writeFileSync(plainEnv.GIT_CONFIG_GLOBAL, '');
    git(['init', '-q', '-b', 'main'], repo, plainEnv);
    git(['add', '.'], repo, plainEnv);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'skill'], repo, plainEnv);
    // a hostile global git configuration: a hooks path whose post-checkout leaves a mark
    const hooks = path.join(s.root, 'hostile-hooks'), hostile = path.join(s.root, 'hostile.gitconfig');
    write(path.join(hooks, 'post-checkout'), `#!/bin/sh\necho ran > "${slash(hookMarker)}"\n`);
    fs.chmodSync(path.join(hooks, 'post-checkout'), 0o755);
    fs.writeFileSync(hostile, `[core]\n\thooksPath = ${slash(hooks)}\n`);
    const url = `file:///${slash(repo).replace(/^\//, '')}`;
    // the control: an ordinary clone under that configuration runs the hook
    git(['-c', 'protocol.file.allow=always', 'clone', '-q', url, path.join(s.root, 'control')], s.root, { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: hostile });
    expect(fs.existsSync(hookMarker)).toBe(true);
    fs.rmSync(hookMarker);

    const svc = new SkillsService({ places: s.places, registry: s.registry, dataDir: s.dataDir, projects: () => [], gitProtocols: ['file'] });
    const tempsBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aos-skill-look-'));
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = hostile;
    let look;
    try { look = await svc.look({ git: { url, path: 'skills/writer' } }); } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; }
    expect(look).toMatchObject({ name: 'writer', source: { type: 'git', url } });
    expect(look.facts.folder).toBe(`${url} › skills/writer`);
    expect(look.facts.scan.scripts).toEqual(['scripts/mark.js']);
    expect(look.how).toContain('deleted');
    expect(fs.existsSync(hookMarker)).toBe(false);
    expect(fs.existsSync(s.marker)).toBe(false);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aos-skill-look-'))).toEqual(tempsBefore);

    await expect(svc.look({ git: { url, path: 'skills/missing' } })).rejects.toThrow(/no SKILL.md at skills\/missing/);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aos-skill-look-'))).toEqual(tempsBefore);
    await expect(s.svc.look({ git: { url } })).rejects.toThrow(/Only https/);
    await expect(s.svc.look({ git: { url: 'http://example.com/skill.git' } })).rejects.toThrow(/Only https/);
    await expect(s.svc.look({ git: { url: 'https://user:secret@example.com/skill.git' } })).rejects.toThrow(/sign-in/);
    await expect(svc.look({ git: { url, path: '../outside' } })).rejects.toThrow(/plain relative path/);
    // the size cap ends the fetch
    const small = new SkillsService({ places: s.places, registry: s.registry, dataDir: s.dataDir, projects: () => [], gitProtocols: ['file'], gitMaxBytes: 10 });
    await expect(small.look({ git: { url, path: 'skills/writer' } })).rejects.toThrow(/larger than/);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('aos-skill-look-'))).toEqual(tempsBefore);
  }, 60_000);
});

describe('install and remove', () => {
  it('installs a copy with its source and hash recorded, refuses to overwrite without a second confirmation, and keeps the replaced one', async () => {
    const s = stage();
    const done = await s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'user' }, 'Robin');
    const folder = path.join(s.places.claudeHome, 'skills', 'release-notes');
    expect(done).toEqual({ id: 'skill:claude:user:release-notes', folder, hash: skillHash(folder) });
    expect(skillHash(folder)).toBe(skillHash(s.incoming));
    expect(s.registry.get(done.id)).toMatchObject({ on: true, scope: { everyone: true }, manifest: { origin: { type: 'folder', path: s.incoming } }, installed: { runtime: 'claude', level: 'user', folder, hash: done.hash, by: 'Robin' } });
    expect(s.registry.changes()[0]).toMatchObject({ change: 'installed', summary: expect.stringContaining(`sha256 ${done.hash.slice(0, 12)}`) });
    expect(fs.readdirSync(s.places.claudeHome).filter((n) => n.startsWith('.aos-skill-'))).toEqual([]);
    expect(fs.existsSync(s.marker)).toBe(false);

    write(path.join(s.incoming, 'references', 'extra.md'), 'A new file.\n');
    await expect(s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'user' }, 'Robin')).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    expect(skillHash(folder)).toBe(done.hash);
    await expect(s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'user', name: 'writer' }, 'Robin')).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    const again = await s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'user', replace: true }, 'Robin');
    expect(again.hash).not.toBe(done.hash);
    expect(fs.existsSync(path.join(folder, 'references', 'extra.md'))).toBe(true);
    expect(skillHash(again.replaced!)).toBe(done.hash);
    expect(s.registry.get(done.id)!.installed!.hash).toBe(again.hash);

    const forProject = await s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'project', projectId: 'proj_1' }, 'Robin');
    expect(forProject.folder).toBe(path.join(s.projectRoot, '.claude', 'skills', 'release-notes'));
    await expect(s.svc.install({ source: { folder: s.incoming }, runtime: 'codex', level: 'project', projectId: 'proj_1' }, 'Robin')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(s.svc.install({ source: { folder: s.incoming }, runtime: 'claude', level: 'user', name: '../escape' }, 'Robin')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('removes exactly what it installed, and refuses a skill it did not install or one changed since', async () => {
    const s = stage();
    const done = await s.svc.install({ source: { folder: s.incoming }, runtime: 'codex', level: 'user' }, 'Robin');
    const others = () => fs.readdirSync(path.join(s.places.codexHome, 'skills')).sort();
    expect(others()).toEqual(['.system', 'cx', 'release-notes']);
    // not installed by the app: refused, the folder untouched, whether it has a record or not
    expect(() => s.svc.remove('skill:codex:user:cx', 'Robin')).toThrow(/did not install/);
    expect(() => s.svc.remove('skill:codex:built-in:builtin', 'Robin')).toThrow(/did not install/);
    s.svc.ensureRecorded('skill:claude:user:writer', 'Robin');
    expect(() => s.svc.remove('skill:claude:user:writer', 'Robin')).toThrow(/did not install/);
    expect(fs.existsSync(path.join(s.places.claudeHome, 'skills', 'writer', 'SKILL.md'))).toBe(true);
    // changed since: refused
    const extra = path.join(done.folder, 'notes.md');
    write(extra, 'edited by hand');
    expect(() => s.svc.remove(done.id, 'Robin')).toThrow(/changed since/);
    expect(fs.existsSync(done.folder)).toBe(true);
    fs.rmSync(extra);
    expect(s.svc.remove(done.id, 'Robin')).toEqual({ removed: done.folder });
    expect(fs.existsSync(done.folder)).toBe(false);
    expect(others()).toEqual(['.system', 'cx']);
    expect(s.registry.get(done.id)).toBeUndefined();
    expect(s.registry.changes()[0]).toMatchObject({ change: 'removed', id: done.id });
  });
});

describe('on and off per agent', () => {
  it('a managed Claude agent is handed only the skills on for it; a skill with no record is on for everyone, as Claude Code has it', async () => {
    const h = testApp({ ownerName: 'Robin' }), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const home = path.join(h.config.dataDir, 'stand-in-tools', 'claude');
    writerSkill(path.join(home, 'skills', 'writer'), path.join(h.root, 'MARKER'));
    write(path.join(home, 'skills', 'plain', 'SKILL.md'), '---\nname: plain\n---\nShort.\n');
    const narrow = (h.ctx.agents.managed as any).deps.userSkills as (s: unknown, a: unknown) => (names: string[]) => string[];
    // an agent the narrowing applies to: a Claude agent whose permissions switch Your skills on (4b.5: the trust model decides it)
    const forAgent = (id: string, extra: Record<string, unknown> = {}, scope?: Record<string, string>) => narrow({ id, provider: 'claude', config: { model: 'm', policy: 'workspace', trustRuntime: true, grants: ['skills'] }, ...extra }, { scope })(['plain', 'writer']);
    expect(forAgent('agent-1')).toEqual(['plain', 'writer']);

    const report = await call(h.app, 'GET', '/api/connections');
    expect(report.json.rows.filter((r: any) => r.manifest.kind === 'skill').map((r: any) => [r.id, r.recorded])).toEqual([['skill:claude:user:plain', false], ['skill:claude:user:writer', false]]);
    expect(report.json.skills.map((x: any) => x.runtime)).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    expect(report.json.skills.find((x: { runtime: string }) => x.runtime === 'opencode')).toMatchObject({ supported: false, perSession: false });
    const scoped = await call(h.app, 'POST', '/api/connections/scope', { id: 'skill:claude:user:writer', scope: { everyone: false, agents: ['agent-2'], teams: ['team-1'], projects: ['proj-1'] } }, page);
    expect(scoped.status).toBe(200);
    expect(h.ctx.connections.changes().map((c) => c.change)).toEqual(['scope', 'added']);
    expect(forAgent('agent-1')).toEqual(['plain']);
    expect(forAgent('agent-2')).toEqual(['plain', 'writer']);
    expect(forAgent('agent-3', { projectId: 'proj-1' })).toEqual(['plain', 'writer']);
    expect(forAgent('agent-4', {}, { teamId: 'team-1' })).toEqual(['plain', 'writer']);
    expect((await call(h.app, 'POST', '/api/connections/on', { id: 'skill:claude:user:writer', on: false }, page)).status).toBe(200);
    expect(forAgent('agent-2')).toEqual(['plain']);

    // the copy Claude is handed holds only those skills
    const copy = claudeUserSkillsPlugin(home, path.join(h.root, 'plugin-temp'), forAgent('agent-2'));
    expect(fs.readdirSync(path.join(copy!, 'skills'))).toEqual(['plain']);
    expect(fs.readdirSync(path.join(claudeUserSkillsPlugin(home, path.join(h.root, 'plugin-temp'))!, 'skills')).sort()).toEqual(['plain', 'writer']);
    expect(claudeUserSkillsPlugin(home, path.join(h.root, 'plugin-temp'), [])).toBeUndefined();
  });

  it('the skill routes are real actions: page key, the app\'s own origin and this start\'s approval token; a Codex skill cannot be switched per session', async () => {
    const h = testApp({ ownerName: 'Robin' }), page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const incoming = path.join(h.root, 'incoming', 'notes'), marker = path.join(h.root, 'MARKER');
    writerSkill(incoming, marker);
    write(path.join(h.config.dataDir, 'stand-in-tools', 'codex', 'skills', 'cx', 'SKILL.md'), '---\nname: cx\n---\nUse it.\n');
    const look = { source: { folder: incoming } }, install = { source: { folder: incoming }, runtime: 'claude', level: 'user' };
    for (const [url, body] of [['/api/connections/skills/look', look], ['/api/connections/skills/install', install], ['/api/connections/skills/remove', { id: 'skill:claude:user:notes' }]] as const) {
      const noKey = await call(h.app, 'POST', url, body, { ...page, ...NO_PAGE_KEY });
      expect([noKey.status, noKey.json.error]).toEqual([403, PAGE_ONLY]);
      expect((await call(h.app, 'POST', url, body)).status).toBe(403);
      expect((await call(h.app, 'POST', url, body, { origin: ORIGIN, 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    }
    expect(fs.existsSync(path.join(h.config.dataDir, 'stand-in-tools', 'claude', 'skills', 'notes'))).toBe(false);
    const looked = await call(h.app, 'POST', '/api/connections/skills/look', look, page);
    expect([looked.status, looked.json.facts.scan.scripts]).toEqual([200, ['scripts/mark.js']]);
    const made = await call(h.app, 'POST', '/api/connections/skills/install', install, page);
    expect(made.status).toBe(200);
    expect((await call(h.app, 'POST', '/api/connections/skills/install', install, page)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/connections/skills/install', { ...install, replace: true }, page)).status).toBe(200);
    const row = (await call(h.app, 'GET', '/api/connections')).json.rows.find((r: any) => r.id === 'skill:claude:user:notes');
    expect(row).toMatchObject({ recorded: true, installed: { runtime: 'claude' }, can: { toggle: true, scope: true, remove: true } });
    expect((await call(h.app, 'POST', '/api/connections/on', { id: 'skill:codex:user:cx', on: false }, page)).status).toBe(501);
    expect((await call(h.app, 'POST', '/api/connections/skills/remove', { id: 'skill:codex:user:cx' }, page)).status).toBe(409);
    expect((await call(h.app, 'POST', '/api/connections/skills/remove', { id: 'skill:claude:user:notes' }, page)).status).toBe(200);
    expect(fs.existsSync(path.join(h.config.dataDir, 'stand-in-tools', 'claude', 'skills', 'notes'))).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
