import { describe, it, expect, beforeAll, vi } from 'vitest';
import type * as Evidence from '../lib/evidence.js';
// A project page's repository observation (the evidence worker running Git) can be made to get no answer, as one that runs
// out of time on a busy PC gets none; otherwise it is the real one.
const evidence = vi.hoisted(() => ({ fail: undefined as string | undefined }));
vi.mock('../lib/evidence.js', async original => {
  const real = await original<typeof Evidence>();
  return { ...real, projectEvidence: (...args: Parameters<typeof real.projectEvidence>) => evidence.fail ? Promise.reject(Object.assign(new Error(evidence.fail), { code: 'EVIDENCE_UNAVAILABLE' })) : real.projectEvidence(...args) };
});
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { call, fakeShim, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import type { AppContext } from '../app.js';
import { buildSummaryPrompt, noteSections, parseCliResult, parseSummaryReply, pickSections, summaryArgs } from '../projects/summary.js';
import { pathsIn } from '../agents/transcripts.js';
import { agentWho, dayKey, dayKeys, isSummaryRun, startOfDaysAgo, summaryStale, summaryStaleReason } from '../projects/service.js';
import { healthWarnings } from '../routes.js';

/**
 * The project page, the all-projects overview and the on-request summary. The summary's Claude CLI is a stand-in
 * that records the flags and the prompt it was given and answers like `claude -p --output-format json`.
 */
const FAKE_CLAUDE = String.raw`
const fs = require('fs');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('9.9.9 (Fake Claude)'); process.exit(0); }
if (argv[0] === 'agents') { console.log('[]'); process.exit(0); }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.AOS_FAKE_SUMMARY_LOG, JSON.stringify({ argv, input }) + '\n');
  const done = (result) => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'x', total_cost_usd: 0.0123, duration_ms: 2100 }));
  if (input.includes('FAIL_SUMMARY')) return done('Sorry, I cannot do that.');
  const reply = { standing: 'Demo works end to end. The page is being rebuilt.', waiting: [{ text: 'Decide which button sends', source: 'V2' }, { text: 'Approve the colours', source: 'Z9' }], next: [{ text: 'Write the page tests', source: 'A1' }] };
  setTimeout(() => done('Here is the summary:\n' + JSON.stringify(reply) + '\nThanks.'), input.includes('SLOW_SUMMARY') ? 800 : 0);
});
`;

const SECRET = 'sk-ant-api03-PROJECTSECRETPROJECTSECRET0001';
const NOTE = (extra = '') => `---\ntype: project\n---\n# Demo\n\nIntro: the demo project.\n\n## 2026-09-30 — Start\n- Old history ${SECRET}.\n\n## 2026-10-01 — Middle\n- Decision pending: which button sends.\n\n## 2026-10-02 — Latest\n- Page rebuilt. ${extra}\n`;

describe('the overview\'s day strip counts by the calendar (fixed 2026-11-04)', () => {
  // by milliseconds, 27 days back from the 23:00 hour after a daylight-saving change reached the wrong day, so the strip
  // ended on tomorrow and "counts 28 days" failed every night after 2026-11-01
  const nights = [new Date(2026, 10, 3, 23, 59, 30), new Date(2026, 10, 3, 0, 30), new Date(2026, 2, 9, 23, 30), new Date(2026, 6, 1, 12)];
  it('ends on the day of now and runs 28 consecutive calendar days, at any hour', () => {
    for (const now of nights) {
      const keys = dayKeys(now.getTime(), 28);
      expect(keys).toHaveLength(28);
      expect(keys[27]).toBe(dayKey(now.getTime()));
      expect(new Set(keys).size).toBe(28);
      for (let i = 1; i < 28; i++) {
        const [y, m, d] = keys[i - 1]!.split('-').map(Number) as [number, number, number];
        expect(keys[i]).toBe(dayKey(new Date(y, m - 1, d + 1).getTime()));
      }
    }
    expect(dayKeys(new Date(2026, 10, 3, 23, 59).getTime(), 28)[0]).toBe('2026-10-07');
  });
  it('a start-of-day n days ago is a local midnight on that calendar day', () => {
    for (const now of nights) for (const n of [0, 6, 27]) {
      const d = startOfDaysAgo(now.getTime(), n);
      expect([d.getHours(), d.getMinutes(), d.getSeconds()]).toEqual([0, 0, 0]);
      expect(dayKey(d.getTime())).toBe(dayKeys(now.getTime(), n + 1)[0]);
    }
  });
});

describe('project summaries: prompt and reply', () => {
  it('names the actual runtime in project activity and the summary source for each managed session', () => {
    for (const [provider, model, label] of [
      ['claude', 'haiku', 'Claude'], ['codex', 'gpt', 'Codex'], ['antigravity', 'gemini', 'Gemini'],
      ['grok', 'grok', 'Grok'], ['opencode', 'local/test', 'OpenCode'], ['local', 'strata:test', 'Local · Strata'],
      ['local', 'hermes:default', 'Local · Hermes'], ['local', undefined, 'Local'],
    ] as const) {
      const agent = { key: `${provider}:abc`, provider, model, sessionId: 'abc', title: 'Harbor', origin: 'agentic-os' as const, state: 'ended' as const, stateSource: 'agentic-os' as const, send: [], canOpenTerminal: false };
      expect(agentWho(agent), provider).toBe(`${label} via Lattice Aspect`);
      const { prompt } = buildSummaryPrompt({
        project: { id: 'p', name: 'Demo', kind: 'code', description: '', tags: [], archived: false, createdAt: 'x', updatedAt: 'x' },
        now: '2026-12-14T17:00:00.000Z', agents: [agent], commits: [],
      });
      expect(prompt, provider).toContain(`[A1] ${label} via Lattice Aspect "Harbor"`);
    }
  });

  it('splits a note into its intro and level-2 sections, and keeps the newest that fit', () => {
    const s = noteSections('# T\n\nIntro\n\n## A\nalpha\n\n## B\nbeta\n### sub\nmore\n');
    expect(s.map((x) => x.heading)).toEqual(['', 'A', 'B']);
    expect(s[2]!.text).toBe('beta\n### sub\nmore');
    const big = [{ heading: '', text: 'i' }, { heading: 'old', text: 'x'.repeat(30) }, { heading: 'mid', text: 'y'.repeat(30) }, { heading: 'new', text: 'z'.repeat(30) }];
    expect(pickSections(big, 70).map((x) => x.heading)).toEqual(['', 'mid', 'new']);
    // the newest section is always kept, even past the budget
    expect(pickSections([{ heading: 'only', text: 'q'.repeat(500) }], 10).map((x) => x.heading)).toEqual(['only']);
  });

  it('cites numbered sources, redacts secrets, and asks for JSON only', () => {
    const { prompt, sources } = buildSummaryPrompt({
      project: { id: 'p', name: 'Demo', kind: 'code', description: '', rootPath: 'C:\\Dev\\Demo', tags: [], archived: false, createdAt: 'x', updatedAt: 'x' },
      now: '2026-10-02T12:00:00.000Z',
      note: { path: '03 - Projects/Demo.md', body: NOTE() },
      agents: [{ key: 'claude:abc', provider: 'claude', sessionId: 'abc', title: 'Build session', origin: 'claude-desktop', state: 'working', stateSource: 'claude-cli', lastActivityAt: '2026-10-02T11:00:00.000Z', preview: { role: 'assistant', kind: 'text', text: `done ${SECRET}` }, send: [], canOpenTerminal: false }],
      commits: [{ hash: 'c10dc52', at: '2026-10-02T10:00:00.000Z', subject: 'First build' }],
    });
    expect(sources.map((s) => s.id)).toEqual(['V1', 'V2', 'V3', 'V4', 'A1', 'G1']);
    expect(sources[3]).toMatchObject({ kind: 'vault', locator: '03 - Projects/Demo.md', fragment: '2026-10-02 — Latest' });
    expect(sources[4]).toMatchObject({ kind: 'session', locator: 'claude:abc' });
    expect(prompt).toContain('[V3] Project note, section "2026-10-01 — Middle"');
    expect(prompt).toContain('[A1] Claude Code session "Build session": working now');
    expect(prompt).toContain('[G1] Recent commits');
    expect(prompt).not.toContain(SECRET);
    expect(summaryArgs()).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--model', 'haiku', '--strict-mcp-config', '--no-session-persistence']));
    const args = summaryArgs();
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    // no setting source at all (package G, 2026-11-13; it was project): no settings file, hook or CLAUDE.md reaches it
    expect(args.filter(a => a.startsWith('--setting-sources'))).toEqual(['--setting-sources=']);
    expect(args).not.toContain('--bare');
    expect(args).not.toContain('SendMessage');
  });

  it('reads the reply strictly: the JSON object, known sources only, short and few items', () => {
    const sources = [{ id: 'V1', kind: 'vault' as const, label: 'x', locator: 'n.md' }];
    const r = parseSummaryReply(`Sure!\n{"standing": "  Fine.  ", "waiting": [{"text": "A", "source": "V1"}, {"text": "B", "source": "Q7"}, {"text": ""}, {"text": "C"}, {"text": "D"}, {"text": "E"}], "next": "nope"}\nBye`, sources);
    expect(r).toEqual({ standing: 'Fine.', waiting: [{ text: 'A', source: 'V1' }, { text: 'B' }, { text: 'C' }, { text: 'D' }], next: [] });
    expect(parseSummaryReply(`{"standing": "${'s'.repeat(900)}", "waiting": [], "next": []}`, sources).standing.length).toBe(700);
    for (const bad of ['no json here', '{"waiting": []}', '{"standing": ""}', '{"standing": 5}', '{not json}']) expect(() => parseSummaryReply(bad, sources)).toThrow();
  });

  it('reads the CLI result and its cost, and refuses errors', () => {
    expect(parseCliResult('noise\n{"type":"result","subtype":"success","is_error":false,"result":"{}","total_cost_usd":0.01,"duration_ms":900}\n')).toEqual({ text: '{}', costUsd: 0.01, durationMs: 900 });
    expect(() => parseCliResult('{"type":"result","subtype":"error_max_turns","is_error":true,"result":""}')).toThrow();
    expect(() => parseCliResult('')).toThrow(/no result/);
  });

  it('finds the absolute paths a session worked on in its tool calls', () => {
    const ev = (summary: string) => ({ id: 'x', role: 'assistant' as const, kind: 'tool_call' as const, tool: { name: 'Read', summary } });
    expect(pathsIn([ev('C:\\Dev\\Demo\\src\\a.ts'), ev('cd "C:/Dev/Demo" && npm test'), ev('grep foo'), { id: 'y', role: 'assistant', kind: 'text', text: 'C:\\Dev\\Other\\x.ts' }])).toEqual(['C:\\Dev\\Demo\\src\\a.ts', 'C:/Dev/Demo']);
  });
});

describe('project page, overview and summary', () => {
  let ctx: AppContext;
  let app: ReturnType<typeof testApp>['app'];
  let projectId = '';
  let projectDir = '';
  let notePath = '';
  let log = '';
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; input: string }) : []);

  beforeAll(async () => {
    const base = tmpDir('aos-projects-');
    const claudeProjects = path.join(base, 'claude-projects');
    for (const d of [claudeProjects, path.join(base, 'codex', 'sessions'), path.join(base, 'claude-app'), path.join(base, 'claude-sessions')]) fs.mkdirSync(d, { recursive: true });
    process.env.AGENTIC_OS_CLAUDE_PROJECTS = claudeProjects;
    process.env.AGENTIC_OS_CODEX_SESSIONS = path.join(base, 'codex', 'sessions');
    process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS = path.join(base, 'claude-app');
    process.env.AGENTIC_OS_CLAUDE_SESSIONS = path.join(base, 'claude-sessions');
    process.env.AGENTIC_OS_CODEX_DAEMON = 'off';
    log = path.join(base, 'summary-runs.jsonl');
    process.env.AOS_FAKE_SUMMARY_LOG = log;
    const made = testApp({ vault: true, vaultFiles: { '03 - Projects/Demo.md': NOTE() } });
    ctx = made.ctx;
    app = made.app;
    ctx.config.providers.claudeBinary = fakeShim(path.join(base, 'bin'), 'claude', FAKE_CLAUDE);
    notePath = path.join(ctx.config.vaultPath!, '03 - Projects', 'Demo.md');
    // a project folder with one commit
    projectDir = path.join(made.root, 'demo');
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'a.ts'), 'export {};\n');
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: projectDir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', timeout: 15000 });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'First commit of the demo');
    const p = await call(app, 'POST', '/api/projects', { name: 'Demo', rootPath: projectDir, vaultNotePath: '03 - Projects/Demo.md' });
    expect(p.status).toBe(201);
    projectId = p.json.id;
    // three Claude sessions: one in the folder, one elsewhere that edits files here, one that only glances at it
    const now = new Date().toISOString();
    const transcript = (dir: string, id: string, cwd: string, title: string, files: string[]) => {
      fs.mkdirSync(path.join(claudeProjects, dir), { recursive: true });
      const lines = [
        { type: 'custom-title', customTitle: title },
        { type: 'user', cwd, timestamp: now, message: { role: 'user', content: `Work on ${title}` } },
        { type: 'assistant', cwd, timestamp: now, message: { role: 'assistant', model: 'claude-opus-5-5', content: files.map((f, i) => ({ type: 'tool_use', id: `t${i}`, name: 'Edit', input: { file_path: f } })) } },
        { type: 'assistant', cwd, timestamp: now, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: `Finished ${title}.` }] } },
      ];
      fs.writeFileSync(path.join(claudeProjects, dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    };
    transcript('in-folder', '11111111-1111-4111-8111-111111111111', projectDir, 'In the folder', []);
    transcript('elsewhere', '22222222-2222-4222-8222-222222222222', made.root, 'Edits from elsewhere', [path.join(projectDir, 'src', 'a.ts'), path.join(projectDir, 'README.md')]);
    transcript('glance', '33333333-3333-4333-8333-333333333333', made.root, 'A glance', [path.join(projectDir, 'src', 'a.ts')]);
  });

  it('fills the page in from the note, the agents, the commits and the events', async () => {
    // 2026-11-11: this answered 503 while other suites ran, when one Git call of the page's observation ran past its limit.
    // The page now answers without the git state then, and says so (next test); here it is read again until Git answered.
    let page = await call(app, 'GET', `/api/projects/${projectId}/page`);
    for (const until = Date.now() + 60_000; page.status === 200 && !page.json.git && Date.now() < until;) { await new Promise((r) => setTimeout(r, 250)); page = await call(app, 'GET', `/api/projects/${projectId}/page`); }
    expect(page.status).toBe(200);
    expect(page.json.evidenceUnchecked).toBeUndefined();
    expect(page.json.project.name).toBe('Demo');
    expect(page.json.note).toMatchObject({ path: '03 - Projects/Demo.md', title: 'Demo', exists: true });
    expect(page.json.git).toMatchObject({ dirty: 0 });
    expect(page.json.git.head).toMatch(/^[0-9a-f]{4,}$/);
    expect(page.json.summary).toBeUndefined();
    expect(page.json).toMatchObject({ summaryStale: false, summarizing: false });
    // by folder, and by the files it edited; a single glance does not count
    expect(page.json.agents.map((a: any) => a.title).sort()).toEqual(['Edits from elsewhere', 'In the folder']);
    const texts = page.json.activity.map((x: any) => x.text);
    expect(texts.some((t: string) => /^Commit [0-9a-f]+: First commit of the demo$/.test(t))).toBe(true);
    expect(texts).toContain('Project created: Demo');
    expect(texts).toContain('Project note updated: Demo');
    expect(texts.some((t: string) => t.startsWith('Claude Code · In the folder: Finished In the folder.'))).toBe(true);
    const at = page.json.activity.map((x: any) => x.at);
    expect([...at].sort().reverse()).toEqual(at);
    expect(JSON.stringify(page.json)).not.toContain(SECRET);
  }, 90_000);

  it('a repository observation that gets no answer leaves the page whole, without the git state and its commits, and says so', async () => {
    evidence.fail = 'Repository observation deadline exceeded; retry this unchanged intent when the repository is available.';
    try {
      const page = await call(app, 'GET', `/api/projects/${projectId}/page`);
      expect(page.status).toBe(200);
      expect(page.json.evidenceUnchecked).toBe('Not checked this time, and tried again on the next refresh. Repository observation deadline exceeded; retry this unchanged intent when the repository is available.');
      expect(page.json.git).toBeUndefined();
      const texts = page.json.activity.map((x: any) => x.text);
      expect(texts.some((t: string) => t.startsWith('Commit '))).toBe(false);
      // everything else is there as ever
      expect(page.json.note).toMatchObject({ path: '03 - Projects/Demo.md', exists: true });
      expect(page.json.agents.map((a: any) => a.title).sort()).toEqual(['Edits from elsewhere', 'In the folder']);
      expect(texts).toContain('Project created: Demo');
    } finally { evidence.fail = undefined; }
  });

  it('writes a summary on request from the sources, with no tools, and keeps it until it is out of date', async () => {
    const res = await call(app, 'POST', `/api/projects/${projectId}/summary`, {});
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ projectId, standing: 'Demo works end to end. The page is being rebuilt.', model: 'haiku', costUsd: 0.0123, durationMs: 2100 });
    expect(res.json.waiting).toEqual([{ text: 'Decide which button sends', source: 'V2' }, { text: 'Approve the colours' }]);
    expect(res.json.next).toEqual([{ text: 'Write the page tests', source: 'A1' }]);
    expect(res.json.sources.map((s: any) => s.id)).toEqual(['V1', 'V2', 'V3', 'V4', 'A1', 'A2', 'G1']);
    const run = runs().at(-1)!;
    expect(run.argv[run.argv.indexOf('--tools') + 1]).toBe('');
    expect(run.argv).toEqual(expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config', 'haiku']));
    expect(run.input).toContain('Decision pending: which button sends.');
    expect(run.input).toContain('First commit of the demo');
    expect(run.input).not.toContain(SECRET);
    expect(ctx.store.state.summaries.map((s) => s.projectId)).toEqual([projectId]);
    // no price in the event's line (2026-11-03): summaries run on the owner’s subscription
    expect(ctx.store.readEvents({ projectId }).some((e) => e.type === 'summary.refreshed' && e.summary === 'Summary of Demo refreshed')).toBe(true);
    const page = await call(app, 'GET', `/api/projects/${projectId}/page`);
    expect(page.json.summary.standing).toBe(res.json.standing);
    expect(page.json.summaryStale).toBe(false);
    // a changed note makes it out of date
    fs.writeFileSync(notePath, NOTE('More work.'));
    const changed = (await call(app, 'GET', `/api/projects/${projectId}/page`)).json;
    expect(changed).toMatchObject({ summaryStale: true, summaryStaleReason: 'The project note changed since this was written' });
  });

  it('runs one summary at a time per project, and saves nothing when the reply is unusable', async () => {
    fs.writeFileSync(notePath, NOTE('SLOW_SUMMARY'));
    const before = runs().length;
    const [a, b] = await Promise.all([call(app, 'POST', `/api/projects/${projectId}/summary`, {}), call(app, 'POST', `/api/projects/${projectId}/summary`, {})]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.createdAt).toBe(b.json.createdAt);
    expect(runs().length).toBe(before + 1);
    const kept = ctx.store.state.summaries[0]!.createdAt;
    fs.writeFileSync(notePath, NOTE('FAIL_SUMMARY'));
    const bad = await call(app, 'POST', `/api/projects/${projectId}/summary`, {});
    expect(bad.status).toBe(503);
    expect(bad.json.error).toMatch(/Nothing was saved/);
    expect(ctx.store.state.summaries[0]!.createdAt).toBe(kept);
  });

  it('gives the overview: every project, today\'s agents and today\'s activity', async () => {
    const o = await call(app, 'GET', '/api/overview');
    expect(o.status).toBe(200);
    const demo = o.json.projects.find((p: any) => p.project.id === projectId);
    expect(demo.agents.today).toBe(2);
    expect(demo.summary.standing).toMatch(/Demo works/);
    const titles = o.json.agents.map((a: any) => a.title).sort();
    expect(titles).toEqual(['A glance', 'Edits from elsewhere', 'In the folder']);
    expect(o.json.agents.find((a: any) => a.title === 'A glance').projectId).toBeUndefined();
    expect(o.json.agents.find((a: any) => a.title === 'In the folder').projectId).toBe(projectId);
    expect(o.json.activity.some((x: any) => x.text.includes('A glance'))).toBe(true);
    const at = o.json.activity.map((x: any) => x.at);
    expect([...at].sort().reverse()).toEqual(at);
  });

  it('counts the sessions outside every project for the landing’s Unassigned row (2026-11-03)', async () => {
    const o = (await call(app, 'GET', '/api/overview')).json;
    // "A glance" only glanced at the folder: it is in no project
    expect(o.unassigned).toEqual({ sessions: 1, working: 0 });
  });

  it('refreshes every stale summary one at a time on request, only through the page key, with its progress (2026-11-03)', async () => {
    fs.writeFileSync(notePath, NOTE('Refresh all.'));
    expect((await call(app, 'GET', '/api/overview')).json.projects.find((p: any) => p.project.id === projectId).summaryStale).toBe(true);
    const before = runs().length;
    // a script that holds no page key changes nothing and starts no run
    expect((await call(app, 'POST', '/api/projects/summaries/refresh-stale', {}, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(app, 'GET', '/api/projects/summaries/refresh')).json).toEqual({ run: null });
    const started = await call(app, 'POST', '/api/projects/summaries/refresh-stale', {});
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({ projectIds: [projectId], done: [], failed: [] });
    await ctx.projects.refreshSettled();
    expect(runs().length).toBe(before + 1);
    const run = (await call(app, 'GET', '/api/projects/summaries/refresh')).json.run;
    expect(run).toMatchObject({ projectIds: [projectId], done: [projectId], failed: [] });
    expect(run.finishedAt).toBeTruthy();
    expect(run.current).toBeUndefined();
    expect((await call(app, 'GET', `/api/projects/${projectId}/page`)).json.summaryStale).toBe(false);
    // with nothing out of date, a run has nothing to do
    const again = await call(app, 'POST', '/api/projects/summaries/refresh-stale', {});
    expect(again.json.projectIds).toEqual([]);
    await ctx.projects.refreshSettled();
    expect(runs().length).toBe(before + 1);
  });

  it('pause everything (upgrade plan 1.2): no summary starts while the pause holds; Refresh all stale waits in place and carries on at the release', async () => {
    fs.writeFileSync(notePath, NOTE('Paused refresh.'));
    const before = runs().length;
    await ctx.pause.setLevel('hold', 'the owner (a test)');
    try {
      const one = await call(app, 'POST', `/api/projects/${projectId}/summary`, {});
      expect(one.status).toBe(409);
      expect(one.json).toMatchObject({ code: 'PAUSED', error: expect.stringMatching(/^Lattice Aspect is paused \(holding new work\).+ No summary was written\.$/) });
      const started = await call(app, 'POST', '/api/projects/summaries/refresh-stale', {});
      expect(started.json).toMatchObject({ projectIds: [projectId], done: [], failed: [] });
      await new Promise((r) => setTimeout(r, 150));
      expect(runs().length).toBe(before);
      // the run is kept, in order, and the one list says what holds it and who started it
      expect(ctx.pause.status().work).toEqual([expect.objectContaining({ kind: 'summary', state: 'held', title: 'Summary of Demo', startedBy: 'You (Refresh all stale)' })]);
    } finally {
      await ctx.pause.setLevel('off', 'the owner (a test)');
    }
    await ctx.projects.refreshSettled();
    expect(runs().length).toBe(before + 1);
    expect((await call(app, 'GET', '/api/projects/summaries/refresh')).json.run).toMatchObject({ done: [projectId], failed: [] });
  });

  it('carries the health check’s warnings, none while the Claude app’s index is there (2026-11-03)', async () => {
    expect((await call(app, 'GET', '/api/health')).json.warnings).toEqual([]);
  });

  it('refuses a summary when Claude Code is missing, and for unknown projects', async () => {
    // a fresh app: its Claude binary does not exist
    const other = testApp();
    const p = await call(other.app, 'POST', '/api/projects', { name: 'No Claude' });
    const r = await call(other.app, 'POST', `/api/projects/${p.json.id}/summary`, {});
    expect(r.status).toBe(503);
    expect(r.json.error).toMatch(/isn’t installed/);
    expect(other.ctx.store.state.summaries).toEqual([]);
    expect((await call(app, 'POST', '/api/projects/proj_nope/summary', {})).status).toBe(404);
    expect((await call(app, 'GET', '/api/projects/proj_nope/page')).status).toBe(404);
  });
});

