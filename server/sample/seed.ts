import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { AppContext } from '../app.js';
import type { Project } from '../../shared/types.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import { CONFIG_VERSION } from '../config/migrations.js';
import { identifyRepo } from '../lib/git.js';
import { nowIso } from '../lib/ids.js';
import { climbsOut } from '../lib/paths.js';
import { VaultService } from '../vault.js';
import { createStarterVault, STARTER_LAYOUT } from '../vault/starter.js';
import { VAULT_WHO } from '../vault/types.js';
import { listCreateSchema, noteCreateSchema } from '../notes/store.js';

/**
 * A seeded sample setup (upgrade plan 5.3, 2026-11-10; docs/SAMPLE-SETUP.md): a complete, invented data folder and
 * starter vault for a stand-in server, so screens that need sessions, a team and usage can be looked at without anyone's
 * real data. Before this, the QA stand-ins started with a project and nothing else.
 *
 * Given an empty folder it writes, all inside that folder: three projects, each a small real git repository; a starter
 * vault with a note per project; a team of three managed agents made through the app's own services (nothing is sent to
 * any of them and no tool is run); six observed sessions written as fixture transcripts in the stores the app reads
 * (working, waiting on the user twice, finished twice, failed); to-do lists and notes; and usage readings. Every name and
 * line is invented and neutral. It refuses a folder that is not empty and checks every path it writes is inside it.
 *
 * Layout of the folder: data/ (the app's data folder, config.json included), vault/, projects/<name>/, home/ (the
 * session stores: claude-projects, codex/sessions, claude-app, claude-sessions), indexes/, worktrees/, attachments/,
 * and sample.json, which names them for a stand-in server (server/sample/serve.ts) and for tests.
 */

export interface SampleManifest {
  root: string;
  data: string;
  vault: string;
  indexes: string;
  /** The environment a stand-in sets so the app reads the sample's session stores, never the PC's own. */
  env: Record<'AGENTIC_OS_CLAUDE_PROJECTS' | 'AGENTIC_OS_CODEX_SESSIONS' | 'AGENTIC_OS_CLAUDE_APP_SESSIONS' | 'AGENTIC_OS_CLAUDE_SESSIONS' | 'CODEX_HOME' | 'AGENTIC_OS_WORKTREES' | 'AGENTIC_OS_ATTACHMENTS', string>;
  projects: Array<{ id: string; name: string; path: string }>;
  team: { id: string; name: string; members: string[] };
  sessions: Array<{ provider: 'claude' | 'codex'; id: string; project: string; state: 'working' | 'waiting' | 'finished' | 'failed'; title: string }>;
  createdAt: string;
}

const MIN = 60_000;

/** Every path the seed writes goes through this: a path outside the target folder is refused before anything is written. */
function inside(root: string, ...parts: string[]): string {
  const abs = path.resolve(root, ...parts), rel = path.relative(root, abs);
  if (!rel || climbsOut(rel) || path.isAbsolute(rel)) throw Object.assign(new Error(`The sample would write outside its folder (${abs}); nothing more was written.`), { code: 'BAD_REQUEST' });
  return abs;
}

function writeFiles(root: string, dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = inside(root, dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

/** git in the sample's own repository, with no hooks, templates, signing or prompts, and a time limit. */
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=Sample Author', '-c', 'user.email=sample@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'init.templateDir=', '-c', 'core.hooksPath=', ...args], { cwd, windowsHide: true, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.error || r.status !== 0) throw Object.assign(new Error(`git ${args[0]} failed in the sample (${r.error?.message ?? r.stderr?.trim() ?? `exit ${r.status}`}). Is git installed?`), { code: 'UNAVAILABLE' });
}

