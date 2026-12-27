import { expect, it, vi } from 'vitest';
import { filetimeTicksToUnixNs, inspectProcessIdentity } from '../runtime-host/host-descriptor.js';
import { getProcessStartTime } from '../db/writer-lock.js';
import { prepareWindowsProcessHost, resolveRustBrokerBinaryPath } from './host.js';
import { decodeWindowsSelf, windowsSelf } from './windows-self.js';

const exe = 'C:\\Apps\\Lattice.exe';
const observation = { state: 'same', identity: { pid: 42, executablePath: exe, createdAtNs: '1704067200123456700' } } as const;

it('preserves all seven UTC fraction digits and the journal FILETIME for one process', () => {
  expect(decodeWindowsSelf(observation, 42, exe.toLowerCase())).toEqual({
    identity: { pid: 42, executable: exe, createdAt: '133485408001234567' },
    startTime: '2024-01-01T00:00:00.1234567Z',
  });
  expect(decodeWindowsSelf({ ...observation, identity: { ...observation.identity, createdAtNs: '1704067200000000100' } }, 42, exe)?.startTime)
    .toBe('2024-01-01T00:00:00.0000001Z');
});

it('rejects other processes, imprecise timestamps and uncertain observations', () => {
  for (const state of ['gone', 'reused', 'inaccessible'] as const) {
    expect(decodeWindowsSelf({ ...observation, state }, 42, exe)).toBeUndefined();
  }
  expect(decodeWindowsSelf({ state: 'same' }, 42, exe)).toBeUndefined();
  expect(decodeWindowsSelf(observation, 43, exe)).toBeUndefined();
  expect(decodeWindowsSelf(observation, 42, exe + '.other')).toBeUndefined();
  for (const createdAtNs of ['0', '133485408001234567', '1704067200123456701', 'NaN', '-100']) {
    expect(decodeWindowsSelf({ ...observation, identity: { ...observation.identity, createdAtNs } }, 42, exe)).toBeUndefined();
  }
});

it.skipIf(process.platform !== 'win32')('never records a mismatched or stale child in a restart descriptor', async () => {
  const expected = { pid: process.pid, executablePath: process.execPath, createdAtNs: observation.identity.createdAtNs };
  const inspect = vi.fn(async () => ({ state: 'same' as const, identity: expected }));
  const host = { health: () => ({ backend: 'rust-broker-5b' as const, ready: true, serviceVerified: true }), inspect };
  const read = () => inspectProcessIdentity(process.pid, { host, createdAtNs: expected.createdAtNs, executable: process.execPath });
  expect(await read()).toEqual({ createdAt: '133485408001234567', executable: process.execPath });
  for (const bad of [{ pid: process.pid + 1 }, { createdAtNs: '1704067200123456800' }, { executablePath: exe }]) {
    inspect.mockResolvedValueOnce({ state: 'same', identity: { ...expected, ...bad } });
    expect(await read()).toEqual({});
  }
  expect(inspect).toHaveBeenCalledTimes(4);
  for (const state of ['gone', 'reused'] as const) {
    expect(await inspectProcessIdentity(process.pid, {
      host: { ...host, inspect: async () => ({ state }) }, createdAtNs: expected.createdAtNs, executable: process.execPath,
    })).toEqual({});
  }
});

it.skipIf(process.platform !== 'win32' || !resolveRustBrokerBinaryPath())('agrees exactly with the OS writer lock query on Windows', async () => {
  const original = getProcessStartTime(process.pid);
  expect(original).toMatch(/\.\d{7}Z$/);
  const host = await prepareWindowsProcessHost({ backend: 'rust-broker-5b' });
  try {
    expect(windowsSelf()?.startTime).toBe(original);
    expect(windowsSelf()?.identity.pid).toBe(process.pid);
    const createdAtNs = filetimeTicksToUnixNs(windowsSelf()?.identity.createdAt);
    const inspect = vi.spyOn(host, 'inspect');
    const seen = await inspectProcessIdentity(process.pid, { host, createdAtNs, executable: process.execPath });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({ createdAt: windowsSelf()?.identity.createdAt, executable: windowsSelf()?.identity.executable });
    const other = await inspectProcessIdentity(process.pid, { host, createdAtNs: '1704067200123456700', executable: process.execPath });
    expect(other).toEqual({});
  } finally { await host.shutdown(); }
}, 20000);
