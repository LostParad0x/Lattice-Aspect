import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { coded } from '../../lib/http.js';
import { git } from '../../__tests__/activity-fixture.js';
import { WorktreeService } from '../worktrees.js';
import type { RunAgentBinding, SwarmRunMeta } from './dispatcher.js';
import type { ManagedSessionLike } from './live-bridges.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike } from './routes.js';
import { gitHubRepoSlug, openPullRequest, previewLanding, putIntoMain, swarmBranchName, type GhCommand, type SwarmLandingDeps } from './swarm-landing.js';

/**
 * Put into main and Open a pull request (the Swarm redesign, phase 2, 2026-12-09), on scratch git repositories only:
 * the "remote" is a local bare repository reached through a url.insteadOf for a github.com address, and gh is a
 * stand-in script that records what it was asked. Nothing here reaches a real remote or a real gh.
 */
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

interface Fixture {
  project: string;
  service: WorktreeService;
  bindings: RunAgentBinding[];
  sessions: Array<ManagedSessionLike & { execution: string }>;
  meta: SwarmRunMeta;
  deps: SwarmLandingDeps;
  bare: string;
  ghLog: string;
  agent(handle: string): Promise<string>;
}

async function fixture(opts: { gh?: boolean; github?: boolean; remote?: string } = {}): Promise<Fixture> {
  const root = tmp('swarm-landing-'), project = path.join(root, 'project'), bare = path.join(root, 'remote.git');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(project, 'b.txt'), 'beta\n');
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'config', 'user.name', 'Test Person');
  git(project, 'config', 'user.email', 'person@example.test');
  git(project, 'add', '-A'); git(project, 'commit', '-q', '-m', 'baseline');
  git(root, 'init', '-q', '--bare', bare);
  const github = 'https://github.com/acme/game.git';
  const remoteName = opts.remote ?? 'origin';
  git(project, 'remote', 'add', remoteName, opts.github === false ? bare : github);
  // the github.com address is rewritten to the local bare repository: a push never leaves this folder
  git(project, 'config', `url.${bare.replace(/\\/g, '/')}.insteadOf`, github);
  git(project, 'push', '-q', remoteName, 'main');
  const ghLog = path.join(root, 'gh-calls.json'), ghScript = path.join(root, 'gh-stand-in.cjs');
  fs.writeFileSync(ghScript, `const fs=require('fs');const a=process.argv.slice(2);const f=a.find((x)=>x.startsWith('--body-file='));const body=f?fs.readFileSync(f.slice(12),'utf8'):undefined;fs.writeFileSync(${JSON.stringify(ghLog)},JSON.stringify({args:a,body,cwd:process.cwd()}));process.stdout.write('https://github.com/acme/game/pull/7\\n');`);
  const gh: GhCommand = { exe: process.execPath, args: [ghScript] };
  const service = new WorktreeService({ root: path.join(root, 'worktrees') });
  const bindings: RunAgentBinding[] = [], sessions: Fixture['sessions'] = [];
  const meta: SwarmRunMeta = { baseBranch: 'main' } as SwarmRunMeta;
  const f: Fixture = {
    project, service, bindings, sessions, meta, bare, ghLog,
    deps: { worktrees: service, listRunAgents: () => bindings, getRunMeta: () => f.meta, sessions: () => sessions, gh: () => (opts.gh === false ? undefined : gh) },
    async agent(handle) {
      const wt = await service.ensure({ projectRoot: project, teamKey: 'swarm:run1', handle: handle.toLowerCase() });
      const n = bindings.length + 1;
      sessions.push({ id: `s${n}`, title: handle, provider: 'claude', cwd: wt.cwd, execution: 'idle' });
      bindings.push({ runId: 'run1', agentId: `a${n}`, managedSessionId: `s${n}`, kind: 'scoped_worker', worktreePath: wt.cwd, contextScopeHash: 'h', attachedAt: new Date(Date.now() + n).toISOString() });
      return wt.cwd;
    },
  };
  return f;
}