const PROJECTS: Array<{ slug: string; name: string; kind: Project['kind']; description: string; files: Record<string, string>; history: Array<{ message: string; files: Record<string, string> }> }> = [
  {
    slug: 'lantern', name: 'Lantern', kind: 'code', description: 'A small static website for a neighbourhood book club.',
    files: {
      'README.md': '# Lantern\n\nThe book club’s website: the next meeting, the reading list and how to join.\n',
      'index.html': '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Lantern Book Club</title><link rel="stylesheet" href="styles.css"></head>\n<body>\n  <header><h1>Lantern Book Club</h1></header>\n  <main><p>We meet on the first Thursday of each month.</p></main>\n</body>\n</html>\n',
      'styles.css': 'body {\n  font-family: system-ui, sans-serif;\n  margin: 2rem auto;\n  max-width: 40rem;\n}\n',
    },
    history: [
      { message: 'Add the reading list page', files: { 'reading-list.html': '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Reading list</title></head>\n<body><h1>Reading list</h1><ul><li>A novel about lighthouses</li></ul></body>\n</html>\n' } },
    ],
  },
  {
    slug: 'tidepool', name: 'Tidepool', kind: 'code', description: 'A command-line tool that turns tide tables into a weekly plan.',
    files: {
      'README.md': '# Tidepool\n\nReads a tide table (CSV) and prints the best low-tide windows for the week.\n',
      'package.json': '{\n  "name": "tidepool",\n  "version": "0.2.0",\n  "type": "module",\n  "bin": { "tidepool": "src/cli.js" }\n}\n',
      'src/cli.js': "import { readFileSync } from 'node:fs';\nimport { lowTides } from './tides.js';\n\nconst [file] = process.argv.slice(2);\nfor (const t of lowTides(readFileSync(file, 'utf8'))) console.log(`${t.day} ${t.time} ${t.height} m`);\n",
      'src/tides.js': "export function lowTides(csv) {\n  return csv.trim().split('\\n').slice(1).map((line) => line.split(',')).map(([day, time, height]) => ({ day, time, height: Number(height) })).filter((t) => t.height < 0.5);\n}\n",
    },
    history: [
      { message: 'Skip blank lines in the table', files: { 'src/tides.js': "export function lowTides(csv) {\n  return csv.trim().split('\\n').slice(1).filter(Boolean).map((line) => line.split(',')).map(([day, time, height]) => ({ day, time, height: Number(height) })).filter((t) => t.height < 0.5);\n}\n" } },
    ],
  },
  {
    slug: 'field-notes', name: 'Field Notes', kind: 'non-code', description: 'A short guide to the birds of a coastal park, written chapter by chapter.',
    files: {
      'README.md': '# Field Notes\n\nA pocket guide to the birds of the coastal park, one chapter per season.\n',
      'chapters/01-spring.md': '# Spring\n\nThe first terns arrive in late April, usually on a calm morning.\n',
      'chapters/02-summer.md': '# Summer\n\nDraft: the cliffs are busiest in June.\n',
    },
    history: [],
  },
];

const line = (o: unknown) => JSON.stringify(o);

/** A Claude Code transcript, as Claude Code writes it (server/agents/transcripts.ts reads it). */
function claudeTranscript(cwd: string, sessionId: string, at: number, turns: Array<{ role: 'user' | 'assistant'; text?: string; ask?: string }>): string {
  return turns.map((t, i) => {
    const timestamp = new Date(at - (turns.length - i) * MIN).toISOString();
    if (t.role === 'user') return line({ type: 'user', cwd, sessionId, timestamp, message: { role: 'user', content: t.text } });
    const content = t.ask
      ? [{ type: 'text', text: t.text ?? '' }, { type: 'tool_use', id: `toolu_sample_${i}`, name: 'AskUserQuestion', input: { questions: [{ question: t.ask, header: 'Choice', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false }] } }]
      : [{ type: 'text', text: t.text ?? '' }];
    return line({ type: 'assistant', cwd, sessionId, timestamp, message: { role: 'assistant', model: 'claude-sample', content } });
  }).join('\n') + '\n';
}

