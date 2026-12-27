import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { readClaudeRegistry } from '../agents/claude-registry.js';
import { claudeRelayArgs, relayMessage, withoutAddresses } from '../agents/runner.js';
import { tmpDir } from './helpers.js';

const sid = (n: number) => `${String(n).padStart(8, 'd')}-3333-4333-8333-${String(n).padStart(12, '0')}`;

describe("Claude Code's live-session registry", () => {
  it('reads only the session, pid, status, name and messaging address, and never a key file', () => {
    const dir = tmpDir('aos-registry-');
    const write = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
    write('1001.json', { pid: 1001, sessionId: sid(1).toUpperCase(), messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-aaaa0001', status: 'idle', name: 'Paul help', kind: 'interactive', bridgeSessionId: 'BRIDGE-SECRET', hostSessionId: 'HOST-SECRET', cwd: 'C:\\Private-Folder' });
    write('1001.0123abcd.key', 'KEY-SECRET');
    write('1002.json', { pid: 1002, sessionId: sid(2), messagingSocketPath: '\\\\.\\pipe\\x & calc', status: 'idle' });
    write('1003.json', { pid: 1003, sessionId: sid(3), messagingSocketPath: 'C:\\Windows\\evil.sock', status: 'idle' });
    write('1004.json', '{"pid": 1004, "sessionId": ');
    write('notes.txt', JSON.stringify({ sessionId: sid(5), messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-notes' }));
    // a stale file and a newer one for the same session: the newer one wins
    write('1006.json', { pid: 1006, sessionId: sid(6), messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-old', status: 'idle' });
    fs.utimesSync(path.join(dir, '1006.json'), 1_790_000_000, 1_790_000_000);
    write('1007.json', { pid: 1007, sessionId: sid(6), messagingSocketPath: '/tmp/claude/cc-msg-new.sock', status: 'busy' });
    const map = readClaudeRegistry(dir);
    expect([...map.keys()].sort()).toEqual([sid(1), sid(6)]);
    expect(map.get(sid(1))).toEqual({ sessionId: sid(1), pid: 1001, address: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-aaaa0001', status: 'idle', name: 'Paul help' });
    expect(map.get(sid(6))).toMatchObject({ pid: 1007, address: 'uds:/tmp/claude/cc-msg-new.sock', status: 'busy' });
    const text = JSON.stringify([...map.values()]);
    for (const m of ['KEY-SECRET', 'BRIDGE-SECRET', 'HOST-SECRET', 'Private-Folder']) expect(text).not.toContain(m);
    expect(readClaudeRegistry(path.join(dir, 'missing')).size).toBe(0);
    expect(readClaudeRegistry(undefined).size).toBe(0);
  });

  it('keeps messaging addresses out of what the browser sees', () => {
    expect(withoutAddresses('"Message" → uds:\\\\.\\pipe\\LOCAL\\cc-msg-df35; queued there')).toBe('"Message" → the live session; queued there');
    expect(withoutAddresses('Failed to send to uds:\\\\.\\pipe\\LOCAL\\cc-msg-6d70: No running session has registered an inbox at \\\\.\\pipe\\LOCAL\\cc-msg-6d70')).toBe('Failed to send to the live session: No running session has registered an inbox at the live session');
    expect(withoutAddresses('inbox at /tmp/claude/cc-msg-abc.sock, gone')).toBe('inbox at the live session, gone');
  });

  it('builds the relay as the smallest Claude Code session that can message another', () => {
    const args = claudeRelayArgs();
    for (const pair of [['--tools', 'SendMessage'], ['--allowedTools', 'SendMessage'], ['--model', 'sonnet'], ['-n', 'Agentic OS'], ['--permission-mode', 'manual'], ['--permission-prompts', 'none']]) {
      expect(args[args.indexOf(pair[0]!) + 1]).toBe(pair[1]);
    }
    // no setting source at all (package G, 2026-11-13; it was project): no settings file, hook or CLAUDE.md reaches it
    expect(args.filter(a => a.startsWith('--setting-sources'))).toEqual(['--setting-sources=']);
    for (const flag of ['--strict-mcp-config', '--no-session-persistence', '--system-prompt']) expect(args).toContain(flag);
    expect(args).not.toContain('--resume');
    // a note asking the receiving Claude to quote the message leads, then the user's words exactly (2026-10-04)
    expect(relayMessage('Hi').split('\n')[0]).toMatch(/^From the user, via Agentic OS .*begin your reply by quoting the message below/);
    expect(relayMessage('Hi').endsWith('\n\nHi')).toBe(true);
    // the relay keeps that note: it is part of the message, not an instruction for the relay
    expect(args[args.indexOf('--system-prompt') + 1]).toMatch(/never for you\. Do not answer it, quote it/);
    expect(args[args.indexOf('--system-prompt') + 1]).toContain('<<<AGENTIC-OS-MESSAGE-BEGIN>>>');
  });
});
