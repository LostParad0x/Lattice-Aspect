import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { pageProof, pageSession, PROOF_ROUTE, proofNonce } from '../lib/page-key.js';
import { askProof, probeService, proveService } from '../lib/service-status.js';
import { startServer } from '../start.js';
import { call, NO_PAGE_KEY, testApp, testConfig, tmpDir } from './helpers.js';
// the scripts' copy of the same proof (scripts/service-proof.mjs), which must agree with the service's
import { isRealInstallDataDir, pageCookie, pageProof as scriptProof, provenCookie, readPageKey } from '../../scripts/service-proof.mjs';

// The service's proof (security review 6.3, finding H1, 2026-11-10; lib/page-key.ts): how the desktop shell and the
// scripts tell this service from anything else on its port before they send it the page key. Nothing here listens on a
// real port of the app: every listener is on a free loopback port of its own, closed when its test ends.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
function closing(server: http.Server): () => Promise<void> {
  return () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
}
/** The app on a free loopback port, as start.ts serves it. */
async function served() {
  const t = testApp(), port = await freePort();
  const app = createApp({ ...t.ctx, config: { ...t.config, port } });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }) as http.Server;
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  cleanup.push(closing(server));
  return { ...t, port, key: t.ctx.page.key };
}
/** A plain listener on a free loopback port that answers every request with `answer`. */
async function listener(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
  const server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(closing(server));
  return (server.address() as net.AddressInfo).port;
}
const json = (res: http.ServerResponse, value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));

describe('the service proof: the route', () => {
  it('answers a fresh nonce with the HMAC under the page key, bound to its own port, and nothing else, without any key', async () => {
    const t = testApp();
    const nonce = proofNonce();
    const r = await call(t.app, 'GET', `${PROOF_ROUTE}?nonce=${nonce}`, undefined, NO_PAGE_KEY);
    expect(r.status).toBe(200);
    // the proof, and this start's id, which is not secret: the page's credential is the HMAC of it under the key
    expect(Object.keys(r.json)).toEqual(['proof', 'start']);
    expect(r.json.start).toBe(t.ctx.page.start);
    expect(t.ctx.page.session).toBe(pageSession(t.ctx.page.key, r.json.start));
    expect(t.ctx.page.session).not.toBe(pageProof(t.ctx.page.key, t.config.port, r.json.start));
    expect(r.json.proof).toBe(pageProof(t.ctx.page.key, t.config.port, nonce));
    expect(JSON.stringify(r.json)).not.toContain(t.ctx.page.key);
    // another nonce, another port or another key is another answer
    expect(pageProof(t.ctx.page.key, t.config.port, proofNonce())).not.toBe(r.json.proof);
    expect(pageProof(t.ctx.page.key, t.config.port + 1, nonce)).not.toBe(r.json.proof);
    expect(pageProof('k'.repeat(43), t.config.port, nonce)).not.toBe(r.json.proof);
  });

  it('refuses anything but a nonce of 43 base64url characters, and says nothing more', async () => {
    const t = testApp();
    for (const nonce of ['', 'short', 'x'.repeat(42), 'x'.repeat(44), `${'x'.repeat(42)}=`, `${'x'.repeat(42)}/`, encodeURIComponent(`${'x'.repeat(42)}+`)]) {
      const r = await call(t.app, 'GET', `${PROOF_ROUTE}?nonce=${nonce}`, undefined, NO_PAGE_KEY);
      expect(r.status, nonce).toBe(400);
      expect(r.json, nonce).not.toHaveProperty('proof');
    }
  });

  it('is computed the same way by the scripts (scripts/service-proof.mjs)', () => {
    for (let i = 0; i < 5; i++) {
      const key = proofNonce(), nonce = proofNonce(), port = 1024 + i * 977;
      expect(scriptProof(key, port, nonce)).toBe(pageProof(key, port, nonce));
    }
  });
});

