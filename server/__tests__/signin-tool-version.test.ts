import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyVersionReader, ASK_AGAIN_MS, ASK_MS } from '../platform/signin/tool-version.js';

/** Google sends Antigravity's Gemini limits only to a request that names a version of agy, and a new workspace had none
 * until it had run an Antigravity turn (2026-12-17: the toolbar showed the Claude limits alone). */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const agy = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-version-')); dirs.push(dir);
  const file = path.join(dir, 'agy.exe'); fs.writeFileSync(file, 'x');
  return { path: file } as never;
};
const says = (stdout: string, definitive = true) => vi.fn(async () => ({ stdout, definitive }));

describe('agy\'s version for the usage request', () => {
  it('asks the installed agy when no turn here has recorded a version', async () => {
    const bin = agy();
    for (const printed of ['1.5.32\n', 'agy 1.5.32\r\n', 'agy version 1.5.32 (stable)\n']) {
      const probe = says(printed);
      expect(await agyVersionReader({ recorded: () => undefined, installed: async () => bin, probe })()).toBe('1.5.32');
      expect(probe).toHaveBeenCalledExactlyOnceWith(bin, expect.any(Object), ASK_MS, expect.any(AbortSignal));
    }
  });
  it('starts nothing when a version is recorded, when agy is not installed, or without a way to find it', async () => {
    const probe = says('9.9.9'), installed = vi.fn(async () => agy());
    expect(await agyVersionReader({ recorded: () => '1.5.14', installed, probe })()).toBe('1.5.14');
    expect(await agyVersionReader({ recorded: () => 'agy version 1.5.14 (stable)', installed, probe })()).toBe('1.5.14');
    expect(installed).not.toHaveBeenCalled();
    expect(await agyVersionReader({ recorded: () => undefined, installed: async () => undefined, probe })()).toBeUndefined();
    expect(await agyVersionReader({ recorded: () => undefined, probe })()).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });
  it('caches a successful version for this executable and reads a replacement once', async () => {
    let bin = agy();
    const probe = says('agy 1.5.32'), read = agyVersionReader({ recorded: () => undefined, installed: async () => bin, probe });
    expect(await read()).toBe('1.5.32');
    expect(await read()).toBe('1.5.32');
    expect(probe).toHaveBeenCalledTimes(1);
    bin = agy();
    probe.mockResolvedValueOnce({ stdout: 'agy 1.5.33', definitive: true });
    expect(await read()).toBe('1.5.33');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('ignores a version printed before an error or timeout and waits an hour even when there was output', async () => {
    const bin = agy(), probe = says('agy 1.5.32', false);
    const read = agyVersionReader({ recorded: () => undefined, installed: async () => bin, probe });
    expect(await read()).toBeUndefined();
    expect(await read()).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('does not start the command if the reading is switched off while resolving the binary', async () => {
    const probe = says('1.5.32'), control = new AbortController(), bin = agy();
    const read = agyVersionReader({ recorded: () => undefined, installed: async () => { control.abort(); return bin; }, probe });
    expect(await read(control.signal)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('retries after opt-out interrupted the command', async () => {
    const bin = agy(), control = new AbortController(), probe = says('1.5.32');
    probe.mockImplementationOnce(async () => { control.abort(); return { stdout: '', definitive: false }; });
    const read = agyVersionReader({ recorded: () => undefined, installed: async () => bin, probe });
    expect(await read(control.signal)).toBeUndefined();
    expect(await read()).toBe('1.5.32');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('leaves an agy that gave no version alone for an hour, and asks at once when it is replaced', async () => {
    let t = 1_000, bin = agy();
    const probe = says('', false), read = agyVersionReader({ recorded: () => undefined, installed: async () => bin, probe, now: () => t });
    expect(await read()).toBeUndefined();
    t += ASK_AGAIN_MS - 1;
    expect(await read()).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
    t += 1;
    expect(await read()).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
    bin = agy(); // an update on disk
    probe.mockResolvedValueOnce({ stdout: '1.6.0', definitive: true });
    expect(await read()).toBe('1.6.0');
  });
});