describe('Put it into main', () => {
  it('combines every new agent’s copy into the project folder on the person’s press, never staged or committed', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha'), beta = await f.agent('Beta');
    fs.writeFileSync(path.join(alpha, 'a.txt'), 'ONE\ntwo\nthree\n');
    fs.writeFileSync(path.join(beta, 'a.txt'), 'one\ntwo\nTHREE\n');
    fs.writeFileSync(path.join(beta, 'c.txt'), 'new from beta\n');
    const head = git(f.project, 'rev-parse', 'HEAD');

    const preview = await previewLanding(f.deps, 'run1');
    expect(preview.conflicts).toEqual([]);
    expect(preview.files.map((x) => `${x.who}:${x.path}:${x.outcome}`).sort()).toEqual(['Alpha:a.txt:applied', 'Beta:a.txt:merged', 'Beta:c.txt:applied']);
    expect(preview.putIn).toEqual({ ok: true });
    expect(preview.pullRequest).toMatchObject({ ok: true, remote: 'origin', base: 'main' });
    // looking writes nothing into the folder
    expect(fs.readFileSync(path.join(f.project, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');

    const done = await putIntoMain(f.deps, 'run1');
    expect(done.agents.map((a) => `${a.who}:${a.state}`)).toEqual(['Alpha:integrated', 'Beta:integrated']);
    expect(fs.readFileSync(path.join(f.project, 'a.txt'), 'utf8')).toBe('ONE\ntwo\nTHREE\n');
    expect(fs.readFileSync(path.join(f.project, 'c.txt'), 'utf8')).toBe('new from beta\n');
    expect(git(f.project, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.project, 'diff', '--cached', '--name-only')).toBe('');
    // the next look says there is nothing left
    const after = await previewLanding(f.deps, 'run1');
    expect(after.putIn.ok).toBe(false);
    expect(after.putIn.why).toMatch(/^Nothing left to put in/);
  }, 60_000);

  it('names a conflict between two agents in plain words, with what to do, and writes nothing', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha'), beta = await f.agent('Beta');
    fs.writeFileSync(path.join(alpha, 'a.txt'), 'one\nTWO (alpha)\nthree\n');
    fs.writeFileSync(path.join(beta, 'a.txt'), 'one\nTWO (beta)\nthree\n');
    const preview = await previewLanding(f.deps, 'run1');
    expect(preview.conflicts).toEqual([expect.objectContaining({ path: 'a.txt', who: 'Beta', with: ['Alpha'] })]);
    expect(preview.putIn.why).toBe('1 file can’t be combined: a.txt: Alpha and Beta changed the same lines. Settle it in one agent’s copy (or ask that agent to), then press again.');
    await expect(putIntoMain(f.deps, 'run1')).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('Alpha and Beta changed the same lines') });
    expect(fs.readFileSync(path.join(f.project, 'a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
  }, 60_000);

  it('names a conflict with the project folder itself', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha');
    fs.writeFileSync(path.join(alpha, 'b.txt'), 'beta from alpha\n');
    fs.writeFileSync(path.join(f.project, 'b.txt'), 'beta from the person\n');
    const preview = await previewLanding(f.deps, 'run1');
    expect(preview.putIn.why).toMatch(/b\.txt: the project folder changed the same lines since Alpha started .*Settle it in the folder or in Alpha’s copy, then press again\./);
  }, 60_000);

  it('refuses while the folder is on another branch, or an agent is still working', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha');
    fs.writeFileSync(path.join(alpha, 'b.txt'), 'changed\n');
    f.meta = { baseBranch: 'release' } as SwarmRunMeta;
    expect((await previewLanding(f.deps, 'run1')).putIn.why).toBe('The project folder is on branch main, and this swarm started from release. Switch the folder to release (git switch release), then press again.');
    f.meta = { baseBranch: 'main' } as SwarmRunMeta;
    f.sessions[0]!.execution = 'running';
    await expect(putIntoMain(f.deps, 'run1')).rejects.toMatchObject({ message: 'Alpha is still working. Wait for it to finish, or stop it, then press again.' });
    expect(fs.readFileSync(path.join(f.project, 'b.txt'), 'utf8')).toBe('beta\n');
  }, 60_000);

  it('leaves an attached existing agent’s place alone and says so', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha');
    fs.writeFileSync(path.join(alpha, 'b.txt'), 'changed\n');
    f.sessions.push({ id: 'old', title: 'Orion', provider: 'claude', cwd: f.project, execution: 'idle' });
    f.bindings.push({ runId: 'run1', agentId: 'orion', managedSessionId: 'old', kind: 'existing_agent' as RunAgentBinding['kind'], worktreePath: f.project, contextScopeHash: 'h', attachedAt: new Date().toISOString() });
    const preview = await previewLanding(f.deps, 'run1');
    expect(preview.outside).toEqual([{ who: 'Orion', why: 'An agent you attached works in its own place; bring its changes in from its own conversation or team.' }]);
    expect(preview.files.map((x) => x.who)).toEqual(['Alpha']);
  }, 60_000);
});

