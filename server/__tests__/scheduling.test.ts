import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fakeShim, testApp, tmpDir, waitFor } from './helpers.js';
import { AgentService } from '../agents/service.js';
import { TurnRunner, laneOf } from '../agents/runner.js';
import type { AppContext } from '../app.js';

/**
 * Admission and writers in the turn runner, against a stand-in Claude CLI: work Agentic OS owns and deliveries into
 * other sessions take separate slots; interactive sends never jump the queue; one Agentic OS writer per repository,
 * however its folder is spelled; and other agents seen writing there make Agentic OS ask before adding a writer.
 */

const FAKE_CLAUDE = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
const flag = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
if (argv[0] === '--version') { console.log('9.9.9 (Fake Claude)'); process.exit(0); }
if (argv[0] === 'agents') { console.log('[]'); process.exit(0); }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const id = crypto.randomUUID();
  if (flag('--tools') === 'SendMessage') {
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'SendMessage', input: { to: (/^to: (.*)$/m.exec(input) || [])[1], message: input.slice(input.indexOf('<<<AGENTIC-OS-MESSAGE-BEGIN>>>\n') + '<<<AGENTIC-OS-MESSAGE-BEGIN>>>\n'.length, input.lastIndexOf('\n<<<AGENTIC-OS-MESSAGE-END>>>')) } }] } }));
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: JSON.stringify({ success: true, message: 'queued there' }) }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: id }));
    return;
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }));
  const ms = Number((/SLEEP(\d+)/.exec(input) || [])[1] || 0);
  setTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: id })), ms);
});
`;

describe('scheduling and writers', () => {
  let ctx: AppContext;
  let repo = '';
  let dirs: { claudeProjects: string; codexSessions: string; claudeApp: string; claudeSessions: string };
  const runner = () => ctx.providers.runner;
  const done = (id: string) => waitFor(() => (runner().get(id)?.state !== 'running' ? runner().get(id) : undefined));

  beforeAll(() => {
    const base = tmpDir('aos-sched-');
    dirs = { claudeProjects: path.join(base, 'claude-projects'), codexSessions: path.join(base, 'codex', 'sessions'), claudeApp: path.join(base, 'claude-app'), claudeSessions: path.join(base, 'claude-sessions') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
    const made = testApp();
    ctx = made.ctx;
    ctx.config.providers.claudeBinary = fakeShim(path.join(base, 'bin'), 'claude', FAKE_CLAUDE);
  });

  it('puts deliveries and owned work in separate lanes, so a relay is not held behind long turns', async () => {
    expect(laneOf({ kind: 'queue' })).toBe('delivery');
    expect(laneOf({ kind: 'continue' })).toBe('owned');
    runner().owned.setLimit(1);
    try {
      const long = runner().start({ provider: 'claude', kind: 'new', cwd: repo, message: 'SLEEP1500 work', permission: 'read-only' });
      expect(() => runner().start({ provider: 'claude', kind: 'new', cwd: repo, message: 'more', permission: 'read-only' })).toThrow(/Several agent turns are already running/);
      const relay = runner().start({ provider: 'claude', kind: 'queue', targetSessionId: 'dddddddd-0000-4000-8000-000000000004', cwd: repo, message: 'hello', permission: 'read-only', relayTo: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-sched1' });
      expect((await done(relay.id))!.transport).toMatchObject({ outcome: 'acknowledged' });
      await done(long.id);
      expect(runner().owned.snapshot().held).toBe(0);
      expect(runner().deliveries.snapshot().held).toBe(0);
    } finally {
      runner().owned.setLimit(4);
    }
  });

  it('refuses an interactive send rather than letting it overtake a confirmed delivery that is waiting', async () => {
    runner().deliveries.setLimit(1);
    const held = await runner().acquireSlot({ kind: 'queue', projectId: 'p1' });
    const waiting = runner().acquireSlot({ kind: 'queue', projectId: 'p2' });
    try {
      expect(() => runner().start({ provider: 'claude', kind: 'queue', targetSessionId: 'dddddddd-0000-4000-8000-000000000004', cwd: repo, message: 'jump', permission: 'read-only', relayTo: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-sched1' })).toThrow(/1 confirmed delivery is already waiting/);
    } finally {
      held();
      (await waiting)();
      runner().deliveries.setLimit(2);
    }
  });

  it('runs one Lattice Aspect writer per repository, however its folder is spelled, and lets readers in', async () => {
    const writer = runner().start({ provider: 'claude', kind: 'new', cwd: repo, message: 'SLEEP1500 edit', permission: 'edits' });
    expect(runner().writerFor(path.join(repo, 'sub'))?.id).toBe(writer.id);
    expect(() => runner().start({ provider: 'claude', kind: 'new', cwd: path.join(repo, 'sub'), message: 'edit too', permission: 'auto' })).toThrow(/one writer per repository.*does not lock agents started elsewhere/);
    expect(() => runner().start({ provider: 'claude', kind: 'new', cwd: repo.toUpperCase(), message: 'edit again', permission: 'edits' })).toThrow(/one writer per repository/);
    const reader = runner().start({ provider: 'claude', kind: 'new', cwd: repo, message: 'read', permission: 'read-only' });
    await done(reader.id);
    await done(writer.id);
    expect(runner().writerFor(repo)).toBeUndefined();
    const next = runner().start({ provider: 'claude', kind: 'new', cwd: repo, message: 'edit now', permission: 'edits' });
    await done(next.id);
    expect(TurnRunner.repositoryKey(path.join(repo, 'sub'))).toBe(TurnRunner.repositoryKey(repo));
  });

  it('asks before adding a writer where another agent was seen changing files, and goes ahead when told to', async () => {
    const pid = 'proj_sched';
    ctx.store.mutate((s) => s.projects.push({ id: pid, name: 'Sched', kind: 'code', description: '', rootPath: repo, tags: [], archived: false, createdAt: 'x', updatedAt: 'x' }));
    // another agent, started elsewhere, edited a file in this repository a few minutes ago
    const other = 'eeeeeeee-0000-4000-8000-000000000005';
    const d = path.join(dirs.claudeProjects, 'elsewhere');
    fs.mkdirSync(d, { recursive: true });
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    fs.writeFileSync(path.join(d, `${other}.jsonl`), [{ type: 'custom-title', customTitle: 'Other agent' }, { type: 'user', cwd: repo, entrypoint: 'cli', timestamp: at, message: { role: 'user', content: 'Refactor' } }, { type: 'assistant', cwd: repo, timestamp: at, message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'w1', name: 'Edit', input: { file_path: path.join(repo, 'a.ts') } }] } }, { type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'ok' }] } }].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const svc = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
    await expect(svc.startNew({ provider: 'claude', projectId: pid, text: 'Change things', permission: 'edits', confirmed: true })).rejects.toMatchObject({ code: 'EXTERNAL_WRITERS', issues: [expect.stringMatching(/^Other agent \(Claude, edited files \d+ min ago\)$/)] });
    // read-only never asks
    const ro = await svc.startNew({ provider: 'claude', projectId: pid, text: 'Look only', permission: 'read-only' });
    await done(ro.id);
    const t = await svc.startNew({ provider: 'claude', projectId: pid, text: 'Change things anyway', permission: 'edits', confirmed: true, allowExternalWriters: true });
    await done(t.id);
    expect(runner().get(t.id)?.state).toBe('done');
  });
});