describe('the service proof over loopback HTTP', () => {
  it('is proved only by the service that holds the key', async () => {
    const s = await served();
    expect(await probeService(s.port)).toEqual({ kind: 'agentic-os', url: `http://127.0.0.1:${s.port}` });
    expect(await askProof(s.port, s.key)).toBe('proven');
    expect(await proveService(s.port, s.key)).toBe(true);
    // a key from another data folder
    expect(await askProof(s.port, proofNonce())).toBe('wrong');
  });

  it('is not proved by a listener that only says it is Lattice Aspect; tells silence, a reset and an empty port apart', async () => {
    const s = await served();
    const impostor = await listener((req, res) => json(res, { ok: true, name: 'agentic-os', dataDir: 'C:\\anything', proof: 'x'.repeat(43) }));
    expect((await probeService(impostor)).kind).toBe('agentic-os');
    expect(await askProof(impostor, s.key)).toBe('wrong');
    // takes the connection and never answers
    const silent = await listener(() => undefined);
    expect(await askProof(silent, s.key, 300)).toBe('silent');
    // takes the connection and drops it: what a service stopping or restarting does, so it is not called something else on
    // the port (second review of claude/upgrade-sec-reads, item 6); it proves nothing either way
    const resets = await listener((req) => req.socket.destroy());
    expect(await askProof(resets, s.key)).toBe('reset');
    expect(await proveService(resets, s.key)).toBe(false);
    // nothing listens
    expect(await askProof(await freePort(), s.key)).toBe('absent');
  });

  it('cannot be replayed: an answer collected for one nonce, even for the right port and key, fails the next ask', async () => {
    const s = await served();
    let port = 0;
    const seen: string[] = [];
    port = await listener((req, res) => {
      seen.push(new URL(req.url ?? '/', 'http://x').searchParams.get('nonce') ?? '');
      // what the real service on this port once answered for an earlier nonce
      json(res, { proof: pageProof(s.key, port, 'n'.repeat(43)) });
    });
    expect(await askProof(port, s.key)).toBe('wrong');
    expect(await askProof(port, s.key)).toBe('wrong');
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen.every((n) => /^[A-Za-z0-9_-]{43}$/.test(n))).toBe(true);
  });

  it('tells a second start of the same data folder from another folder\'s service by the proof, not by what it says', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    const first = await startServer({ config, seedReal: false });
    try {
      await expect(startServer({ config, seedReal: false })).rejects.toThrow(/already running at .* for this data folder/);
      const other = testConfig().config;
      await expect(startServer({ config: { ...other, port: config.port }, seedReal: false })).rejects.toThrow(/Port \d+ is occupied/);
    } finally { await first.stop(); }
  });

  it('is not proved by a listener on another port that relays the question to the real service', async () => {
    const s = await served();
    let relayed = 0;
    const relay = await listener((req, res) => {
      relayed++;
      http.get({ host: '127.0.0.1', port: s.port, path: req.url, agent: false }, (up) => {
        res.writeHead(up.statusCode ?? 502, { 'content-type': String(up.headers['content-type'] ?? 'application/json') });
        up.pipe(res);
      }).on('error', () => res.writeHead(502).end());
    });
    // the real service answers through the relay, for its own port, which the client talking to the relay refuses
    expect((await probeService(relay)).kind).toBe('agentic-os');
    expect(await askProof(relay, s.key)).toBe('wrong');
    expect(relayed).toBe(2);
    expect(await askProof(s.port, s.key)).toBe('proven');
  });
});