/** A Codex rollout, as Codex writes it. `events` are event_msg payloads and response items in order. */
function codexRollout(cwd: string, id: string, at: number, records: Array<{ type: 'response_item' | 'event_msg'; payload: Record<string, unknown> }>): string {
  const start = at - (records.length + 2) * MIN;
  return [
    line({ timestamp: new Date(start).toISOString(), type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs', timestamp: new Date(start).toISOString() } }),
    line({ timestamp: new Date(start).toISOString(), type: 'turn_context', payload: { cwd, model: 'gpt-sample', effort: 'medium', sandbox_policy: { type: 'workspace-write' }, approval_policy: 'on-request' } }),
    ...records.map((r, i) => line({ timestamp: new Date(start + (i + 1) * MIN).toISOString(), ...r })),
  ].join('\n') + '\n';
}
const userMsg = (text: string) => ({ type: 'response_item' as const, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const agentMsg = (text: string) => ({ type: 'response_item' as const, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
const event = (type: string, extra: Record<string, unknown> = {}) => ({ type: 'event_msg' as const, payload: { type, ...extra } });

/** The Quit order of server/start.ts without a listener, so the services let go of the folder. */
async function closeContext(ctx: AppContext): Promise<void> {
  const step = async (fn: () => unknown) => { try { await fn(); } catch { /* the next step still runs */ } };
  await step(() => ctx.voice?.stop());
  await step(() => ctx.health?.stop());
  await step(() => ctx.terminals.stop());
  await step(() => ctx.activity?.stop());
  await step(() => ctx.news?.stop());
  await step(() => ctx.rooms?.stop());
  const dispatches = step(() => ctx.orchestration.stop());
  await step(() => ctx.agents.managed?.shutdown());
  await dispatches;
  await step(() => ctx.providers.runner.shutdown());
}

/** The environment a stand-in sets for the sample, applied around `fn` and put back after. */
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

/** Writes the sample into `target`, which must be empty or not exist yet. Returns what it wrote (also in sample.json). */
export async function seedSample(target: string, opts: { now?: number } = {}): Promise<SampleManifest> {
  const root = path.resolve(target);
  try {
    if (!fs.statSync(root).isDirectory()) throw Object.assign(new Error(`${root} is a file, not a folder. Choose an empty folder. Nothing was written.`), { code: 'BAD_REQUEST' });
    if (fs.readdirSync(root).length) throw Object.assign(new Error(`${root} isn’t empty. Choose an empty folder for the sample. Nothing was written.`), { code: 'CONFLICT' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    fs.mkdirSync(root, { recursive: true });
  }
  const now = opts.now ?? Date.now();
  const data = inside(root, 'data'), vault = inside(root, 'vault'), home = inside(root, 'home'), indexes = inside(root, 'indexes');
  const env: SampleManifest['env'] = {
    AGENTIC_OS_CLAUDE_PROJECTS: inside(root, 'home', 'claude-projects'), AGENTIC_OS_CODEX_SESSIONS: inside(root, 'home', 'codex', 'sessions'), AGENTIC_OS_CLAUDE_APP_SESSIONS: inside(root, 'home', 'claude-app'),
    AGENTIC_OS_CLAUDE_SESSIONS: inside(root, 'home', 'claude-sessions'), CODEX_HOME: inside(root, 'home', 'codex'), AGENTIC_OS_WORKTREES: inside(root, 'worktrees'), AGENTIC_OS_ATTACHMENTS: inside(root, 'attachments'),
  };
  for (const dir of [data, home, indexes, ...Object.values(env)]) fs.mkdirSync(dir, { recursive: true });

  // the projects: small real repositories with a little history
  const repos = PROJECTS.map((p) => {
    const dir = inside(root, 'projects', p.slug);
    fs.mkdirSync(dir, { recursive: true });
    writeFiles(root, dir, p.files);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'First version');
    for (const h of p.history) { writeFiles(root, dir, h.files); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', h.message); }
    return { ...p, dir };
  });

  // the starter vault, with a note per project and a decision, written through the vault service (its history is in data/)
  const historyDir = inside(root, 'data', 'vault-history');
  createStarterVault(vault, { historyDir, who: VAULT_WHO.app('sample-seed') });
  const vs = new VaultService(vault, { historyDir, layout: STARTER_LAYOUT });
  const who = VAULT_WHO.app('sample-seed');
  const notes: Array<{ path: string; content: string }> = [
    ...repos.map((p) => ({ path: `Projects/${p.name}.md`, content: `---\ntype: project\n---\n# ${p.name}\n\n${p.description}\n\nPath: ${p.dir}\n\n## Where it stands\n\n- ${p.history.length ? p.history[p.history.length - 1]!.message : 'First chapters drafted'}.\n` })),
    { path: 'Decisions/Lantern Decisions.md', content: '# Lantern decisions\n\n- 2026-11-02: plain HTML and CSS, no framework, so any member can edit a page. (Decided by the club.)\n' },
    { path: 'Timeline/2026-11.md', content: '# November 2026\n\n- 2026-11-03: Tidepool 0.2.0 reads tables with blank lines.\n- 2026-11-06: Lantern’s reading list went up.\n' },
  ];
  for (const n of notes) {
    const r = vs.write(who, { path: n.path, content: n.content, baseHash: null, why: 'Sample setup', makeParents: true });
    if (!r.ok) throw Object.assign(new Error(`The sample vault could not be written (${n.path}: ${r.message}).`), { code: 'UNAVAILABLE' });
  }

  // data/config.json: the vault, its layout and every folder the app writes, inside the sample
  fs.writeFileSync(inside(root, 'data', 'config.json'), `${JSON.stringify({ configVersion: CONFIG_VERSION, vaultPath: vault, vault: { layout: STARTER_LAYOUT }, teams: { worktreeRoot: env.AGENTIC_OS_WORKTREES }, attachments: { root: env.AGENTIC_OS_ATTACHMENTS }, providers: { allowManagedSessions: true } }, null, 2)}\n`);

  // the app's own services write the projects, the team, the to-dos, the notes and the usage, so each store is as the app keeps it
  const manifest = await withEnv(env, async () => {
    const { loadConfig } = await import('../config.js');
    const { createContext } = await import('../app.js');
    const config = loadConfig({ repoRoot: root, dataDir: data, indexesDir: indexes, vaultPath: vault, roots: [root], teams: { worktreeRoot: env.AGENTIC_OS_WORKTREES }, attachments: { root: env.AGENTIC_OS_ATTACHMENTS },
      providers: { claudeBinary: 'sample-no-cli-claude', codexBinary: 'sample-no-cli-codex', antigravityBinary: 'sample-no-cli-agy', grokBinary: 'sample-no-cli-grok', cursorBinary: 'sample-no-cli-cursor', hermesBinary: 'sample-no-cli-hermes', allowManagedSessions: true },
      local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_SAMPLE_NO_KEY', configured: false } } as Parameters<typeof loadConfig>[0]);
    // the application stays this checkout (never written): a project inside the app's own folder would be refused as a work location
    const ctx = createContext(config, { seedReal: false, discoverVault: false });
    try {
      const at = nowIso();
      const projects: Project[] = repos.map((p) => ({ id: `proj_sample_${p.slug.replace(/-/g, '_')}`, name: p.name, kind: p.kind, description: p.description, rootPath: p.dir, repo: identifyRepo(p.dir, true), vaultNotePath: `Projects/${p.name}.md`, tags: ['sample'], archived: false, createdAt: at, updatedAt: at }));
      ctx.store.mutate((s) => {
        s.projects.push(...projects);
        // a sample is a set-up install: the first-run setup does not show on it
        s.preferences.setup = { outcome: 'finished', at };
      });
      for (const p of projects) ctx.store.appendEvent({ type: 'project.created', entityType: 'project', entityId: p.id, projectId: p.id, actor: { kind: 'user', name: 'user' }, summary: `Project created: ${p.name}` });
      const [lantern, tidepool, fieldNotes] = projects as [Project, Project, Project];

      // the team: three managed agents, made and not started, and a team around them
      const managed = ctx.agents.managed;
      if (!managed) throw Object.assign(new Error('Agents are off in this version, so the sample team can’t be made.'), { code: 'UNAVAILABLE' });
      const members = [
        { provider: 'claude' as const, title: 'Builder', handle: 'ember', role: 'edit', policy: 'workspace' as const, model: 'claude-sample' },
        { provider: 'codex' as const, title: 'Reviewer', handle: 'quill', role: 'review', policy: 'review' as const, model: 'gpt-sample' },
        { provider: 'claude' as const, title: 'Tester', handle: 'atlas', role: 'test', policy: 'review' as const, model: 'claude-sample' },
      ];
      const sessions = members.map((m) => managed.create({ provider: m.provider, title: `${m.title} · Lantern`, projectId: lantern.id, idempotencyKey: `sample-${m.handle}`, config: { model: m.model, policy: m.policy, trustRuntime: true } }));
      const snapshot = ctx.rooms.teams.create({ idempotencyKey: 'sample-team', name: 'Lantern crew', objective: 'Add an events page to the Lantern website, reviewed and tested before it goes up.', projectId: lantern.id, participants: sessions.map((s, i) => ({ sessionId: s.id, handle: members[i]!.handle, role: members[i]!.title })) });
      ctx.rooms.teams.addDecision(snapshot.team.id, { key: 'sample-decision', text: 'Keep every page plain HTML and CSS.' });

      // to-dos and notes
      ctx.notes.createList(listCreateSchema.parse({ title: 'This week', items: [{ text: 'Send the meeting reminder', done: true }, { text: 'Pick next month’s book' }, { text: 'Check the tide table for Saturday' }] }));
      ctx.notes.createList(listCreateSchema.parse({ title: 'Lantern launch', projectId: lantern.id, items: [{ text: 'Write the events page copy' }, { text: 'Ask the club for photos', done: true }] }));
      ctx.notes.createNote(noteCreateSchema.parse({ title: 'Ideas for Tidepool', body: 'Print the windows as a calendar.\nWarn when a low tide falls before sunrise.', tags: ['ideas'], projectId: tidepool.id, pinned: true }));
      ctx.notes.createNote(noteCreateSchema.parse({ title: 'Summer chapter outline', body: 'Cliffs in June, the estuary in August, a page on gulls.', tags: ['writing'], projectId: fieldNotes.id }));

      // usage readings: two tools' five-hour and weekly windows over the last six hours
      for (let h = 12; h >= 0; h--) {
        const t = now - h * 30 * MIN, iso = new Date(t).toISOString(), reset = new Date(now + 2 * 60 * MIN).toISOString(), week = new Date(now + 3 * 24 * 60 * MIN).toISOString();
        const usage: ProviderUsage[] = [
          { provider: 'claude', state: 'observed', source: 'Sample data', observedAt: iso, scope: 'Sample account', notes: [], windows: [{ name: 'Five-hour', kind: 'five-hour', usedPercent: 8 + (12 - h) * 4, resetsAt: reset }, { name: 'Weekly', kind: 'weekly', usedPercent: 31 + (12 - h), resetsAt: week }] },
          { provider: 'codex', state: 'observed', source: 'Sample data', observedAt: iso, scope: 'Sample account', notes: [], windows: [{ name: 'Five-hour', kind: 'five-hour', usedPercent: 5 + (12 - h) * 2, resetsAt: reset }, { name: 'Weekly', kind: 'weekly', usedPercent: 12 + Math.floor((12 - h) / 2), resetsAt: week }] },
        ];
        ctx.usageHistory?.record(usage, t);
      }

      // observed sessions, as their tools write them, with their files' times set to match
      const observed: SampleManifest['sessions'] = [];
      const claude = (project: Project, title: string, state: SampleManifest['sessions'][number]['state'], ago: number, turns: Parameters<typeof claudeTranscript>[3]) => {
        const id = randomUUID(), dir = inside(root, 'home', 'claude-projects', project.rootPath!.replace(/[^A-Za-z0-9]/g, '-')), file = inside(dir, `${id}.jsonl`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, claudeTranscript(project.rootPath!, id, now - ago, turns));
        fs.utimesSync(file, new Date(now - ago), new Date(now - ago));
        observed.push({ provider: 'claude', id, project: project.id, state, title });
      };
      const codex = (project: Project, title: string, state: SampleManifest['sessions'][number]['state'], ago: number, records: Parameters<typeof codexRollout>[3]) => {
        const id = randomUUID(), d = new Date(now - ago), day = [String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')];
        const dir = inside(env.AGENTIC_OS_CODEX_SESSIONS, ...day), file = inside(dir, `rollout-${d.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, codexRollout(project.rootPath!, id, now - ago, records));
        fs.utimesSync(file, d, d);
        observed.push({ provider: 'codex', id, project: project.id, state, title });
      };
      codex(tidepool, 'Add a --days option', 'working', 1 * MIN, [userMsg('Add a --days option so the plan can cover more than a week.'), event('task_started'), { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Reading the CLI entry point first.' }] } }, { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_sample_1', arguments: JSON.stringify({ command: ['cat', 'src/cli.js'] }) } }]);
      codex(lantern, 'Compress the header image', 'waiting', 6 * MIN, [userMsg('Compress the header image and update the page to use it.'), event('task_started'), agentMsg('I need to run an image tool that is not in the project. May I?'), event('exec_approval_request', { call_id: 'call_sample_2', command: ['npx', 'image-squeeze', 'header.png'] })]);
      claude(tidepool, 'Choose a date format', 'waiting', 25 * MIN, [{ role: 'user', text: 'Print each low-tide window with its date.' }, { role: 'assistant', text: 'Before I change the output: which date format should it use?', ask: 'Use day-month-year (10-11-2026) for the dates?' }]);
      claude(lantern, 'Add a dark mode toggle', 'finished', 3 * 60 * MIN, [{ role: 'user', text: 'Add a dark mode toggle to the header.' }, { role: 'assistant', text: 'Done: a toggle in the header switches a dark class on the page and remembers the choice. The styles are in styles.css.' }]);
      codex(lantern, 'Fix the broken reading list link', 'failed', 26 * 60 * MIN, [userMsg('The reading list link in the header is broken. Fix it.'), event('task_started'), event('error', { message: 'The connection to the model was lost before the reply finished.' }), event('turn_aborted', { reason: 'error' })]);
      claude(fieldNotes, 'Tighten the spring chapter', 'finished', 2 * 24 * 60 * MIN, [{ role: 'user', text: 'Tighten the spring chapter to about 200 words.' }, { role: 'assistant', text: 'Trimmed it to 196 words and kept the line about the first terns.' }]);

      return {
        root, data, vault, indexes, env, createdAt: new Date(now).toISOString(),
        projects: projects.map((p) => ({ id: p.id, name: p.name, path: p.rootPath! })),
        team: { id: snapshot.team.id, name: snapshot.team.name, members: members.map((m) => m.handle) },
        sessions: observed,
      } satisfies SampleManifest;
    } finally {
      await closeContext(ctx);
    }
  });
  fs.writeFileSync(inside(root, 'sample.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The sample's manifest, read back from a folder seedSample wrote. */
export function readSample(folder: string): SampleManifest {
  const file = path.join(path.resolve(folder), 'sample.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error(`${folder} holds no sample.json: write a sample there first (node scripts/seed-sample.mjs <empty folder>).`), { code: 'NOT_FOUND' });
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SampleManifest;
}