describe('a summary judged from when it was written (2026-11-03)', () => {
  const at = (m: number) => new Date(Date.parse('2026-11-03T05:51:00.000Z') + m * 60_000).toISOString();
  // inputs read four minutes before it landed, as a run of a minute or more with an agent working leaves them
  const summary = { projectId: 'p', createdAt: at(0), standing: 's', waiting: [], next: [], sources: [], model: 'haiku', basis: { noteHash: 'n', sessions: 1, commits: 0, latestActivityAt: at(-4) } };

  it('is not out of date for work done while it was being written, and is after new work', () => {
    const soon = Date.parse(at(10));
    expect(summaryStale(summary, 'n', [{ lastActivityAt: at(0) }], soon)).toBe(false);
    expect(summaryStale(summary, 'n', [{ lastActivityAt: at(1) }], soon), 'within the slack').toBe(false);
    expect(summaryStale(summary, 'n', [{ lastActivityAt: at(3) }], soon)).toBe(true);
    expect(summaryStale(summary, 'changed', [], soon), 'a changed note').toBe(true);
    expect(summaryStale(undefined, 'n', [{ lastActivityAt: at(3) }], soon)).toBe(false);
  });

  it('is out of date once it is older than a week, with nothing new, and says why (2026-11-03)', () => {
    const day = 86_400_000, written = Date.parse(at(0));
    expect(summaryStaleReason(summary, 'n', [], written + 6 * day)).toBeUndefined();
    expect(summaryStale(summary, 'n', [], written + 8 * day)).toBe(true);
    expect(summaryStaleReason(summary, 'n', [], written + 29 * day)).toBe('Older than a week');
    expect(summaryStaleReason(summary, 'changed', [], written + 29 * day)).toBe('The project note changed since this was written');
    expect(summaryStaleReason(summary, 'n', [{ lastActivityAt: at(3) }], written + day)).toBe('New activity since this was written');
  });

  it('leaves the app’s own summary run out of a project’s agents', () => {
    const data = path.resolve('/Dev/Agentic-OS/data');
    const under = (...parts: string[]) => path.join(data, ...parts);
    expect(isSummaryRun({ cwd: under('agents', 'summary') }, data)).toBe(true);
    expect(isSummaryRun({ cwd: `${under('agents', 'summary').toUpperCase()}${path.sep}` }, data), 'case and a trailing separator').toBe(true);
    expect(isSummaryRun({ cwd: path.dirname(data) }, data)).toBe(false);
    expect(isSummaryRun({ cwd: under('agents', 'summary-notes') }, data), 'a sibling folder').toBe(false);
    expect(isSummaryRun({}, data)).toBe(false);
  });
});

describe('the health check’s warnings (2026-11-03)', () => {
  const missing = { claudeApp: path.join(tmpDir('aos-health-'), 'no-index') };
  it('warns when the Claude app’s index is missing while its conversations are listed', () => {
    const w = healthWarnings(missing as any, [{ origin: 'claude-cli' }, { origin: 'claude-desktop' }], 'win32');
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/conversation index was not found/);
  });
  it('says nothing with no desktop conversation listed, with the index there, or where the app keeps none', () => {
    expect(healthWarnings(missing as any, [{ origin: 'claude-cli' }], 'win32')).toEqual([]);
    expect(healthWarnings({ claudeApp: tmpDir('aos-health-') } as any, [{ origin: 'claude-desktop' }], 'win32')).toEqual([]);
    expect(healthWarnings(missing as any, [{ origin: 'claude-desktop' }], 'linux')).toEqual([]);
  });
});
