import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeProbeCleanupError, removeOpenCodeProbeStage } from '../agents/managed/opencode-probe-cleanup.js';

const removalError = (code: string) => Object.assign(new Error('private path and secret diagnostic'), { code });

function stage() {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, '.opencode-isolation-'));
  const identity = fs.lstatSync(root, { bigint: true });
  const isCurrent = vi.fn(() => {
    const stat = fs.lstatSync(root, { bigint: true });
    return stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino && stat.birthtimeNs === identity.birthtimeNs;
  });
  fs.writeFileSync(path.join(root, 'generated.node'), 'fixture');
  return { root, isCurrent };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('OpenCode probe stage cleanup', () => {
  it('waits asynchronously and revalidates before retrying each transient removal failure', async () => {
    vi.useFakeTimers();
    const { root, isCurrent } = stage();
    const remove = vi.spyOn(fs.promises, 'rm')
      .mockRejectedValueOnce(removalError('EPERM'))
      .mockRejectedValueOnce(removalError('EBUSY'))
      .mockRejectedValueOnce(removalError('ENOTEMPTY'));
    const cleanup = removeOpenCodeProbeStage(root, isCurrent);
    const result = expect(cleanup).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(49);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(root)).toBe(true);
    await vi.runAllTimersAsync();
    await result;
    expect(remove).toHaveBeenCalledTimes(4);
    expect(isCurrent).toHaveBeenCalledTimes(4);
    for (const [index, removal] of remove.mock.invocationCallOrder.entries()) {
      expect(isCurrent.mock.invocationCallOrder[index]).toBeLessThan(removal);
    }
    expect(remove).toHaveBeenLastCalledWith(root, { recursive: true, force: true, maxRetries: 0 });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('reports a persistent lock after six attempts and 1.5 seconds of backoff', async () => {
    vi.useFakeTimers();
    const { root, isCurrent } = stage();
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValue(removalError('EPERM'));
    const start = performance.now();
    const cleanup = removeOpenCodeProbeStage(root, isCurrent);
    const result = expect(cleanup).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('Wait for Windows to release the temporary files and retry') });
    await vi.runAllTimersAsync();
    await result;
    await expect(cleanup).rejects.toBeInstanceOf(OpenCodeProbeCleanupError);
    await expect(cleanup).rejects.not.toThrow('private path and secret diagnostic');
    expect(remove).toHaveBeenCalledTimes(6);
    expect(isCurrent).toHaveBeenCalledTimes(6);
    expect(performance.now() - start).toBe(1_500);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('does not start a retry outside the elapsed cleanup window', async () => {
    vi.useFakeTimers();
    const { root, isCurrent } = stage();
    const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 1_975));
      throw removalError('EBUSY');
    });
    const result = expect(removeOpenCodeProbeStage(root, isCurrent)).rejects.toBeInstanceOf(OpenCodeProbeCleanupError);
    await vi.runAllTimersAsync();
    await result;
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('leaves a different directory at the same canonical path untouched between attempts', async () => {
    vi.useFakeTimers();
    const { root, isCurrent } = stage();
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(removalError('EPERM'));
    const result = expect(removeOpenCodeProbeStage(root, isCurrent)).rejects.toThrow('could not confirm ownership');
    await vi.advanceTimersByTimeAsync(0);
    const original = `${root}-original`;
    fs.renameSync(root, original);
    fs.mkdirSync(root);
    const sentinel = path.join(root, 'keep.txt');
    fs.writeFileSync(sentinel, 'replacement');
    await vi.runAllTimersAsync();
    await result;
    expect(isCurrent).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('replacement');
    expect(fs.existsSync(path.join(original, 'generated.node'))).toBe(true);
  });

  it('refuses a redirected stage before consulting the identity guard or trying removal', async () => {
    const { root, isCurrent } = stage();
    const original = `${root}-original`;
    fs.renameSync(root, original);
    fs.symlinkSync(original, root, 'junction');
    const remove = vi.spyOn(fs.promises, 'rm');
    await expect(removeOpenCodeProbeStage(root, isCurrent)).rejects.toThrow('could not confirm ownership');
    expect(isCurrent).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(original, 'generated.node'))).toBe(true);
  });

  it('reports other filesystem failures without retrying or exposing their diagnostics', async () => {
    const { root, isCurrent } = stage();
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValue(removalError('EACCES'));
    await expect(removeOpenCodeProbeStage(root, isCurrent)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Lattice Aspect could not remove the disposable OpenCode safety check folder. Check temporary directory access and retry. Nothing was sent.',
    });
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
