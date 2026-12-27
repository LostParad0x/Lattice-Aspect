import { describe, it, expect, beforeAll, vi } from 'vitest';
// Legacy stop is injected; disposable SLOW children exit on their own timer. No host termination.
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => undefined }));
import fs from 'node:fs';
import path from 'node:path';
import { call, fakeShim, ownerAct, testApp, tmpDir, waitFor } from './helpers.js';
import { appOrgDir, appRecord, cliId, localId, SENSITIVE_MARKERS, writeAppRecord } from './app-fixture.js';
import { CODEX_MARKERS, threadId, writeCodexIndex } from './codex-fixture.js';
import { FAKE_DAEMON } from './fake-daemon.js';
import { AgentService, type ClaudeLiveSession } from '../agents/service.js';
import { factsFor, parseLines, readLines, readWindowBefore } from '../agents/transcripts.js';
import { redactSecrets } from '../agents/redact.js';
import { CLAUDE_READ_ONLY, claudeArgs, claudeRelayArgs, codexArgs, relayPermissionMode } from '../agents/runner.js';
import { RELAY_NAME, RELAY_NOTE, relayMessage, relayedText } from '../agents/relay-note.js';
import type { AppContext } from '../app.js';
import { agentMessageSchema, agentNewSchema } from '../../shared/schemas.js';
import { codexPermissionsLabel, effortLabel, modelLabel } from '../../shared/models.js';

/**
 * The provider CLIs are replaced by small node scripts behind npm-style .cmd shims. They speak the same
 * stream formats and write transcripts into temp folders, so nothing here touches real sessions or usage.
 */
