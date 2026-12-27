import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { pinRuntimeBinary } from '../agents/managed/binary-identity.js';
import { createOpenCodeIsolationCache } from '../agents/managed/opencode-isolation-cache.js';
import { OpenCodeProbeLaunchRefusal } from '../agents/managed/opencode-probe-access.js';
import { coded } from '../lib/http.js';
import { tmpDir } from './helpers.js';

const binary = { path: 'unused fixture', needsShell: false };
const pin = (identity: string) => Object.assign(() => {}, { identity, verify: async () => {} });

describe('OpenCode safety check cache', () => {
  it('gives a different owner the recorded folder reasons during backoff without starting another check', async () => {
    const cache = createOpenCodeIsolationCache(() => 10), executable = pin('storage-backoff');
    const message = 'ProgramData has a foreign owner. Local AppData has external skills.';
    const check = vi.fn(async (publish: (reason: string) => void) => { publish(message); throw new OpenCodeProbeLaunchRefusal(message); });
    const first = vi.fn(), later = vi.fn(), wait = vi.fn();
    await expect(cache(binary, executable, check, { onLocation: first })).rejects.toThrow(message);
    await expect(cache(binary, executable, check, { onLocation: later, onWait: wait })).rejects.toThrow(message);
    expect(first).toHaveBeenCalledExactlyOnceWith(message);
    expect(later).toHaveBeenCalledExactlyOnceWith(message);
    expect(wait).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
  });

  it('backs off a refusal before native discovery and retries when the delay ends', async () => {
    let time = 0;
    const cache = createOpenCodeIsolationCache(() => time), executable = pin('installed');
    const refusal = new OpenCodeProbeLaunchRefusal('External OpenCode settings could run before the check.');
    const check = vi.fn<() => Promise<void>>().mockRejectedValueOnce(refusal).mockResolvedValue(undefined);
    for (time of [0, 59_999]) {
      await expect(cache(binary, executable, check)).rejects.toMatchObject({ cause: refusal, message: expect.stringContaining('1970-01-01T00:01:00.000Z') });
    }
    expect(check).toHaveBeenCalledTimes(1);
    time = 60_000;
    await cache(binary, executable, check);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('shares a failing check and reports its original diagnostic up to the exact retry deadline', async () => {
    let time = Date.parse('2026-11-23T12:00:00.000Z');
    const cache = createOpenCodeIsolationCache(() => time), executable = pin('first');
    const diagnostic = coded('Windows still has the disposable folder open. Nothing was sent.', 'UNAVAILABLE');
    const check = vi.fn<() => Promise<void>>().mockRejectedValueOnce(diagnostic).mockResolvedValue(undefined);
    const expected = { cause: diagnostic, code: 'UNAVAILABLE', message: `${diagnostic.message} Send again at or after 2026-11-23T12:01:00.000Z to retry the check. To retry sooner, choose Quit in Lattice Aspect and reopen it, or select a different compatible OpenCode executable.` };
    const firstWait = vi.fn(), joinedWait = vi.fn(), immediate = vi.fn(), retryWait = vi.fn();
    const first = cache(binary, executable, check, { onWait: firstWait }), concurrent = cache(binary, executable, check, { onWait: joinedWait });
    const refused = Promise.all([expect(first).rejects.toMatchObject(expected), expect(concurrent).rejects.toMatchObject(expected)]);
    expect(firstWait).toHaveBeenCalledTimes(1);
    expect(joinedWait).toHaveBeenCalledTimes(1);
    const cachedOnly = () => new Error('No cached proof');
    await expect(cache(binary, executable, check, { cachedOnly, onWait: immediate })).rejects.toThrow('No cached proof');
    await refused;
    time += 59_999;
    await expect(cache(binary, executable, check, { onWait: immediate })).rejects.toMatchObject(expected);
    expect(check).toHaveBeenCalledTimes(1);
    time += 1;
    await cache(binary, executable, check, { onWait: retryWait });
    await cache(binary, executable, check, { cachedOnly, onWait: immediate });
    expect(retryWait).toHaveBeenCalledTimes(1);
    expect(immediate).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('checks another binary, changed prefix args, an in-place update, and the same binary after a service restart', async () => {
    const root = tmpDir('aos-opencode-cache-'), first = path.join(root, 'first.exe'), second = path.join(root, 'second.exe');
    for (const file of [first, second]) fs.writeFileSync(file, 'synthetic executable');
    const cache = createOpenCodeIsolationCache(() => 0);
    const firstBinary = { path: first, needsShell: false, prefixArgs: ['--fixture=first'] };
    const firstPin = await pinRuntimeBinary(firstBinary);
    const check = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('First check failed')).mockResolvedValue(undefined);
    await expect(cache(firstBinary, firstPin, check)).rejects.toThrow('First check failed');
    const otherBinary = { ...firstBinary, path: second };
    await cache(otherBinary, await pinRuntimeBinary(otherBinary), check);
    await cache({ ...firstBinary, prefixArgs: ['--fixture=second'] }, firstPin, check);
    expect(check).toHaveBeenCalledTimes(3);
    const restarted = createOpenCodeIsolationCache(() => 0);
    await restarted(firstBinary, firstPin, check);
    fs.writeFileSync(first, 'synthetic executable after updating');
    await cache(firstBinary, await pinRuntimeBinary(firstBinary), check);
    expect(check).toHaveBeenCalledTimes(5);
  });

  it('caps pending and cooling down identities and leaves their original retry delays in place', async () => {
    let time = 0;
    const cache = createOpenCodeIsolationCache(() => time);
    const diagnostic = new Error('Probe failed');
    const check = vi.fn<() => Promise<void>>().mockRejectedValue(diagnostic);
    const identities = Array.from({ length: 32 }, (_, index) => pin(`fixture-${index}`));
    for (const identity of identities) await expect(cache(binary, identity, check)).rejects.toHaveProperty('cause', diagnostic);
    const next = pin('new fixture');
    await expect(cache(binary, next, check)).rejects.toThrow('at its limit');
    await expect(cache(binary, identities[0]!, check)).rejects.toHaveProperty('cause', diagnostic);
    expect(check).toHaveBeenCalledTimes(32);
    time += 60_000;
    await expect(cache(binary, next, check)).rejects.toHaveProperty('cause', diagnostic);
    expect(check).toHaveBeenCalledTimes(33);
  });
});
