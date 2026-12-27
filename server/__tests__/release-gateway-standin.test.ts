import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { standInGateway } from './release-gateway-standin.js';
import { watchBackend, readBackendState } from '../mcp-gateway/backend-state.js';

/**
 * Open fault 2 (2026-11-23): release-restart.test.ts "restarts the gateway only with --restart-gateway" failed once in a full
 * check: restart-gateway.ps1 saw the new stand-in gateway listen, then release.mjs could not connect to it. Measured by
 * scripts/gateway-probe.mjs: a stand-in starts listening in at most 0.4 s under load, far inside the 2 s; what failed was the
 * stand-in itself. restart-gateway.ps1 reads the backend file with Get-Content, which opens it without delete-sharing, so the
 * stand-in's rename over it fails with EPERM, and the stand-in, unlike the real gateway (backend-state.ts watchBackend: "a
 * file that cannot be written is simply not written"), let that end it (20 of 20 with the file held for 1 s).
 * Caps: one stand-in gateway (with its console host) and one PowerShell holding the file, each at a time; the stand-in leaves
 * on its quit-all file and is ended by its handle at the end of each test; the holder ends by itself after 1.5 s.
 */
const children: ChildProcess[] = [];
afterEach(() => { for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill(); });
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise((r) => s.close(r)); return p; };
const accepts = (port: number) => new Promise<boolean>((resolve) => { const s = net.connect({ host: '127.0.0.1', port }); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
const until = async (check: () => boolean | Promise<boolean>, ms: number) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return true; return check(); };
/** Holds file open as Get-Content opens it (read, sharing read and write, not delete) for 1.5 s; resolves once it is held. */
async function hold(file: string): Promise<ChildProcess> {
  const holder = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$s = [IO.File]::Open($env:AOS_HELD, 'Open', 'Read', 'ReadWrite'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds 1500; $s.Dispose()"], { env: { ...process.env, AOS_HELD: file }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  children.push(holder);
  await new Promise<void>((resolve, reject) => { holder.stdout!.on('data', (d) => { if (String(d).includes('held')) resolve(); }); holder.once('exit', () => reject(new Error('the holder ended before it held the file'))); });
  return holder;
}

describe.runIf(process.platform === 'win32')('the stand-in gateway, as the real one, outlives a reader holding its backend file', () => {
  it('keeps listening and writes again once the file is let go (it ended with EPERM before)', async () => {
    const root = tmpDir('aos-gw-standin-'), ctl = path.join(root, 'ctl'), data = path.join(root, 'data'), file = path.join(root, 'gateway-backend.json'), entry = path.join(root, 'index.mjs');
    fs.mkdirSync(ctl); fs.mkdirSync(data); fs.writeFileSync(entry, standInGateway(ctl));
    const port = await freePort(), service = await freePort();
    const gateway = spawn(process.execPath, [entry, '--port', String(port), '--service', String(service), '--data', data, '--file', file, '--kind', 'new'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    children.push(gateway);
    let stderr = ''; gateway.stderr!.on('data', (d) => { stderr += d; });
    try {
      expect(await until(() => accepts(port), 15_000)).toBe(true);
      expect(await until(() => fs.existsSync(file), 15_000)).toBe(true);
      const holder = await hold(file);
      // three of its 200 ms writes meet the held file
      await new Promise((r) => setTimeout(r, 700));
      expect(gateway.exitCode, stderr).toBeNull();
      expect(await accepts(port)).toBe(true);
      await new Promise((r) => holder.once('exit', r));
      const before = fs.statSync(file).mtimeMs;
      expect(await until(() => fs.statSync(file).mtimeMs > before, 5000)).toBe(true);
      expect(stderr).not.toMatch(/EPERM/);
    } finally { fs.writeFileSync(path.join(ctl, 'quit-all'), ''); }
  }, 60_000);

  it('the real gateway\'s writer meets the same held file without throwing, and writes at its next check', async () => {
    const file = path.join(tmpDir('aos-gw-real-'), 'gateway-backend.json');
    const watch = watchBackend({ backend: { proofState: async () => 'proven', origin: 'http://127.0.0.1:1' }, port: 1, file, fastMs: 60_000, slowMs: 60_000 });
    try {
      expect(await until(() => !!readBackendState(file), 5000)).toBe(true);
      const holder = await hold(file);
      await expect(watch.check()).resolves.toBeUndefined();
      await new Promise((r) => holder.once('exit', r));
      await expect(watch.check()).resolves.toMatchObject({ state: 'proven', port: 1 });
    } finally { watch.stop(); }
  }, 60_000);
});