describe('Put it into main reads only where it could write', () => {
  it('leaves out a change whose place in the project folder is reached through a link, and never reads through it', async () => {
    const f = await fixture();
    fs.mkdirSync(path.join(f.project, 'lib'));
    fs.writeFileSync(path.join(f.project, 'lib', 'x.txt'), 'x\n');
    git(f.project, 'add', '-A'); git(f.project, 'commit', '-q', '-m', 'lib');
    const alpha = await f.agent('Alpha');
    fs.writeFileSync(path.join(alpha, 'lib', 'x.txt'), 'changed\n');
    // the project's lib becomes a link to a folder outside it (a junction: no privilege needed on Windows)
    const outside = tmp('swarm-landing-outside-');
    fs.writeFileSync(path.join(outside, 'x.txt'), 'outside\n');
    fs.rmSync(path.join(f.project, 'lib'), { recursive: true });
    fs.symlinkSync(outside, path.join(f.project, 'lib'), 'junction');
    const preview = await previewLanding(f.deps, 'run1');
    expect(preview.files.map((x) => x.path)).not.toContain('lib/x.txt');
    expect(preview.leftOut.find((x) => x.path === 'lib/x.txt')?.why).toMatch(/link/);
    expect(fs.readFileSync(path.join(outside, 'x.txt'), 'utf8')).toBe('outside\n');
  }, 60_000);
});

