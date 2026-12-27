import { vi } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
const fixture = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: fixture.inspect }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof ChildProcesses>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => { const child = actual.spawn(...args); child.kill = () => { throw Error('Termination forbidden in cooperative fixture'); }; return child; } };
});
import { afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, waitFor } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import type { RuntimeSink } from '../agents/managed/contract.js';

afterEach(() => { fixture.inspect.mockReset(); });
it.each(['codex', 'claude'] as const)('real %s transport invalidates delayed process observation during close', async provider => {
  const root = tmpDir('stab-late-'), binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, provider)], needsShell: false };
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, AOS_FIXTURE_ROOT: root, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root };
  const adapter = provider === 'codex' ? new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' }) : new ClaudeManagedAdapter(binary, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
  let release!: () => void;
  fixture.inspect.mockImplementation((pid: number) => new Promise(resolve => { release = () => resolve({ state: 'same', identity: { pid, executable: process.execPath, createdAt: 'synthetic-creation', observedAt: new Date().toISOString(), observed: 'same' } }); }));
  const processRecord = vi.fn(), sink: RuntimeSink = { process: processRecord, binding: () => undefined, acknowledged: () => undefined, event: () => undefined, request: () => { throw Error('No input expected'); }, resolved: () => undefined };
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'must not arrive', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, sink);
  await waitFor(() => fixture.inspect.mock.calls.length === 1);
  await handle.interrupt(); const closing = handle.close();
  if (provider === 'codex') await closing;
  release(); await closing; await handle.done;
  expect(processRecord).not.toHaveBeenCalled();
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(calls.some(c => c.method === 'turn/start' || c.type === 'user')).toBe(false);
});