const FAKE_CLAUDE = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
const flag = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
if (argv[0] === '--version') { console.log('9.9.9 (Fake Claude)'); process.exit(0); }
if (argv[0] === 'agents') { console.log('[]'); process.exit(0); }
if (!argv.includes('-p')) { console.error('unsupported'); process.exit(2); }
if (flag('--tools') === 'SendMessage') {
  // the relay: deliver into the live session that owns the address, as Claude Code's SendMessage would
  let relayed = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (relayed += d));
  process.stdin.on('end', () => {
    const to = (/^to: (.*)$/m.exec(relayed) || [])[1] || '';
    const summary = (/^summary: (.*)$/m.exec(relayed) || [])[1] || '';
    const message = relayed.slice(relayed.indexOf('<<<AGENTIC-OS-MESSAGE-BEGIN>>>\n') + '<<<AGENTIC-OS-MESSAGE-BEGIN>>>\n'.length, relayed.lastIndexOf('\n<<<AGENTIC-OS-MESSAGE-END>>>'));
    const sent = message.replace('RELAY_ALTER', 'altered');
    const id = crypto.randomUUID();
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, permissionMode: 'default' }));
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_relay', name: 'SendMessage', input: { to, summary, message: sent } }] } }));
    let ok = false;
    const reg = process.env.AGENTIC_OS_CLAUDE_SESSIONS;
    for (const f of (reg && fs.existsSync(reg) ? fs.readdirSync(reg) : []).filter((n) => /^\d+\.json$/.test(n))) {
      const j = JSON.parse(fs.readFileSync(path.join(reg, f), 'utf8'));
      if ('uds:' + j.messagingSocketPath !== to) continue;
      for (const d of fs.readdirSync(process.env.AGENTIC_OS_CLAUDE_PROJECTS)) {
        const t = path.join(process.env.AGENTIC_OS_CLAUDE_PROJECTS, d, j.sessionId + '.jsonl');
        if (!fs.existsSync(t)) continue;
        fs.appendFileSync(t, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), isMeta: true, origin: { kind: 'peer', from: to, name: 'Agentic OS', fromMode: 'bypass', body: sent }, message: { role: 'user', content: 'Another Claude session sent a message:\n<cross-session-message from-name="Lattice Aspect">\n' + sent + '\n</cross-session-message>' } }) + '\n');
        fs.appendFileSync(t, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Received in the app conversation.' }] } }) + '\n');
        ok = true;
      }
    }
    const result = ok ? { success: true, message: '"' + summary + '" -> ' + to + '; queued there' } : { success: false, message: 'No running session has registered an inbox at ' + to };
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_relay', content: JSON.stringify(result) }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: id, total_cost_usd: 0.0135 }));
  });
  return;
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const i = argv.indexOf('--resume');
  const target = i >= 0 ? argv[i + 1] : undefined;
  const fork = argv.includes('--fork-session');
  const id = target && !fork ? target : crypto.randomUUID();
  const mode = argv[argv.indexOf('--permission-mode') + 1];
  const root = process.env.AGENTIC_OS_CLAUDE_PROJECTS;
  const dir = path.join(root, process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  if (fork && target) {
    for (const d of fs.readdirSync(root)) { const src = path.join(root, d, target + '.jsonl'); if (fs.existsSync(src)) { fs.copyFileSync(src, file); break; } }
  }
  const rec = (o) => fs.appendFileSync(file, JSON.stringify(o) + '\n');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: id, permissionMode: mode }));
  rec({ type: 'user', cwd: process.cwd(), entrypoint: 'sdk-cli', timestamp: new Date().toISOString(), message: { role: 'user', content: input } });
  const finish = () => {
    if (input.includes('FAIL')) { console.error('fake failure requested'); process.exit(1); }
    const reply = 'Echo (' + mode + '): ' + input.slice(0, 40);
    rec({ type: 'assistant', effort: flag('--effort'), cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: 'assistant', model: flag('--model') || 'fake-model', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'README.md' } }] } });
    rec({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'api_key=abcdefghijkl1234 readme' }] } });
    rec({ type: 'assistant', effort: flag('--effort'), timestamp: new Date().toISOString(), message: { role: 'assistant', model: flag('--model') || 'fake-model', content: [{ type: 'text', text: reply }] } });
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: id, total_cost_usd: 0.0123 }));
  };
  if (input.includes('SLOW')) setTimeout(finish, 5000); else finish();
});
`;

const FAKE_CODEX = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const argv = process.argv.slice(2);
const flag = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
if (argv[0] === '--version') { console.log('codex-cli 9.9.9'); process.exit(0); }
if (argv[0] === 'queue') {
  fs.writeFileSync(path.join(process.env.AGENTIC_OS_CODEX_SESSIONS, 'fixture-last-queue.json'), JSON.stringify({ id: flag('--thread'), text: flag('--message') }));
  console.log('Queued message for thread ' + flag('--thread'));
  process.exit(0);
}
${FAKE_DAEMON}
if (argv[0] === 'app-server' && argv[1] === 'proxy') { fakeDaemon(); return; }
if (argv[0] !== 'exec') { console.error('unsupported'); process.exit(2); }
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const resume = argv[1] === 'resume';
  const id = resume ? argv[argv.lastIndexOf('-') - 1] : crypto.randomUUID();
  const dir = path.join(process.env.AGENTIC_OS_CODEX_SESSIONS, '2026', '10', '02');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-10-02T00-00-00-' + id + '.jsonl');
  const rec = (o) => fs.appendFileSync(file, JSON.stringify(Object.assign({ timestamp: new Date().toISOString() }, o)) + '\n');
  if (!resume) rec({ type: 'session_meta', payload: { id: id, cwd: process.cwd(), originator: 'codex_exec', thread_source: 'user' } });
  const effortArg = argv.find((a) => a.indexOf('model_reasoning_effort=') === 0);
  rec({ type: 'turn_context', payload: { cwd: process.cwd(), model: flag('-m') || 'fake-codex', effort: effortArg ? effortArg.split('=')[1].replace(/"/g, '') : 'medium' } });
  rec({ type: 'event_msg', payload: { type: 'task_started' } });
  rec({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }, { type: 'input_text', text: input }] } });
  const reply = 'Codex echo: ' + input.slice(0, 40);
  rec({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] } });
  rec({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: reply } });
  console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
  const o = argv.indexOf('-o');
  if (o >= 0) fs.writeFileSync(argv[o + 1], reply);
});
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('agent transcripts', () => {
  it('turns Claude records into text, tool call, tool result, thinking and status events', () => {
    const dir = tmpDir('aos-tx-');
    const file = path.join(dir, 's.jsonl');
    const lines = [
      { type: 'custom-title', customTitle: 'Refactor the parser' },
      { type: 'user', cwd: 'C:\\work', entrypoint: 'claude-desktop', timestamp: '2026-10-02T01:00:00Z', message: { role: 'user', content: 'Please refactor <system-reminder>ignore me</system-reminder>' } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'meta noise' } },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'thinking', thinking: 'Plan it' }, { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'parse', path: 'src' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' }] }] } },
      { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub-agent says hi' }] } },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'cost-state', totalCostUSD: 1.25 },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"type":"user","message":{"role":"user","content":"partial');
    const size = fs.statSync(file).size;
    const read = readLines(file, 0, size);
    expect(read.end).toBeLessThan(size); // the unterminated last line is left for the next read
    const meta: Record<string, unknown> = {};
    const ev = parseLines('claude', read.lines, meta);
    expect(meta).toMatchObject({ title: 'Refactor the parser', cwd: 'C:\\work', entrypoint: 'claude-desktop', model: 'claude-x', costUsd: 1.25 });
    expect(ev.map((e) => `${e.role}:${e.kind}`)).toEqual(['user:text', 'assistant:thinking', 'assistant:tool_call', 'tool:tool_result', 'assistant:text', 'system:status', 'system:status']);
    expect(ev[0]!.text).toBe('Please refactor');
    expect(ev[2]!.tool).toMatchObject({ name: 'Grep', callId: 't1', summary: 'parse  in src' });
    expect(ev[3]!.isError).toBe(true);
    expect(ev[3]!.text).toContain('Bearer [redacted]');
    expect(ev[4]!.sidechain).toBe(true);
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
  });

  it('reads Codex rollouts and drops injected context from user turns', () => {
    const dir = tmpDir('aos-tx-');
    const file = path.join(dir, 'rollout.jsonl');
    const lines = [
      { type: 'session_meta', payload: { id: 'x', cwd: 'F:\\codex', originator: 'Codex Desktop', thread_source: 'user' } },
      { type: 'turn_context', payload: { model: 'gpt-x', sandbox_policy: 'workspace-write', approval_policy: 'on-request' } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system prompt' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n...' }, { type: 'input_text', text: 'Fix the build' }] } },
      { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '**Checking** the logs' }], encrypted_content: 'zzz' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm run build"}', call_id: 'c1' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'build ok' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed.' }] } },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const meta: Record<string, unknown> = {};
    const ev = parseLines('codex', readLines(file, 0, fs.statSync(file).size).lines, meta);
    expect(meta).toMatchObject({ cwd: 'F:\\codex', originator: 'Codex Desktop', threadSource: 'user', model: 'gpt-x', sandbox: 'workspace-write', approval: 'on-request', turnOpen: true, firstUserText: 'Fix the build' });
    expect(ev.map((e) => `${e.role}:${e.kind}`)).toEqual(['system:status', 'user:text', 'assistant:thinking', 'assistant:tool_call', 'tool:tool_result', 'assistant:text']);
    expect(ev[1]!.text).toBe('Fix the build');
    expect(ev[3]!.tool).toMatchObject({ name: 'exec_command', callId: 'c1', summary: 'npm run build' });
  });

  it('keeps every whole line in a window that starts inside a very long line', () => {
    const file = path.join(tmpDir('aos-window-'), 'long.jsonl');
    const long = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'A'.repeat(300 * 1024) }] } });
    const reply = JSON.stringify({ type: 'assistant', effort: 'max', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'after the long line' }] } });
    const tool = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y', content: 'B'.repeat(200 * 1024) }] } });
    fs.writeFileSync(file, `${long}\n${reply}\n${tool}\n`);
    const size = fs.statSync(file).size;
    // the window opens 100 KB before the next line start: the old reader gave up and returned nothing
    const w = readWindowBefore(file, size, tool.length + reply.length + 2 + 100 * 1024);
    expect(w.lines.map((l) => l.text)).toEqual([reply, tool]);
    expect(w.start).toBe(long.length + 1);
    expect(readWindowBefore(file, size, tool.length + 1).lines.map((l) => l.text)).toEqual([tool]);
    // a tail that is one huge tool result still yields the model and reasoning level, from further back
    const facts = factsFor({ provider: 'claude', sessionId: '0f0f0f0f-0000-4000-8000-000000000001', file, mtimeMs: fs.statSync(file).mtimeMs, size });
    expect(facts.meta).toMatchObject({ model: 'claude-opus-5-5', effort: 'max' });
  });

  it('redacts common credential formats', () => {
    const out = redactSecrets('sk-ant-api03-abcdefghijklmnopqrstuvwxyz ghp_0123456789abcdefghijklmnopqrstuvwxyz password: hunter2hunter2 AKIAABCDEFGHIJKLMNOP');
    expect(out).not.toMatch(/sk-ant-api03-abc|ghp_0123|hunter2|AKIAABCD/);
  });

  it("runs a relay in the target conversation's own permission mode, falling back to manual", () => {
    expect(relayPermissionMode('bypassPermissions')).toBe('bypassPermissions');
    expect(relayPermissionMode('default')).toBe('manual');
    for (const m of ['acceptEdits', 'auto', 'dontAsk', 'plan', 'manual'] as const) expect(relayPermissionMode(m)).toBe(m);
    for (const m of [undefined, '', 'bogus', 'BYPASSPERMISSIONS']) expect(relayPermissionMode(m)).toBe('manual');
    const args = claudeRelayArgs('bypassPermissions');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    // the relay's tools stay SendMessage alone whatever its mode
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 4)).toEqual(['--tools', 'SendMessage', '--allowedTools', 'SendMessage']);
    expect(claudeRelayArgs()[claudeRelayArgs().indexOf('--permission-mode') + 1]).toBe('manual');
  });

  it("opens a relayed message with a note asking for a quote, and shows what another session sent", () => {
    // the Claude app shows a relayed message only inside Claude's thinking, so the note asks for a quote (2026-10-04).
    // It leads: the relay model dropped a note placed after the words, failing the exact-delivery check.
    expect(relayMessage('Ship it\nplease')).toBe(`${RELAY_NOTE}\n\nShip it\nplease`);
    expect(RELAY_NOTE).toMatch(/begin your reply by quoting the message below in full, as a Markdown blockquote\.$/);
    expect(relayedText(relayMessage('Ship it\nplease'))).toBe('Ship it\nplease');
    expect(relayedText(relayMessage('Ship it'), RELAY_NAME)).toBe('Ship it');
    // the bare words relays sent earlier on 2026-10-04 are known by the sender name
    expect(relayedText('Ship it', RELAY_NAME)).toBe('Ship it');
    expect(relayedText('Ship it', 'Build bot')).toBeUndefined();
    expect(relayedText('From the user, via Agentic OS (a one-way relay: answer here in this conversation, not to the sender).\n\nOld format')).toBe('Old format');
    expect(relayedText('Brief format\n\n(Sent by the user from Agentic OS. This is a one-way relay: answer here in this conversation, not to the sender.)')).toBe('Brief format');
    expect(relayedText('A note from a teammate')).toBeUndefined();
    // Claude Code keeps a delivered message as a meta record with the plain message in origin.body
    const record = (name: string, body: string) => JSON.stringify({ type: 'user', isMeta: true, timestamp: '2026-10-04T14:00:00Z', origin: { kind: 'peer', from: 'uds:pipe', name, fromMode: 'bypass', body }, message: { role: 'user', content: 'Another Claude session sent a message:\n<cross-session-message>' + body + '</cross-session-message>' } });
    const meta = {};
    const events = parseLines('claude', [{ offset: 0, text: record('Lattice Aspect', relayMessage('Testing from the app')) }, { offset: 1, text: record('Build bot', 'Tests are green') }], meta);
    expect(events.map((e) => [e.role, e.text, e.relayed ?? false, e.from ?? ''])).toEqual([
      ['user', 'Testing from the app', true, ''],
      ['user', 'Tests are green', false, 'Build bot'],
    ]);
  });

  it("reads a Claude session's newest permission mode, even after a long turn left no prompt in the tail", () => {
    const dir = tmpDir('aos-mode-');
    const file = path.join(dir, 'modes.jsonl');
    const prompt = (mode: string, text: string) => ({ type: 'user', permissionMode: mode, timestamp: '2026-10-04T10:00:00Z', message: { role: 'user', content: text } });
    fs.writeFileSync(file, [prompt('default', 'first'), prompt('bypassPermissions', 'second')].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const look = () => factsFor({ provider: 'claude', sessionId: 'mode-test', file, mtimeMs: fs.statSync(file).mtimeMs, size: fs.statSync(file).size });
    expect(look().meta.permissionMode).toBe('bypassPermissions');
    // a long turn: tool output larger than the tail window follows the last prompt
    const big = { type: 'user', timestamp: '2026-10-04T10:01:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(200 * 1024) }] } };
    fs.appendFileSync(file, JSON.stringify(big) + '\n');
    expect(look().meta.permissionMode).toBe('bypassPermissions');
  });

  it('builds provider commands that stay read-only unless the user chose otherwise', () => {
    const base = { provider: 'claude' as const, cwd: '.', message: 'hi', targetSessionId: '74e3470f-2c74-43e7-bb4a-5255c116f270' };
    expect(claudeArgs({ ...base, kind: 'new', permission: 'read-only' })).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'manual', '--permission-prompts', 'none', '--disallowedTools', 'Edit,Write,NotebookEdit', '--setting-sources', 'user']);
    // read-only never uses plan mode, and only read-only narrows the tools and settings
    for (const kind of ['new', 'continue', 'fork'] as const) expect(claudeArgs({ ...base, kind, permission: 'read-only' })).not.toContain('plan');
    for (const permission of ['edits', 'auto'] as const) {
      const args = claudeArgs({ ...base, kind: 'continue', permission });
      expect(args).toEqual(expect.arrayContaining(['--permission-prompts', 'none']));
      expect(args).not.toContain('--disallowedTools');
      expect(args).not.toContain('--setting-sources');
    }
    expect(claudeArgs({ ...base, kind: 'continue', permission: 'edits' })).toEqual(expect.arrayContaining(['acceptEdits', '--resume', base.targetSessionId]));
    expect(claudeArgs({ ...base, kind: 'fork', permission: 'read-only' }).slice(-3)).toEqual(['--resume', base.targetSessionId, '--fork-session']);
    const cx = { ...base, provider: 'codex' as const };
    expect(codexArgs({ ...cx, kind: 'continue', permission: 'read-only' }, 'out.md')).toEqual(['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-o', 'out.md', base.targetSessionId, '-']);
    expect(codexArgs({ ...cx, kind: 'new', permission: 'edits' }, 'out.md')).toEqual(expect.arrayContaining(['-s', 'workspace-write', 'approval_policy="never"']));
    expect(codexArgs({ ...cx, kind: 'queue', permission: 'read-only' }, 'out.md')).toEqual(['queue', '--thread', base.targetSessionId, '--message', 'hi']);
  });

  it('passes a chosen model and reasoning level as their own arguments, and never to a queued message', () => {
    const base = { cwd: '.', message: 'hi', targetSessionId: '74e3470f-2c74-43e7-bb4a-5255c116f270', permission: 'read-only' as const, model: 'fable', effort: 'max' };
    expect(claudeArgs({ ...base, provider: 'claude', kind: 'continue' })).toEqual(['-p', '--output-format', 'stream-json', '--verbose', ...CLAUDE_READ_ONLY, '--model', 'fable', '--effort', 'max', '--resume', base.targetSessionId]);
    const cx = { ...base, provider: 'codex' as const, model: 'gpt-6-astra', effort: 'ultra' };
    expect(codexArgs({ ...cx, kind: 'continue' }, 'out.md')).toEqual(['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-m', 'gpt-6-astra', '-c', 'model_reasoning_effort="ultra"', '-o', 'out.md', base.targetSessionId, '-']);
    expect(codexArgs({ ...cx, kind: 'new' }, 'out.md')).toEqual(expect.arrayContaining(['-m', 'gpt-6-astra', 'model_reasoning_effort="ultra"']));
    expect(codexArgs({ ...cx, kind: 'queue' }, 'out.md')).toEqual(['queue', '--thread', base.targetSessionId, '--message', 'hi']);
  });

  it('accepts a model or reasoning level only as one safe CLI argument', () => {
    const model = (m: string) => agentMessageSchema.safeParse({ text: 'hi', mode: 'continue', model: m }).success;
    const effort = (e: string) => agentMessageSchema.safeParse({ text: 'hi', mode: 'continue', effort: e }).success;
    for (const m of ['opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'gpt-5.6-terra', 'org:model-1']) expect(model(m)).toBe(true);
    for (const m of ['', '--model', '-m', 'a b', 'opus;calc', 'opus"', 'x'.repeat(81)]) expect(model(m)).toBe(false);
    expect(effort('xhigh')).toBe(true);
    for (const e of ['ULTRA', 'x', '--max', 'max effort']) expect(effort(e)).toBe(false);
    expect(agentNewSchema.safeParse({ provider: 'codex', projectId: 'p', text: 'go', model: '-c' }).success).toBe(false);
    expect(['claude-opus-5-5', 'claude-fable-5-1', 'gpt-6-astra', 'gpt-5.6-terra', 'o4-mini'].map(modelLabel)).toEqual(['Opus 5.5', 'Fable 5.1', 'GPT-6 Astra', 'GPT-5.6 Terra', 'o4-mini']);
    expect(effortLabel('xhigh')).toBe('Extra high');
    expect(codexPermissionsLabel('danger-full-access', 'never')).toBe('full access, never asks');
    expect(codexPermissionsLabel('read-only')).toBe('read-only');
    expect(codexPermissionsLabel('custom-box', 'granular')).toBe('custom-box, granular');
    expect(codexPermissionsLabel()).toBeUndefined();
  });
});

describe('agent service with fake provider CLIs', () => {
  let ctx: AppContext;
  let app: ReturnType<typeof testApp>['app'];
  let projectId = '';
  let projectDir = '';
  let dirs: { claudeProjects: string; codexSessions: string; claudeApp: string; claudeSessions: string };
  /** Runs `fn` with new Codex agents started headless (codex exec), the path these older tests cover. */
  const headless = async <T>(fn: () => Promise<T>): Promise<T> => {
    process.env.AGENTIC_OS_CODEX_DAEMON = 'off';
    try {
      return await fn();
    } finally {
      delete process.env.AGENTIC_OS_CODEX_DAEMON;
    }
  };
  const live: ClaudeLiveSession[] = [];
  const service = () => new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => live);
  const settle = (svc: AgentService, id: string) => waitFor(() => {
    const t = svc.getTurn(id);
    return t && t.state !== 'running' ? t : undefined;
  });
  /** A session the Claude desktop app started, as its transcript records it. */
  const writeDesktopTranscript = (sessionId: string, title: string, permissionMode?: string) => {
    const dir = path.join(dirs.claudeProjects, 'desktop-sessions');
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      { type: 'custom-title', customTitle: title },
      { type: 'user', cwd: projectDir, entrypoint: 'claude-desktop', timestamp: '2026-10-02T03:00:00Z', ...(permissionMode ? { permissionMode } : {}), message: { role: 'user', content: 'Plan the release' } },
      { type: 'assistant', cwd: projectDir, entrypoint: 'claude-desktop', timestamp: '2026-10-02T03:00:05Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Here is the plan.' }] } },
    ];
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  /** A thread the Codex desktop app started, as its rollout records it. */
  const writeDesktopRollout = (id: string, ask: string) => {
    const dir = path.join(dirs.codexSessions, '2026', '10', '02');
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const lines = [
      { timestamp: at, type: 'session_meta', payload: { id, cwd: projectDir, originator: 'Codex Desktop', thread_source: 'user' } },
      { timestamp: at, type: 'turn_context', payload: { cwd: projectDir, model: 'gpt-6-astra', effort: 'high', sandbox_policy: { type: 'danger-full-access' }, approval_policy: 'never' } },
      { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: ask }] } },
      { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
      { timestamp: at, type: 'event_msg', payload: { type: 'task_complete' } },
    ];
    fs.writeFileSync(path.join(dir, `rollout-2026-10-02T09-00-00-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };

  beforeAll(async () => {
    const base = tmpDir('aos-agents-');
    dirs = { claudeProjects: path.join(base, 'claude-projects'), codexSessions: path.join(base, 'codex', 'sessions'), claudeApp: path.join(base, 'claude-app'), claudeSessions: path.join(base, 'claude-sessions') };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    process.env.AGENTIC_OS_CLAUDE_PROJECTS = dirs.claudeProjects;
    process.env.AGENTIC_OS_CODEX_SESSIONS = dirs.codexSessions;
    process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS = dirs.claudeApp;
    process.env.AGENTIC_OS_CLAUDE_SESSIONS = dirs.claudeSessions;
    const bin = path.join(base, 'bin');
    const made = testApp();
    ctx = made.ctx;
    app = made.app;
    ctx.config.providers.claudeBinary = fakeShim(bin, 'claude', FAKE_CLAUDE);
    ctx.config.providers.codexBinary = fakeShim(bin, 'codex', FAKE_CODEX);
    projectDir = path.join(made.root, 'proj');
    fs.mkdirSync(projectDir);
    const p = await call(app, 'POST', '/api/projects', { name: 'Agent test project', rootPath: projectDir });
    expect(p.status).toBe(201);
    projectId = p.json.id;
  });

  it('starts a new agent, records its session for the project and reads its transcript', async () => {
    const svc = service();
    const turn = await svc.startNew({ provider: 'claude', projectId, text: 'Hello agent', permission: 'read-only' });
    expect(turn.state).toBe('running');
    const done = await settle(svc, turn.id);
    expect(done).toMatchObject({ state: 'done', kind: 'new', permission: 'read-only' });
    expect(done.sessionId).toMatch(UUID);
    expect(done.costUsd).toBeCloseTo(0.0123);
    expect(done.resultText).toContain('Echo (manual): Hello agent');
    const rec = ctx.store.state.sessions.find((r) => r.providerSessionId === done.sessionId);
    expect(rec).toMatchObject({ source: 'managed', projectId });
    const agent = (await svc.list()).agents.find((a) => a.sessionId === done.sessionId)!;
    expect(agent).toMatchObject({ origin: 'agentic-os', projectId, provider: 'claude' });
    expect(agent.send.map((s) => s.mode)).toEqual(['continue', 'fork']);
    const page = svc.transcript('claude', done.sessionId!, {});
    expect(page.events.map((e) => e.kind)).toEqual(['text', 'tool_call', 'tool_result', 'text']);
    expect(page.events.find((e) => e.kind === 'tool_result')!.text).toContain('[redacted]');
    const after = svc.transcript('claude', done.sessionId!, { after: page.end });
    expect(after.events).toEqual([]);
    expect(ctx.providers.isVerified('claude', 'start-session')).toBe(true);
  });

  it('continues a session, refuses a second turn while one runs, and stops its own turn', async () => {
    const svc = service();
    const first = await settle(svc, (await svc.startNew({ provider: 'claude', projectId, text: 'Seed', permission: 'read-only' })).id);
    const sid = first.sessionId!;
    const slow = await svc.send('claude', sid, { text: 'SLOW please', mode: 'continue', permission: 'read-only' });
    await expect(svc.send('claude', sid, { text: 'again', mode: 'continue', permission: 'read-only' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const busy = (await svc.get('claude', sid)).turn;
    expect(busy?.id).toBe(slow.id);
    svc.stop(slow.id);
    expect((await settle(svc, slow.id)).state).toBe('failed');
    expect(svc.getTurn(slow.id)?.error).toMatch(/descendant cleanup remains unconfirmed/);
    const custody = ctx.agents.managed!.custody, held = custody.get(slow.id)!;
    expect(() => custody.assertWriter(slow.cwd)).toThrow(/may still be working in/);
    const inspected = await custody.inspect(slow.id, slow.id, held.revision);
    custody.attest(slow.id, slow.id, inspected.revision, 'The disposable SLOW fixture exited on its own timer and has no descendants.', true);
    const ok = await settle(svc, (await svc.send('claude', sid, { text: 'Next step', mode: 'continue', permission: 'read-only' })).id);
    expect(ok).toMatchObject({ state: 'done', sessionId: sid });
    expect(ctx.providers.isVerified('claude', 'send-message')).toBe(true);
    const agent = await svc.get('claude', sid);
    expect(agent.send.find((s) => s.mode === 'continue')!.status).toBe('verified');
    expect(svc.turnsFor('claude', sid).map((t) => t.state)).toEqual(expect.arrayContaining(['done', 'failed']));
  });

  it('asks for confirmation before edits, forks and queues', async () => {
    const svc = service();
    const sid = (await settle(svc, (await svc.startNew({ provider: 'claude', projectId, text: 'Base', permission: 'read-only' })).id)).sessionId!;
    await expect(svc.send('claude', sid, { text: 'edit it', mode: 'continue', permission: 'edits' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    await expect(svc.send('claude', sid, { text: 'fork it', mode: 'fork', permission: 'read-only' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    await expect(svc.startNew({ provider: 'claude', projectId, text: 'go', permission: 'edits' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    const fork = await settle(svc, (await svc.send('claude', sid, { text: 'fork it', mode: 'fork', permission: 'read-only', confirmed: true })).id);
    expect(fork.state).toBe('done');
    expect(fork.sessionId).toMatch(UUID);
    expect(fork.sessionId).not.toBe(sid);
    expect(ctx.store.state.sessions.find((r) => r.providerSessionId === fork.sessionId)?.title).toMatch(/^Fork of /);
    const edits = await settle(svc, (await svc.send('claude', sid, { text: 'edit it', mode: 'continue', permission: 'edits', confirmed: true })).id);
    expect(edits.resultText).toContain('Echo (acceptEdits)');
  });

  it.each(['claude', 'codex'] as const)('continues the reviewed %s session with the exact attributed text', async provider => {
    const svc = service();
    const input = { provider, projectId, text: 'Reviewed continuation seed', permission: 'read-only' as const };
    const first = await settle(svc, (await (provider === 'codex' ? headless(() => svc.startNew(input)) : svc.startNew(input))).id);
    const id = first.sessionId!, label = '[Agent Planner (local), via Lattice Aspect]', text = '  Keep my spacing\nSecond line  ';
    const reviewed = await svc.deliver(provider, id, { text, mode: 'continue', permission: 'read-only', confirmed: true },
      { provenance: { kind: 'reviewed-agent', label }, reviewTarget: target => { expect(target.sessionId).toBe(id); } });
    expect(await settle(svc, reviewed.id)).toMatchObject({ state: 'done', kind: 'continue', sessionId: id, provenance: 'reviewed-agent' });
    const file = svc.transcriptFile(provider, id)!;
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain(JSON.stringify(label + '\n\n' + text));
  });

  it('never continues a session that is live in another app; forking is offered instead', async () => {
    const svc0 = service();
    const sid = (await settle(svc0, (await svc0.startNew({ provider: 'claude', projectId, text: 'Lives elsewhere', permission: 'read-only' })).id)).sessionId!;
    live.push({ sessionId: sid, status: 'idle', cwd: projectDir, name: 'Desktop chat', kind: 'interactive', pid: 4242 });
    try {
      const svc = service();
      const agent = await svc.get('claude', sid);
      expect(agent).toMatchObject({ state: 'idle', stateSource: 'claude-cli' });
      expect(agent.send.map((s) => s.mode)).toEqual(['fork']);
      expect(agent.terminalCommand).toBe(`claude --resume ${sid} --fork-session`);
      await expect(svc.send('claude', sid, { text: 'hi', mode: 'continue', permission: 'read-only' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      live.splice(0);
    }
  });

  it('treats a conversation the Claude app owns as living there: never continued in place, forked only on purpose', async () => {
    const org = appOrgDir(dirs.claudeApp);
    const sid = cliId(101);
    const earlier = cliId(100);
    writeDesktopTranscript(sid, 'Transcript title');
    writeDesktopTranscript(earlier, 'Earlier title');
    writeAppRecord(org, `${localId(101)}.json`, appRecord(101, { title: 'Desktop conversation', priorCliSessionIds: [earlier] }));
    const svc = service();
    const agent = await svc.get('claude', sid);
    expect(agent.app).toEqual({ sessionId: localId(101), title: 'Desktop conversation', archived: false, link: `claude://claude.ai/epitaxy/${localId(101)}`, current: true });
    expect(agent).toMatchObject({ title: 'Desktop conversation', origin: 'claude-desktop', canOpenTerminal: false, terminalCommand: `claude --resume ${sid} --fork-session` });
    // forking keeps its current wording and stays the only thing Agentic OS itself can send
    expect(agent.send.map((s) => [s.mode, s.label])).toEqual([['fork', 'Copy into a new conversation']]);
    expect(agent.sendBlockedReason).toMatch(/lives in the Claude app/);
    await expect(svc.send('claude', sid, { text: 'hi', mode: 'continue', permission: 'read-only' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(svc.send('claude', sid, { text: 'fork it', mode: 'fork', permission: 'read-only' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    await expect(svc.openTerminal('claude', sid)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(svc.transcript('claude', sid, {}).meta.title).toBe('Desktop conversation');
    // an earlier Claude Code session of the same conversation keeps its own title and is also continued in the app
    const old = await svc.get('claude', earlier);
    expect(old.app).toMatchObject({ sessionId: localId(101), current: false });
    expect(old.title).toBe('Earlier title');
    expect(old.send.map((s) => s.mode)).toEqual(['fork']);
    // a deliberate fork is a session of Agentic OS's own, with today's behavior
    const fork = await settle(svc, (await svc.send('claude', sid, { text: 'fork it', mode: 'fork', permission: 'read-only', confirmed: true })).id);
    expect(fork.state).toBe('done');
    const forked = await svc.get('claude', fork.sessionId!);
    expect(forked.app).toBeUndefined();
    expect(forked.origin).toBe('agentic-os');
    expect(forked.send.map((s) => s.mode)).toEqual(['continue', 'fork']);
    // archiving shows; once the app no longer lists it, the session is treated as before
    writeAppRecord(org, `${localId(101)}.json`, appRecord(101, { title: 'Desktop conversation', isArchived: true, lastActivityAt: 1_790_914_499_999 }));
    expect((await svc.get('claude', sid)).app?.archived).toBe(true);
    fs.rmSync(path.join(org, `${localId(101)}.json`));
    const unlisted = await svc.get('claude', sid);
    expect(unlisted.app).toBeUndefined();
    expect(unlisted.title).toBe('Transcript title');
    expect(unlisted.send.map((s) => s.mode)).toEqual(['continue', 'fork']);
  });

  it('reads sessions’ own plans through one read-only route, and refuses keys it cannot read (2026-10-30)', async () => {
    const sid = cliId(103);
    writeDesktopTranscript(sid, 'Has a plan');
    fs.appendFileSync(path.join(dirs.claudeProjects, 'desktop-sessions', `${sid}.jsonl`), `${JSON.stringify({ type: 'assistant', timestamp: '2026-10-30T10:00:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__ccd_turn__update_plan', input: { items: [{ content: 'Check the router', status: 'in_progress' }] } }] } })}\n`);
    const other = cliId(104);
    writeDesktopTranscript(other, 'No plan');
    const read = await call(app, 'GET', `/api/agents/plans?keys=${encodeURIComponent(`claude:${sid},claude:${other},codex:ffffffff-0000`)}`);
    expect(read.status).toBe(200);
    expect(read.json.plans).toEqual({ [`claude:${sid}`]: { at: '2026-10-30T10:00:00Z', steps: [{ text: 'Check the router', status: 'in_progress' }] }, [`claude:${other}`]: null, 'codex:ffffffff-0000': null });
    expect((await call(app, 'GET', '/api/agents/plans')).json.plans).toEqual({});
    expect((await call(app, 'GET', `/api/agents/plans?keys=${encodeURIComponent('claude:../../secrets')}`)).status).toBe(400);
    expect((await call(app, 'GET', '/api/agents/plans?keys=antigravity:abc')).status).toBe(400);
    const many = Array.from({ length: 13 }, (_, i) => `claude:${cliId(200 + i)}`).join(',');
    expect((await call(app, 'GET', `/api/agents/plans?keys=${encodeURIComponent(many)}`)).status).toBe(400);
    // a plan written with Claude Code's task tools (2026-12-01): a create, its result naming the task, an update
    const tasks = cliId(105);
    writeDesktopTranscript(tasks, 'Task tools');
    const at = path.join(dirs.claudeProjects, 'desktop-sessions', `${tasks}.jsonl`);
    for (const line of [
      { type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_c', name: 'TaskCreate', input: { subject: 'Change the greeting', description: 'In src/app.js' } }] } },
      { type: 'user', timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_c', content: 'Task #1 created successfully: Change the greeting' }] } },
      { type: 'assistant', timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_u', name: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } }] } },
    ]) fs.appendFileSync(at, `${JSON.stringify(line)}\n`);
    expect((await call(app, 'GET', `/api/agents/plans?keys=${encodeURIComponent(`claude:${tasks}`)}`)).json.plans).toEqual({ [`claude:${tasks}`]: { at: '2026-12-01T10:00:02Z', steps: [{ text: 'Change the greeting', status: 'in_progress' }] } });
  });

  it('serves app conversations with only their id, title, archived flag and link', async () => {
    const sid = cliId(102);
    writeDesktopTranscript(sid, 'Another transcript');
    writeAppRecord(appOrgDir(dirs.claudeApp), `${localId(102)}.json`, appRecord(102, { title: 'Archived chat', isArchived: true }));
    const list = await call(app, 'GET', '/api/agents');
    expect(list.status).toBe(200);
    const listed = list.json.agents.find((a: any) => a.sessionId === sid);
    expect(listed.app).toEqual({ sessionId: localId(102), title: 'Archived chat', archived: true, link: `claude://claude.ai/epitaxy/${localId(102)}`, current: true });
    expect(list.json.agents.filter((a: any) => a.app).every((a: any) => a.provider === 'claude')).toBe(true);
    const detail = await call(app, 'GET', `/api/agents/claude/${sid}`);
    expect(detail.json.agent.app).toEqual(listed.app);
    const tx = await call(app, 'GET', `/api/agents/claude/${sid}/transcript`);
    expect(tx.json.meta.title).toBe('Archived chat');
    const cont = await call(app, 'POST', `/api/agents/claude/${sid}/messages`, { text: 'hi', mode: 'continue' }, ownerAct(ctx));
    expect(cont.status).toBe(400);
    expect(cont.json.error).toMatch(/Claude app/);
    expect((await call(app, 'POST', `/api/agents/claude/${sid}/terminal`, {})).status).toBe(501);
    // nothing else from the app's records reaches the browser, the event log, the data folder or an export
    const exported = await call(app, 'GET', '/api/export');
    expect(exported.status).toBe(200);
    const stored = fs.readdirSync(ctx.config.dataDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'));
    for (const text of [JSON.stringify(list.json), JSON.stringify(detail.json), JSON.stringify(tx.json), JSON.stringify(exported.json), ...stored]) {
      for (const m of SENSITIVE_MARKERS) expect(text).not.toContain(m);
    }
  });

  it('runs Codex threads and queues into them only with confirmation', async () => {
    const svc = service();
    const t = await settle(svc, (await headless(() => svc.startNew({ provider: 'codex', projectId, text: 'Codex please', permission: 'read-only' }))).id);
    expect(t).toMatchObject({ state: 'done', provider: 'codex', resultText: 'Codex echo: Codex please' });
    expect(t.sessionId).toMatch(UUID);
    const agent = (await svc.list()).agents.find((a) => a.sessionId === t.sessionId)!;
    expect(agent).toMatchObject({ provider: 'codex', origin: 'agentic-os', title: 'Codex please' });
    expect(agent.send.map((s) => s.mode)).toEqual(['continue', 'queue']);
    const page = svc.transcript('codex', t.sessionId!, {});
    expect(page.events.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual(['Codex please', 'Codex echo: Codex please']);
    await expect(svc.send('codex', t.sessionId!, { text: 'later', mode: 'queue', permission: 'read-only' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    const q = await settle(svc, (await svc.send('codex', t.sessionId!, { text: 'later', mode: 'queue', permission: 'read-only', confirmed: true })).id);
    expect(q).toMatchObject({ state: 'done', kind: 'queue' });
    expect(q.resultText).toContain('Queued message for thread');
    const resumed = await settle(svc, (await svc.send('codex', t.sessionId!, { text: 'again', mode: 'continue', permission: 'read-only' })).id);
    expect(resumed).toMatchObject({ state: 'done', sessionId: t.sessionId });
  });

  it('treats a thread the Codex app lists as living there: queued only on purpose, never resumed headless', async () => {
    const id = threadId(201);
    writeDesktopRollout(id, 'Polish the palette');
    writeCodexIndex(path.dirname(dirs.codexSessions), [{ id, source: 'vscode', name: 'Palette polish', originator: 'Codex Desktop' }]);
    const svc = service();
    const agent = await svc.get('codex', id);
    expect(agent.app).toEqual({ sessionId: id, title: 'Palette polish', archived: false, link: `codex://threads/${id}`, current: true });
    expect(agent).toMatchObject({ title: 'Palette polish', origin: 'codex-desktop', canOpenTerminal: false, terminalCommand: `codex fork ${id}` });
    // queueing keeps its label and is the only thing Agentic OS itself can send; it says whose permissions it runs with
    expect(agent.send.map((s) => [s.mode, s.label])).toEqual([['queue', 'Queue into the thread']]);
    expect(agent).toMatchObject({ sandbox: 'danger-full-access', approval: 'never' });
    expect(agent.send[0]!.detail).toContain("that conversation's permissions, last seen as full access, never asks, not Lattice Aspect's");
    expect(agent.sendBlockedReason).toMatch(/lives in the Codex app/);
    await expect(svc.send('codex', id, { text: 'hi', mode: 'continue', permission: 'read-only' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(svc.send('codex', id, { text: 'later', mode: 'queue', permission: 'read-only' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    await expect(svc.openTerminal('codex', id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(svc.transcript('codex', id, {}).meta.title).toBe('Palette polish');
    const queued = await settle(svc, (await svc.send('codex', id, { text: 'later', mode: 'queue', permission: 'read-only', confirmed: true })).id);
    expect(queued).toMatchObject({ state: 'done', kind: 'queue' });
    const label = '[Agent Planner (local), via Lattice Aspect]', text = '  Exact queue text\nSecond line  ';
    const reviewed = await svc.deliver('codex', id, { text, mode: 'queue', permission: 'read-only', confirmed: true },
      { provenance: { kind: 'reviewed-agent', label }, reviewTarget: target => { expect(target.sessionId).toBe(id); } });
    expect(await settle(svc, reviewed.id)).toMatchObject({ state: 'done', kind: 'queue', sessionId: id, provenance: 'reviewed-agent' });
    expect(JSON.parse(fs.readFileSync(path.join(dirs.codexSessions, 'fixture-last-queue.json'), 'utf8'))).toEqual({ id, text: label + '\n\n' + text });
    // a thread Agentic OS started headless is not listed by the app and behaves as before
    const own = await settle(svc, (await headless(() => svc.startNew({ provider: 'codex', projectId, text: 'Started here', permission: 'read-only' }))).id);
    const mine = await svc.get('codex', own.sessionId!);
    expect(mine.app).toBeUndefined();
    expect(mine.send.map((s) => s.mode)).toEqual(['continue', 'queue']);
    expect(mine.terminalCommand).toBe(`codex resume ${own.sessionId}`);
    // once the app no longer lists it, the desktop thread is treated as before too
    writeCodexIndex(path.dirname(dirs.codexSessions), []);
    expect((await svc.get('codex', id)).send.map((s) => s.mode)).toEqual(['continue', 'queue']);
  });

  it('serves Codex app threads with only their id, title, archived flag and link', async () => {
    const id = threadId(202);
    writeDesktopRollout(id, 'Map the caves');
    writeCodexIndex(path.dirname(dirs.codexSessions), [{ id, source: 'vscode', title: 'Map the caves', archived: 1 }]);
    const list = await call(app, 'GET', '/api/agents');
    expect(list.status).toBe(200);
    const listed = list.json.agents.find((a: any) => a.sessionId === id);
    expect(listed.app).toEqual({ sessionId: id, title: 'Map the caves', archived: true, link: `codex://threads/${id}`, current: true });
    const detail = await call(app, 'GET', `/api/agents/codex/${id}`);
    expect(detail.json.agent.app).toEqual(listed.app);
    const tx = await call(app, 'GET', `/api/agents/codex/${id}/transcript`);
    const cont = await call(app, 'POST', `/api/agents/codex/${id}/messages`, { text: 'hi', mode: 'continue' }, ownerAct(ctx));
    expect(cont.status).toBe(400);
    expect(cont.json.error).toMatch(/Codex app/);
    expect((await call(app, 'POST', `/api/agents/codex/${id}/terminal`, {})).status).toBe(501);
    const exported = await call(app, 'GET', '/api/export');
    const stored = fs.readdirSync(ctx.config.dataDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'));
    for (const text of [JSON.stringify(list.json), JSON.stringify(detail.json), JSON.stringify(tx.json), JSON.stringify(exported.json), ...stored]) {
      for (const m of CODEX_MARKERS) expect(text).not.toContain(m);
    }
    writeCodexIndex(path.dirname(dirs.codexSessions), []);
  });

  it("starts new Codex agents through Codex's daemon, so the Codex app lists them", async () => {
    writeCodexIndex(path.dirname(dirs.codexSessions), []);
    const svc = service();
    const t = await settle(svc, (await svc.startNew({ provider: 'codex', projectId, text: 'Daemon please', permission: 'read-only', model: 'gpt-6-astra', effort: 'high' })).id);
    expect(t).toMatchObject({ state: 'done', kind: 'new', resultText: 'Daemon echo: Daemon please' });
    expect(t.sessionId).toMatch(UUID);
    expect(t.command).toContain('app-server proxy');
    expect(t.command).toContain('sandbox read-only, approvals never, model gpt-6-astra');
    expect(t.note).toBeUndefined();
    const agent = await svc.get('codex', t.sessionId!);
    // it is an app thread now: the Codex app lists it, and it keeps the permissions it started with
    expect(agent.app).toMatchObject({ sessionId: t.sessionId, link: `codex://threads/${t.sessionId}`, current: true });
    expect(agent).toMatchObject({ origin: 'agentic-os', sandbox: 'read-only', approval: 'never', model: 'gpt-6-astra', effort: 'high' });
    expect(agent.send.map((s) => s.mode)).toEqual(['queue']);
    expect(svc.transcript('codex', t.sessionId!, {}).events.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual(['Daemon please', 'Daemon echo: Daemon please']);
  });

  it("stops a daemon turn by interrupting it, and falls back to codex exec when the daemon is down", async () => {
    const svc = service();
    const slow = await svc.startNew({ provider: 'codex', projectId, text: 'SLOW daemon turn', permission: 'read-only' });
    await waitFor(() => svc.getTurn(slow.id)?.sessionId);
    await new Promise((r) => setTimeout(r, 400));
    svc.stop(slow.id);
    expect((await settle(svc, slow.id)).state).toBe('stopped');
    process.env.FAKE_CODEX_DAEMON_DOWN = '1';
    try {
      const fell = await settle(svc, (await svc.startNew({ provider: 'codex', projectId, text: 'No daemon here', permission: 'read-only' })).id);
      expect(fell).toMatchObject({ state: 'done', resultText: 'Codex echo: No daemon here' });
      expect(fell.note).toMatch(/daemon could not be reached.*codex exec.*will not appear in the Codex app/);
      expect(fell.command).toContain('exec --json');
    } finally {
      delete process.env.FAKE_CODEX_DAEMON_DOWN;
    }
  });

  it('sends into a live Claude session through a relay, only on purpose, and only while it is live', async () => {
    const sid = cliId(301);
    writeDesktopTranscript(sid, 'Relay target');
    writeAppRecord(appOrgDir(dirs.claudeApp), `${localId(301)}.json`, appRecord(301, { title: 'Relay target' }));
    fs.writeFileSync(path.join(dirs.claudeSessions, '5151.json'), JSON.stringify({ pid: 5151, sessionId: sid, messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-fake0001', status: 'idle', name: 'Relay target', kind: 'interactive', entrypoint: 'claude-desktop', bridgeSessionId: 'RELAY-BRIDGE-SECRET' }));
    fs.writeFileSync(path.join(dirs.claudeSessions, '5151.0123abcd.key'), 'RELAY-KEY-SECRET');
    live.push({ sessionId: sid, status: 'idle', cwd: projectDir, name: 'Relay target', kind: 'interactive', pid: 5151 });
    try {
      const svc = service();
      const agent = await svc.get('claude', sid);
      expect(agent.send.map((s) => [s.mode, s.label])).toEqual([['queue', 'Send into the conversation'], ['fork', 'Copy into a new conversation']]);
      expect(agent.send[0]!.detail).toMatch(/through Claude Code.*the conversation the Claude app shows.*conversation's permissions, not Lattice Aspect's/);
      await expect(svc.send('claude', sid, { text: 'Hello from the OS', mode: 'queue', permission: 'read-only' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
      const sent = await settle(svc, (await svc.send('claude', sid, { text: 'Hello from the OS', mode: 'queue', permission: 'read-only', confirmed: true })).id);
      expect(sent).toMatchObject({ state: 'done', kind: 'queue', sessionId: sid, costUsd: 0.0135 });
      expect(sent.resultText).toContain('queued there');
      expect(sent.command).toContain('--tools SendMessage');
      expect(sent.command).toContain('--no-session-persistence');
      // the transcript names no mode yet: the relay stays manual, and the panel says a hold is possible
      expect(agent.permissionMode).toBeUndefined();
      expect(sent.command).toContain('--permission-mode manual');
      expect(sent.relayMode).toBe('manual');
      expect(agent.send[0]!.detail).toMatch(/may hold it for your approval first/);
      const page = svc.transcript('claude', sid, {});
      // Claude Code keeps the delivered message as a meta record; the transcript shows it as the user's own words, relayed
      expect(page.events.find((e) => e.relayed)).toMatchObject({ role: 'user', kind: 'text', text: 'Hello from the OS' });
      const label = '[Agent Planner (local), via Lattice Aspect]';
      const expectedPeer = svc.peerEpoch(sid);
      expect(expectedPeer).toMatch(/^[a-f0-9]{16}$/);
      const approved = await settle(svc, (await svc.deliver('claude', sid, { text: 'Reviewed words', mode: 'queue', permission: 'read-only', confirmed: true },
        { provenance: { kind: 'reviewed-agent', label }, reviewTarget: (a, peer) => {
          expect(a.key).toBe(agent.key);
          expect(peer).toBe(expectedPeer);
        } })).id);
      expect(approved).toMatchObject({ state: 'done', provenance: 'reviewed-agent', sessionId: sid });
      const received = svc.transcript('claude', sid, {}).events.find(e => e.text === label + '\n\nReviewed words');
      expect(received?.relayed).toBeUndefined();
      expect(received?.from).toBeTruthy();
      const registry = path.join(dirs.claudeSessions, '5151.json'), original = fs.readFileSync(registry, 'utf8');
      let reads = 0;
      try {
        await expect(svc.deliver('claude', sid, { text: 'Must stay unsent', mode: 'queue', permission: 'read-only', confirmed: true },
          { provenance: { kind: 'reviewed-agent', label }, reviewTarget: (_target, peer) => {
            if (peer !== expectedPeer) throw new Error('Peer changed after review');
            if (++reads === 1) fs.writeFileSync(registry, original.replace('fake0001', 'replacement0002'));
          } })).rejects.toThrow('Peer changed after review');
        expect(svc.transcript('claude', sid, {}).events.some(e => e.text?.includes('Must stay unsent'))).toBe(false);
      } finally { fs.writeFileSync(registry, original); }
      // the relay checks it passed the message on exactly; a changed message is reported, not hidden
      const altered = await settle(svc, (await svc.send('claude', sid, { text: 'Please RELAY_ALTER this', mode: 'queue', permission: 'read-only', confirmed: true })).id);
      expect(altered.state).toBe('failed');
      expect(altered.error).toMatch(/exactly as written/);
      // the conversation now runs in bypass mode (2026-10-04): the relay matches it, so Claude Code does not hold it
      writeDesktopTranscript(sid, 'Relay target', 'bypassPermissions');
      const svcBypass = service();
      const bypass = await svcBypass.get('claude', sid);
      expect(bypass.permissionMode).toBe('bypassPermissions');
      expect(bypass.send[0]!.detail).toMatch(/permission mode \(bypass\), so Claude Code passes it straight in/);
      const matched = await settle(svcBypass, (await svcBypass.send('claude', sid, { text: 'Hello again', mode: 'queue', permission: 'read-only', confirmed: true })).id);
      expect(matched).toMatchObject({ state: 'done', relayMode: 'bypassPermissions' });
      expect(matched.command).toContain('--permission-mode bypassPermissions');
      expect(matched.command).toContain('--tools SendMessage --allowedTools SendMessage');
      // neither the pipe nor the key reaches the browser
      const detail = await call(app, 'GET', `/api/agents/claude/${sid}`);
      for (const m of ['RELAY-KEY-SECRET', 'RELAY-BRIDGE-SECRET', 'cc-msg-fake0001']) expect(JSON.stringify(detail.json)).not.toContain(m);
    } finally {
      live.splice(0);
    }
    // once the session is not live, there is nothing to send into
    const svc = service();
    expect((await svc.get('claude', sid)).send.map((s) => s.mode)).toEqual(['fork']);
    await expect(svc.send('claude', sid, { text: 'too late', mode: 'queue', permission: 'read-only', confirmed: true })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('relays into a live session whose folder cannot be reached from here, and offers nothing that needs the folder', async () => {
    // the Claude app keeps folderless conversations under %APPDATA%\Claude, which only its own processes can open
    const hidden = process.env.APPDATA ? path.join(process.env.APPDATA, 'Claude', 'scratch-workspaces', `aos-test-${process.pid}-${Date.now()}`) : path.join(tmpDir('aos-gone-'), 'gone');
    expect(fs.existsSync(hidden)).toBe(false);
    const sid = cliId(311);
    const dir = path.join(dirs.claudeProjects, 'desktop-sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), [{ type: 'custom-title', customTitle: 'Scratch chat' }, { type: 'user', cwd: hidden, entrypoint: 'claude-desktop', timestamp: '2026-10-02T03:00:00Z', message: { role: 'user', content: 'Help me think' } }].map((l) => JSON.stringify(l)).join('\n') + '\n');
    writeAppRecord(appOrgDir(dirs.claudeApp), `${localId(311)}.json`, appRecord(311, { title: 'Scratch chat' }));
    fs.writeFileSync(path.join(dirs.claudeSessions, '6161.json'), JSON.stringify({ pid: 6161, sessionId: sid, messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-fake0002', status: 'idle', name: 'Scratch chat', kind: 'interactive', entrypoint: 'claude-desktop' }));
    live.push({ sessionId: sid, status: 'idle', cwd: hidden, name: 'Scratch chat', kind: 'interactive', pid: 6161 });
    try {
      const svc = service();
      const agent = await svc.get('claude', sid);
      expect(agent.app).toMatchObject({ sessionId: localId(311), current: true });
      expect(agent.send.map((s) => s.mode)).toEqual(['queue']);
      expect(agent.sendBlockedReason).toMatch(/can't be continued or copied here\. You can still send a message into it\. Continue it in the Claude app\.$/);
      if (process.platform === 'win32' && process.env.APPDATA) expect(agent.sendBlockedReason).toMatch(/^This conversation's folder is in the Claude app's private storage/);
      expect(agent.canOpenTerminal).toBe(false);
      const sent = await settle(svc, (await svc.send('claude', sid, { text: 'Hello from the OS', mode: 'queue', permission: 'read-only', confirmed: true })).id);
      expect(sent).toMatchObject({ state: 'done', kind: 'queue', cwd: hidden });
      expect(fs.existsSync(hidden)).toBe(false);
      await expect(svc.send('claude', sid, { text: 'fork it', mode: 'fork', permission: 'read-only', confirmed: true })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    } finally {
      live.splice(0);
    }
    // not live and no folder: nothing can be sent
    expect((await service().get('claude', sid)).send).toEqual([]);
  });

  it('reads the Claude app index from every folder it may be in, such as the Windows package folder', async () => {
    const packaged = path.join(tmpDir('aos-msix-'), 'claude-code-sessions');
    writeDesktopTranscript(cliId(321), 'Packaged conversation');
    writeAppRecord(appOrgDir(packaged), `${localId(321)}.json`, appRecord(321, { title: 'Packaged conversation' }));
    writeDesktopTranscript(cliId(322), 'Unpackaged conversation');
    writeAppRecord(appOrgDir(dirs.claudeApp), `${localId(322)}.json`, appRecord(322, { title: 'Unpackaged conversation' }));
    const both = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, { ...dirs, claudeApp: [packaged, dirs.claudeApp] }, async () => live);
    expect((await both.get('claude', cliId(321))).app).toMatchObject({ sessionId: localId(321), title: 'Packaged conversation', current: true });
    expect((await both.get('claude', cliId(322))).app).toMatchObject({ sessionId: localId(322), current: true });
    // the same folder twice, as a process inside the package sees it, maps each conversation once and the same way
    const twice = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, { ...dirs, claudeApp: [packaged, packaged] }, async () => live);
    expect((await twice.get('claude', cliId(321))).app).toMatchObject({ sessionId: localId(321), current: true });
    // a single folder knows only its own
    expect((await service().get('claude', cliId(321))).app).toBeUndefined();
  });

  it('passes the chosen model and reasoning level to each CLI and records them', async () => {
    const svc = service();
    await expect(svc.startNew({ provider: 'claude', projectId, text: 'x', permission: 'read-only', effort: 'ultra' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const c = await settle(svc, (await svc.startNew({ provider: 'claude', projectId, text: 'Tuned', permission: 'read-only', model: 'fable', effort: 'max' })).id);
    expect(c).toMatchObject({ state: 'done', model: 'fable', effort: 'max' });
    expect(c.command).toContain('--model fable --effort max');
    expect(await svc.get('claude', c.sessionId!)).toMatchObject({ model: 'fable', effort: 'max' });
    const next = await settle(svc, (await svc.send('claude', c.sessionId!, { text: 'Lighter', mode: 'continue', permission: 'read-only', model: 'sonnet', effort: 'low' })).id);
    expect(next).toMatchObject({ state: 'done', model: 'sonnet', effort: 'low' });
    expect(await svc.get('claude', c.sessionId!)).toMatchObject({ model: 'sonnet', effort: 'low' });
    expect(svc.transcript('claude', c.sessionId!, {}).meta).toMatchObject({ model: 'sonnet', effort: 'low' });
    const x = await settle(svc, (await headless(() => svc.startNew({ provider: 'codex', projectId, text: 'Tuned Codex', permission: 'read-only', model: 'gpt-6-astra', effort: 'ultra' }))).id);
    expect(x.command).toContain('-m gpt-6-astra -c model_reasoning_effort="ultra"');
    expect(await svc.get('codex', x.sessionId!)).toMatchObject({ model: 'gpt-6-astra', effort: 'ultra' });
    const q = await settle(svc, (await svc.send('codex', x.sessionId!, { text: 'queued', mode: 'queue', permission: 'read-only', model: 'gpt-6-astra', effort: 'ultra', confirmed: true })).id);
    expect(q.model).toBeUndefined();
    expect(q.command).not.toContain('gpt-6-astra');
  });

  it('offers documented aliases, models your sessions used and the Codex config default', () => {
    fs.writeFileSync(path.join(path.dirname(dirs.codexSessions), 'config.toml'), 'model = "gpt-6-astra"\nmodel_reasoning_effort = "ultra"\napi_key = "sk-should-never-leave"\n\n[profiles.fast]\nmodel = "gpt-5.6-luna"\n');
    const o = service().options();
    expect(o.claude.models.slice(0, 3).map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet']);
    expect(o.claude.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(o.codex).toMatchObject({ defaultModel: 'gpt-6-astra', defaultEffort: 'ultra' });
    expect(o.codex.models[0]).toMatchObject({ id: 'gpt-6-astra', label: 'GPT-6 Astra', source: 'config' });
    expect(o.codex.efforts).toContain('ultra');
    expect(o.codex.models.map((m) => m.id)).not.toContain('gpt-5.6-luna');
    expect(JSON.stringify(o)).not.toContain('sk-should-never-leave');
  });

  it('serves the agents API with validation and origin checks', async () => {
    const list = await call(app, 'GET', '/api/agents');
    expect(list.status).toBe(200);
    expect(list.json.agents.length).toBeGreaterThan(0);
    const one = list.json.agents.find((a: any) => a.provider === 'claude' && a.origin === 'agentic-os');
    const detail = await call(app, 'GET', `/api/agents/claude/${one.sessionId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.agent.key).toBe(one.key);
    const tx = await call(app, 'GET', `/api/agents/claude/${one.sessionId}/transcript`);
    expect(tx.status).toBe(200);
    expect(tx.json.events.length).toBeGreaterThan(0);
    expect((await call(app, 'GET', '/api/agents/claude/..%2F..%2Fsecrets/transcript')).status).toBe(404);
    expect((await call(app, 'GET', '/api/agents/gemini/abc12345/transcript')).status).toBe(404);
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: '', mode: 'continue' }, ownerAct(ctx))).status).toBe(400);
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'hi', mode: 'continue' }, { ...ownerAct(ctx), origin: 'https://evil.example' })).status).toBe(403);
    // the page key alone no longer sends or starts (2026-11-20): the owner's act carries the app's own Origin and this start's token
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'hi', mode: 'continue' })).status).toBe(403);
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'hi', mode: 'continue' }, { ...ownerAct(ctx), 'x-agentic-os-approval': 'from-an-earlier-start' })).status).toBe(403);
    expect((await call(app, 'POST', '/api/agents/new', { provider: 'claude', projectId: 'nope', text: 'x' })).status).toBe(403);
    expect((await call(app, 'POST', '/api/agents/new', { provider: 'claude', projectId: 'nope', text: 'x' }, ownerAct(ctx))).status).toBe(404);
    const sent = await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'Via the API', mode: 'continue' }, ownerAct(ctx));
    expect(sent.status).toBe(200);
    const settled = await waitFor(() => {
      const t = ctx.agents.getTurn(sent.json.id);
      return t && t.state !== 'running' ? t : undefined;
    });
    expect(settled.state).toBe('done');
    const opts = await call(app, 'GET', '/api/agents/options');
    expect(opts.status).toBe(200);
    expect(opts.json.claude.efforts).toContain('max');
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'hi', mode: 'continue', model: '--dangerously-skip-permissions' }, ownerAct(ctx))).status).toBe(400);
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/messages`, { text: 'hi', mode: 'continue', effort: 'ultra' }, ownerAct(ctx))).status).toBe(400);
    expect((await call(app, 'POST', `/api/agents/claude/${one.sessionId}/link`, { taskId: 'x', linked: true })).status).toBe(404);
  });
});