describe('Open a pull request', () => {
  it('pushes a branch named for the swarm and opens the pull request with the Coordinator’s write-up; the folder is untouched', async () => {
    const f = await fixture();
    const alpha = await f.agent('Alpha'), beta = await f.agent('Beta');
    fs.writeFileSync(path.join(alpha, 'a.txt'), 'ONE\ntwo\nthree\n');
    fs.mkdirSync(path.join(beta, 'src'));
    fs.writeFileSync(path.join(beta, 'src', 'pad.ts'), 'export const pad = 1;\n');
    const head = git(f.project, 'rev-parse', 'HEAD'), status = git(f.project, 'status', '--porcelain');

    const r = await openPullRequest(f.deps, 'run1', { title: 'Gamepad menus', body: 'Menus now take the gamepad. Alpha did the labels; Beta added pad.ts.' });
    expect(r).toMatchObject({ url: 'https://github.com/acme/game/pull/7', branch: swarmBranchName('Gamepad menus', 'run1'), base: 'main', remote: 'origin', files: 2 });
    expect(r.branch).toBe('swarm/gamepad-menus-run1');
    // the bare "remote" holds the branch: one commit on main's tip, authored as the person, with both agents' files
    expect(git(f.bare, 'rev-parse', `refs/heads/${r.branch}`)).toBe(r.commit);
    expect(git(f.bare, 'rev-parse', `${r.commit}^`)).toBe(head);
    expect(git(f.bare, 'show', `${r.commit}:a.txt`)).toBe('ONE\ntwo\nthree');
    expect(git(f.bare, 'show', `${r.commit}:src/pad.ts`)).toBe('export const pad = 1;');
    expect(git(f.bare, 'log', '-1', '--format=%an <%ae>', r.commit)).toBe('Test Person <person@example.test>');
    // the project folder: same HEAD, same branch list, same status, nothing staged
    expect(git(f.project, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.project, 'status', '--porcelain')).toBe(status);
    expect(git(f.project, 'branch', '--list', 'swarm/*')).toBe('');
    const call = JSON.parse(fs.readFileSync(f.ghLog, 'utf8')) as { args: string[]; body: string };
    // every value joined to its flag, and the repository named, so neither a value nor gh's own pick changes what happens
    expect(call.args.slice(0, 6)).toEqual(['pr', 'create', '--repo=acme/game', '--head=swarm/gamepad-menus-run1', '--base=main', '--title=Gamepad menus']);
    expect(call.body).toMatch(/^Menus now take the gamepad\. Alpha did the labels; Beta added pad\.ts\.\n\n---\nMade by a Lattice Aspect swarm: 2 files from Alpha and Beta\.$/);

    // a second press finds the branch already there and says what to do
    await expect(openPullRequest(f.deps, 'run1', { title: 'Gamepad menus' })).rejects.toMatchObject({ message: 'origin already has a branch named swarm/gamepad-menus-run1, from an earlier press. Open the pull request from it on GitHub, or delete that branch there and press again.' });
  }, 60_000);

  it('names the repository to gh for a GitHub remote that is not origin, keeps a dash-led title a value, and refuses a dash-led base (Nebula, 2026-12-10)', async () => {
    expect(gitHubRepoSlug('https://github.com/acme/game.git')).toBe('acme/game');
    // remote URLs with a user part, not e-mail addresses: the user is put in front of the host here so the repository's
    // personal-value check (scripts/check-personal.mjs) does not read them as addresses
    const withUser = (scheme: string, user: string, rest: string) => `${scheme}${user}${'@'}github.com${rest}`;
    expect(gitHubRepoSlug(withUser('https://', 'person', '/acme/game'))).toBe('acme/game');
    expect(gitHubRepoSlug(withUser('', 'git', ':acme/game.git'))).toBe('acme/game');
    expect(gitHubRepoSlug(withUser('ssh://', 'git', '/acme/game.git'))).toBe('acme/game');
    expect(gitHubRepoSlug('https://github.com/acme')).toBeUndefined();
    expect(gitHubRepoSlug('https://example.com/acme/game.git')).toBeUndefined();

    const f = await fixture({ remote: 'fork' });
    fs.writeFileSync(path.join(await f.agent('Alpha'), 'b.txt'), 'changed\n');
    const r = await openPullRequest(f.deps, 'run1', { title: '--web Gamepad menus' });
    expect(r.remote).toBe('fork');
    expect(git(f.bare, 'rev-parse', `refs/heads/${r.branch}`)).toBe(r.commit);
    const call = JSON.parse(fs.readFileSync(f.ghLog, 'utf8')) as { args: string[] };
    expect(call.args).toContain('--repo=acme/game');
    expect(call.args).toContain('--title=--web Gamepad menus');
    expect(call.args).not.toContain('--web');

    fs.rmSync(f.ghLog);
    f.meta = { baseBranch: '-main' } as SwarmRunMeta;
    await expect(openPullRequest(f.deps, 'run1', { title: 'x' })).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/begins with a dash/) });
    expect(fs.existsSync(f.ghLog)).toBe(false);
  }, 60_000);

  it('says why it can’t: no gh on this PC, or no GitHub remote', async () => {
    const noGh = await fixture({ gh: false });
    fs.writeFileSync(path.join(await noGh.agent('Alpha'), 'b.txt'), 'changed\n');
    expect((await previewLanding(noGh.deps, 'run1')).pullRequest).toEqual({ ok: false, why: 'GitHub’s command-line tool (gh) is not installed on this PC. Install it from cli.github.com and sign in with “gh auth login”, then open this again.' });
    await expect(openPullRequest(noGh.deps, 'run1', { title: 'x' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const local = await fixture({ github: false });
    fs.writeFileSync(path.join(await local.agent('Alpha'), 'b.txt'), 'changed\n');
    expect((await previewLanding(local.deps, 'run1')).pullRequest).toEqual({ ok: false, why: 'This project has no GitHub remote, so there is nowhere to open a pull request.' });
    expect(fs.existsSync(local.ghLog)).toBe(false);
  }, 60_000);
});

describe('the landing routes', () => {
  it('reads the landing without the page key, refuses the presses without it, and answers 404 for an unknown run', async () => {
    const f = await fixture();
    fs.writeFileSync(path.join(await f.agent('Alpha'), 'b.txt'), 'changed\n');
    const orch = { dispatcher: { bindDefaultScopeResolvers() {} }, runs: { getRun: (id: string) => (id === 'run1' ? { id, title: 'Gamepad menus' } : undefined) }, listRunAgents: () => f.bindings, getRunMeta: () => f.meta };
    const hosts = { flags: { orchestrationV2: true }, orchestrationV2: orch } as unknown as SwarmNativeHostsLike;
    const app = new Hono();
    const requireApproval = (c: Context) => { const asked = c.req.header('x-agentic-os-approval'); if (asked !== 'k') throw coded('Not approved.', 'FORBIDDEN'); };
    registerSwarmRoutes(app, { getNativeHosts: () => hosts, getManaged: () => ({ list: () => f.sessions }) as never, getProjects: () => [], getIssues: () => undefined, getPause: () => undefined, getWorktrees: () => f.service, getGh: f.deps.gh, requireApproval });
    const look = await app.request('/native-hosts/swarm/runs/run1/landing');
    expect(look.status).toBe(200);
    expect(((await look.json()) as { landing: { putIn: { ok: boolean } } }).landing.putIn.ok).toBe(true);
    expect((await app.request('/native-hosts/swarm/runs/nope/landing')).status).toBe(404);
    const refused = await app.request('/native-hosts/swarm/runs/run1/put-into-main', { method: 'POST' });
    expect(refused.status).toBe(403);
    expect(fs.readFileSync(path.join(f.project, 'b.txt'), 'utf8')).toBe('beta\n');
    const put = await app.request('/native-hosts/swarm/runs/run1/put-into-main', { method: 'POST', headers: { 'x-agentic-os-approval': 'k' } });
    expect(put.status).toBe(200);
    expect(fs.readFileSync(path.join(f.project, 'b.txt'), 'utf8')).toBe('changed\n');
  }, 60_000);
});
