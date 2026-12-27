import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveVoiceWorker, WorkerError, auditSummary, workerEnv, type WorkerJobs, type WorkerPaths } from '../voice/live-worker.js';

/** The voice worker adapter (2026-11-02) against a stand-in of the headless interface: no Codex, no network. */
const FAKE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-live-worker.mjs');
const dirs: string[] = [];
const workers: LiveVoiceWorker[] = [];

function setup(mode: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-live-worker-'));
  dirs.push(dir);
  const log = path.join(dir, 'log.jsonl');
  const paths: WorkerPaths = { python: process.execPath, script: FAKE, codex: 'C:/codex/codex.exe', args: [] };
  const env = { ...process.env, OPENAI_API_KEY: 'sk-test-not-real', CODEX_API_KEY: 'sk-test-not-real', ...extraEnv };
  const fake = { FAKE_LIVE_MODE: mode, FAKE_LIVE_LOG: log };
  return { paths, env, fake, log, read: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

function make(paths: WorkerPaths, opts: ConstructorParameters<typeof LiveVoiceWorker>[1]) {
  const w = new LiveVoiceWorker(paths, opts);
  workers.push(w);
  return w;
}


afterEach(async () => {
  await Promise.allSettled(workers.splice(0).map((w) => w.stop()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('voice worker adapter', () => {
  it('gives the worker an explicit environment with no API keys, the Codex binary and headless mode', () => {
    const env = workerEnv({ PATH: 'p', OPENAI_API_KEY: 'sk-x', CODEX_API_KEY: 'sk-y', SECRET_TOKEN: 't', LOCALAPPDATA: 'L' }, { python: 'py', script: 's', codex: 'C:/c/codex.exe', hermesHome: 'H' });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env).toMatchObject({ PATH: 'p', LOCALAPPDATA: 'L', TALK_CODEX_BINARY: 'C:/c/codex.exe', TALK_DESKTOP_HEADLESS_CLIENT_ONLY: '1', HERMES_HOME: 'H', PYTHONUTF8: '1' });
  });

  it('starts a session, interrupts the turn and shuts the worker down', async () => {
    const s = setup('ok');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    const session = await w.start({ offer: 'v=0\r\noffer', voice: 'cove' });
    expect(session.answer).toContain('answer');
    expect(session.threadId).toMatch(/^thread-/);
    expect(await w.interrupt('turn-1')).toBe(true);
    await w.stop();
    expect(w.alive).toBe(false);
    const log = s.read();
    expect(log[0].env).toMatchObject({ openai: false, codexKey: false, binary: 'C:/codex/codex.exe', headless: '1' });
    expect(log.filter((e) => e.event === 'request').map((e) => e.method)).toEqual(['plugin/status', 'plugin/realtime/start', 'plugin/realtime/interrupt', 'plugin/status', 'plugin/shutdown']);
  });

  it('reads the hidden thread counts before shutdown, and counts anything but conversation as a tool call', async () => {
    const s = setup('ok');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    await w.start({ offer: 'v=0\r\noffer', voice: 'cove' });
    await w.stop();
    expect(w.audit).toEqual({ items: { agentMessage: 2 }, declined: 1, mcp: {} });
    expect(auditSummary(w.audit!)).toEqual({ tools: 0, text: 'Hidden voice thread: 0 tool calls, 1 refused request, 0 MCP notices.' });
    const t = setup('ok', {});
    const w2 = make(t.paths, { env: t.env, extraEnv: { ...t.fake, FAKE_LIVE_TOOLS: '2' } });
    await w2.start({ offer: 'v=0\r\noffer', voice: 'cove' });
    await w2.stop();
    expect(auditSummary(w2.audit!).tools).toBe(2);
  });

  it('recycles the worker once after a refused sign-in, then succeeds', async () => {
    const s = setup('auth-once');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    const session = await w.start({ offer: 'v=0', voice: 'cove' });
    expect(session.threadId).toBeTruthy();
    const spawns = s.read().filter((e) => e.event === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[0].pid).not.toBe(spawns[1].pid);
  });

  it('a sign-in refused twice fails with the fixed message and never falls back', async () => {
    const s = setup('auth-always');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    await expect(w.start({ offer: 'v=0', voice: 'cove' })).rejects.toMatchObject({ category: 'auth', message: expect.stringMatching(/Codex sign-in was refused/) });
    expect(s.read().filter((e) => e.event === 'spawn')).toHaveLength(2);
  });

  it('a used-up plan is reported as such, without a retry', async () => {
    const s = setup('quota');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    await expect(w.start({ offer: 'v=0', voice: 'cove' })).rejects.toMatchObject({ category: 'quota' });
    expect(s.read().filter((e) => e.event === 'spawn')).toHaveLength(1);
  });

  it('a start that never answers times out and leaves nothing running', async () => {
    const s = setup('hang');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake, startMs: 400, exitMs: 2000 });
    await expect(w.start({ offer: 'v=0', voice: 'cove' })).rejects.toBeInstanceOf(WorkerError);
    await w.stop();
    expect(w.alive).toBe(false);
  });

  it('a worker that dies mid-start rejects the start and reports the exit', async () => {
    const s = setup('crash');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    let exited = false;
    w.onExit = () => { exited = true; };
    await expect(w.start({ offer: 'v=0', voice: 'cove' })).rejects.toMatchObject({ category: 'worker' });
    expect(exited).toBe(true);
  });

  it('owns the worker in a job before the first request and ends only its exact members', async () => {
    const s = setup('ok');
    const calls: string[] = [];
    const jobs: WorkerJobs = {
      own: async (key, pid) => { calls.push(`own:${pid}`); expect(s.read().filter((e) => e.event === 'request')).toHaveLength(0); return { pid }; },
      members: async () => ({ attached: true, members: [{ pid: 4242, createdAt: '1', executable: 'C:/codex/codex.exe', role: 'other', state: 'running' }] }),
      end: async (_k, m) => { calls.push(`end:${m.pid}`); return 'gone'; },
      detach: () => { calls.push('detach'); },
    };
    const w = make(s.paths, { env: s.env, extraEnv: s.fake, jobs });
    await w.start({ offer: 'v=0', voice: 'cove' });
    await w.stop();
    expect(calls[0]).toBe(`own:${w.pid}`);
    expect(calls.slice(1)).toEqual(['end:4242', 'detach']);
  });
});

describe('voice worker adapter: the interpreter', () => {
  it('asks the worker to interpret, with the model and effort, and returns its answer', async () => {
    const s = setup('ok');
    const w = make(s.paths, { env: s.env, extraEnv: s.fake });
    await w.start({ offer: 'v=0\r\noffer', voice: 'cove' });
    const out = await w.interpret('um open a canvas', 'guide', { model: 'gpt-5.6-luna', effort: 'minimal' });
    expect(out).toEqual({ text: '{"action":"open_panel","args":{"panel":"canvas"}}', ms: 12 });
    await w.stop();
    const reqs = s.read().filter((e) => e.event === 'request' && e.method === 'plugin/interpret');
    // one turn, the owner's words: no "Reply with: ready" preparation is asked for (2026-11-13)
    expect(reqs).toHaveLength(1);
    expect(reqs[0].params).toMatchObject({ text: 'um open a canvas', model: 'gpt-5.6-luna', effort: 'minimal' });
    expect(reqs[0].params.prepare).toBeUndefined();
  });
});
