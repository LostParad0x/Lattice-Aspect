import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fakeShim, testApp, tmpDir } from './helpers.js';
import { AgentService } from '../agents/service.js';
import type { AgentProvider } from '../../shared/types.js';

/**
 * The writer check of a resumed send (package G, item 1). It used to start `claude agents --json --all` for every
 * runtime's resumed send and read the answer only for Claude, so a Codex, Antigravity, Grok, Cursor or Local send waited
 * for a Claude start it did not use. Now only a Claude session's check starts it. The real `claude` is never started: a
 * node script stands in for it through the same off-thread path, and writes one line to `starts` each time it is started.
 */
const root = tmpDir('aos-writer-check-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const starts = path.join(root, 'starts'), live = path.join(root, 'live');
const STAND_IN = `
const fs = require('fs');
setTimeout(() => process.exit(3), 20000);
fs.appendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(' ') + '\\n');
const answer = fs.existsSync(${JSON.stringify(live)}) ? fs.readFileSync(${JSON.stringify(live)}, 'utf8') : '[]';
if (answer === 'fail') { console.error('Not signed in'); process.exit(2); }
process.stdout.write(answer + '\\n', () => process.exit(0));
`;
const shim = fakeShim(path.join(root, 'bin'), 'claude', STAND_IN);
const dirs = { claudeProjects: path.join(root, 'claude', 'projects'), codexSessions: path.join(root, 'codex', 'sessions') };
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
const cwd = path.join(root, 'work');
fs.mkdirSync(cwd, { recursive: true });

let shared: ReturnType<typeof testApp>['ctx'] | undefined;
function service(): AgentService {
  const ctx = (shared ??= testApp().ctx);
  return new AgentService({ config: { ...ctx.config, providers: { ...ctx.config.providers, claudeBinary: shim } }, store: ctx.store, providers: ctx.providers }, dirs);
}
const started = () => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').split('\n').filter(Boolean) : []);
const answerLive = (sessions: string[] | 'fail') => fs.writeFileSync(live, sessions === 'fail' ? 'fail' : JSON.stringify(sessions.map((sessionId) => ({ sessionId, name: 'elsewhere', cwd, status: 'busy', kind: 'interactive', pid: 4242 }))));
/** A rollout whose last turn has not ended, which the transcript check reads (and refuses) for every runtime but Claude. */
function openRollout(native: string): void {
  const dir = path.join(dirs.codexSessions, '2026', '11', '13');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-11-13T00-00-00-${native}.jsonl`), [{ type: 'session_meta', payload: { id: native, cwd } }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'open' } }].map((v) => JSON.stringify(v)).join('\n') + '\n');
}

const OTHERS: AgentProvider[] = ['codex', 'antigravity', 'grok', 'cursor', 'local'];

describe('the writer check of a resumed send starts Claude only for a Claude session', () => {
  it.each(OTHERS)('%s: its resumed send starts no claude process, whatever Claude would answer', async (provider) => {
    const agents = service(), native = randomUUID(), before = started().length;
    // Claude unreachable, and Claude holding this very id: neither was ever a reason to refuse another runtime's send
    answerLive('fail');
    await expect(agents.checkManagedWriter(cwd, native, provider, false)).resolves.toBeUndefined();
    answerLive([native]);
    await expect(agents.checkManagedWriter(cwd, native, provider, false)).resolves.toBeUndefined();
    expect(started().length).toBe(before);
  });

  it.each(OTHERS)('%s: the checks that read other evidence still refuse, and still start no claude process', async (provider) => {
    const agents = service(), native = randomUUID(), before = started().length;
    answerLive([]);
    openRollout(native);
    await expect(agents.checkManagedWriter(cwd, native, provider, false)).rejects.toMatchObject({ code: 'CONFLICT', message: 'Native history reports an open turn. Reconcile ownership before continuing.' });
    expect(started().length).toBe(before);
  });

  it('a new conversation of any runtime (no native id yet) starts no claude process', async () => {
    const agents = service(), before = started().length;
    for (const provider of ['claude', ...OTHERS] as AgentProvider[]) await expect(agents.checkManagedWriter(cwd, undefined, provider, false)).resolves.toBeUndefined();
    expect(started().length).toBe(before);
  });

  it('Claude: each check asks the CLI afresh, and refuses as before when the session is open elsewhere or the CLI cannot answer', async () => {
    const agents = service(), native = randomUUID(), before = started().length;
    answerLive([]);
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false)).resolves.toBeUndefined();
    expect(started().slice(before)).toEqual(['agents --json --all']);
    answerLive([native.toUpperCase()]);
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false)).rejects.toMatchObject({ code: 'CONFLICT', message: 'The native session is open in another runtime. Managed continuation refused.' });
    answerLive('fail');
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Claude writer ownership cannot be checked. No continuation was sent.' });
    expect(started().length).toBe(before + 3);
  });

  it('Claude: the list naming the app’s own runtime of the session is no other runtime holding it; any other process still refuses', async () => {
    // since the checks run beside the runtime's start (and for a runtime started ahead of a send), Claude's list can name
    // the runtime this very send started: its process, read after the list came back, is left out; nothing else is
    const agents = service(), native = randomUUID();
    answerLive([native]);
    let asked = 0;
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false, undefined, () => { asked++; return [4242]; })).resolves.toBeUndefined();
    expect(asked).toBe(1);
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false, undefined, () => [7])).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false, undefined, () => [])).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(agents.checkManagedWriter(cwd, native, 'claude', false)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
