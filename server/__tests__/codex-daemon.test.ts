import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CodexDaemonClient, encodeFrame, FrameDecoder, type DaemonNotification } from '../agents/codex-daemon.js';
import { resolveBinary } from '../providers/common.js';
import { FAKE_DAEMON } from './fake-daemon.js';
import { fakeShim, tmpDir, waitFor } from './helpers.js';

describe('WebSocket frames for the Codex daemon', () => {
  it('masks client frames, and reads frames of every length class', () => {
    for (const len of [0, 5, 125, 126, 65535, 65536, 70000]) {
      const payload = crypto.randomBytes(len);
      const f = encodeFrame(payload, 0x2);
      expect(f[1]! & 0x80).toBe(0x80); // clients always mask
      const out = new FrameDecoder().push(f);
      expect(out).toHaveLength(1);
      expect(out[0]!.opcode).toBe(0x2);
      expect(out[0]!.payload.equals(payload)).toBe(true);
    }
  });

  it('joins fragments across chunks, with a control frame in between', () => {
    const server = (op: number, payload: string, fin = true) => Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, Buffer.byteLength(payload)]), Buffer.from(payload)]);
    const bytes = Buffer.concat([server(0x1, '{"a":', false), server(0x9, 'p'), server(0x0, '1}')]);
    const dec = new FrameDecoder();
    const got = [...dec.push(bytes.subarray(0, 3)), ...dec.push(bytes.subarray(3, 9)), ...dec.push(bytes.subarray(9))];
    expect(got.map((f) => [f.opcode, f.payload.toString()])).toEqual([
      [0x9, 'p'],
      [0x1, '{"a":1}'],
    ]);
  });
});

describe('Codex daemon client against a stand-in daemon', () => {
  const setup = () => {
    const base = tmpDir('aos-daemon-');
    const sessions = path.join(base, 'codex', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const shim = fakeShim(path.join(base, 'bin'), 'codex', `const argv = process.argv.slice(2);\n${FAKE_DAEMON}\nif (argv[0] === 'app-server' && argv[1] === 'proxy') fakeDaemon(); else process.exit(2);`);
    return { base, sessions, bin: resolveBinary(shim)! };
  };
  const withEnv = async (vars: Record<string, string>, fn: () => Promise<void>) => {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it('upgrades, starts a read-only thread, runs a turn and hears it complete', async () => {
    const { base, sessions, bin } = setup();
    await withEnv({ AGENTIC_OS_CODEX_SESSIONS: sessions }, async () => {
      const client = await CodexDaemonClient.connect(bin);
      try {
        const notes: DaemonNotification[] = [];
        client.onNotification((n) => notes.push(n));
        const started = await client.request('thread/start', { cwd: base, sandbox: 'read-only', approvalPolicy: 'never' });
        expect(started.thread.source).toBe('vscode');
        expect(started.sandbox).toEqual({ type: 'read-only' });
        await client.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'hello daemon' }] });
        await waitFor(() => notes.find((n) => n.method === 'turn/completed'));
        expect(notes.find((n) => n.method === 'item/completed')!.params.item.text).toBe('Daemon echo: hello daemon');
        await expect(client.request('no/such/method', {})).rejects.toThrow(/not in the fake/);
      } finally {
        client.close();
      }
    });
  });

  it('rejects when no daemon answers', async () => {
    const { sessions, bin } = setup();
    await withEnv({ AGENTIC_OS_CODEX_SESSIONS: sessions, FAKE_CODEX_DAEMON_DOWN: '1' }, async () => {
      await expect(CodexDaemonClient.connect(bin, { timeoutMs: 8000 })).rejects.toThrow(/fake daemon is down/);
    });
  });
});