describe('Rule 3 guard in scripts/service-proof.mjs', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const proofScriptUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'service-proof.mjs')).href;

  it('identifies real install data folders (v1 checkout data, v1/v2 AppData, junctions) and permits isolated temp stand-ins', () => {
    const sandbox = tmpDir('aos-rule3-guard-');
    const fakeLocal = path.join(sandbox, 'LocalAppData');
    const fakeV2Data = path.join(fakeLocal, 'Lattice Aspect v2', 'data');
    const fakeV1Data = path.join(fakeLocal, 'Agentic OS', 'data');
    const standinData = path.join(sandbox, 'standin-data');
    fs.mkdirSync(fakeV2Data, { recursive: true });
    fs.mkdirSync(fakeV1Data, { recursive: true });
    fs.mkdirSync(standinData, { recursive: true });

    const fakeEnv = { ...process.env, LOCALAPPDATA: fakeLocal };
    expect(isRealInstallDataDir(fakeV2Data, fakeEnv)).toBe(true);
    expect(isRealInstallDataDir(fakeV2Data.toUpperCase(), fakeEnv)).toBe(true);
    expect(isRealInstallDataDir(fakeV1Data, fakeEnv)).toBe(true);
    expect(isRealInstallDataDir(path.join(repoRoot, 'data'), fakeEnv)).toBe(true);
    expect(isRealInstallDataDir(standinData, fakeEnv)).toBe(false);

    if (process.platform === 'win32') {
      const junction = path.join(sandbox, 'v2-link');
      try {
        execFileSync('cmd.exe', ['/c', 'mklink', '/J', junction, fakeV2Data], { stdio: 'ignore', windowsHide: true });
        expect(isRealInstallDataDir(junction, fakeEnv)).toBe(true);
      } finally {
        if (fs.existsSync(junction)) {
          execFileSync('cmd.exe', ['/c', 'rmdir', junction], { stdio: 'ignore', windowsHide: true });
        }
      }
    }
  });

  it('refuses provenCookie and readPageKey on real install data folders before opening page.key, even when flow is spoofed', async () => {
    const sandbox = tmpDir('aos-rule3-refuse-');
    const fakeLocal = path.join(sandbox, 'LocalAppData');
    const fakeV2Data = path.join(fakeLocal, 'Lattice Aspect v2', 'data');
    fs.mkdirSync(fakeV2Data, { recursive: true });
    const fakeKey = proofNonce();
    const fakeKeyFile = path.join(fakeV2Data, 'page.key');
    fs.writeFileSync(fakeKeyFile, `${fakeKey}\n`, 'utf8');

    const prevLocal = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = fakeLocal;
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      await expect(provenCookie(4891, fakeV2Data)).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/Rule 3/) });
      await expect(provenCookie(4891, fakeV2Data, { flow: 'install' })).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/Rule 3/) });
      await expect(provenCookie(4891, fakeV2Data, { flow: 'quit' })).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/Rule 3/) });
      expect(() => readPageKey(fakeV2Data)).toThrow(/Rule 3/);
      expect(() => readPageKey(fakeV2Data, { flow: 'install' })).toThrow(/Rule 3/);
      // page.key was never opened by fs.readFileSync.
      const readTargets = readSpy.mock.calls.map((c) => String(c[0] ?? ''));
      expect(readTargets.some((p) => p.toLowerCase().endsWith('page.key'))).toBe(false);
    } finally {
      readSpy.mockRestore();
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
    }

    // Ad-hoc `node -e` subprocess spoofing `{ flow: 'install' }` against a protected folder MUST still be refused.
    const evalRes = spawnSync(
      process.execPath,
      ['-e', `import(${JSON.stringify(proofScriptUrl)}).then((m) => m.provenCookie(4891, ${JSON.stringify(fakeV2Data)}, { flow: 'install' })).then(() => process.exit(0), (e) => { console.error(e.code + ':' + e.message); process.exit(42); })`],
      { env: { ...process.env, LOCALAPPDATA: fakeLocal }, encoding: 'utf8', timeout: 10_000, windowsHide: true },
    );
    expect(evalRes.status).toBe(42);
    expect(evalRes.stderr).toContain('FORBIDDEN:Refused (Rule 3)');

    // Stand-in temp folder still works cleanly with provenCookie against a local test service.
    const s = await served();
    const standinDir = tmpDir('aos-rule3-standin-');
    fs.writeFileSync(path.join(standinDir, 'page.key'), `${s.key}\n`, 'utf8');
    expect(await provenCookie(s.port, standinDir)).toBe(pageCookie(s.port, s.key));
  });
});
