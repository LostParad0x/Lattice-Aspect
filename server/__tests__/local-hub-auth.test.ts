import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { createRemoteApp } from '../app.js';
import type { SecretProtector } from '../lib/dpapi.js';
import { HubAuth, validateHfToken } from '../local/hf-auth.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { localModelToolsFor } from '../local/agent-tools.js';
import { localDetector, localHardware } from '../local/routes.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { BackendDetector } from '../local/detect.js';
import { LOCAL_ACTIONS } from '../voice/local-actions.js';
import { LOCAL_MODEL_TOOLS } from '../../shared/local-agent-tools.js';
import { redactSecrets } from '../agents/redact.js';
import type { ManagedSession } from '../../shared/unified.js';

/**
 * Optional user-supplied Hugging Face token (Stage 2 + review hardening, 2026-11-24).
 *
 * Stand-in loopback servers and fake fixture tokens ONLY: nothing reaches the live network and no real token is ever
 * used. Verifies:
 *  - Token lives only in SecretStore (DPAPI-protected file under data/local-models/hf-token.json); HF_TOKEN env var is
 *    never read; raw token never appears on disk, in route responses, errors, manifests or logs.
 *  - Account summary exposes ONLY { name, role } from /api/whoami-v2 (never email, orgs, scopes or token).
 *  - L2: Write warnings trigger for BOTH classic write tokens AND fine-grained tokens with write scopes, and survive a
 *    service restart by re-deriving from /api/whoami-v2 when status is read.
 *  - Failed token replace keeps the previously saved token and account summary intact.
 *  - Public search, listing, header read and download stay strictly unauthenticated even with a token saved.
 *  - L3: A 403 from a storage host on a public repository sends NO token anywhere (no retry to Hub or storage).
 *  - Gated and private repositories send Authorization ONLY to the Hub origin on owner-page actions, strip it
 *    permanently on cross-origin redirects (both set downloads AND 1 MiB header reads across two loopback origins).
 *  - M1: Agent tool calls and voice actions on gated and private repositories send NO Authorization header even with a
 *    token saved, receive the plain gated/unauthenticated notice, and cannot read owner-authenticated cached listings.
 *  - L1 & L7: Paired devices through the remote door may read status, save, replace, check and clear the token behind
 *    all route guards (approval token, Origin, pause, 4 KiB body limit); unpaired devices are refused (401).
 *  - Auth routes enforce page key, approval token, Origin, pause gate and the local-models module switch.
 */

const GIB = 1024 ** 3;
const FAKE_TOKEN = 'hf_FakeStandInToken0123456789abcdef';
const FAKE_WRITE_TOKEN = 'hf_FakeWriteToken0123456789abcdef';
const FAKE_FG_WRITE_TOKEN = 'hf_FakeFineGrainedWriteToken012345';
const PUB_REPO = 'someone/public-GGUF', GATED_REPO = 'meta/gated-GGUF', PRIV_REPO = 'alice/private-GGUF';
const REV = 'd'.repeat(40);
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };

const dirs: string[] = [], servers: http.Server[] = [], libraries: ModelLibrary[] = [];
const prevEnvToken = process.env.HF_TOKEN;

afterEach(async () => {
  if (prevEnvToken === undefined) delete process.env.HF_TOKEN;
  else process.env.HF_TOKEN = prevEnvToken;
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* OS cleanup */ } }
});

const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'hfauth-')); dirs.push(d); return d; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Stand-in protector: base64-reverses ciphertext so plaintext never appears on disk. */
function fakeProtector(): SecretProtector {
  return {
    kind: 'windows-dpapi',
    protect: async (plain) => `enc:${Buffer.from(plain, 'utf8').reverse().toString('base64')}`,
    unprotect: async (cipher) => {
      if (!cipher.startsWith('enc:')) throw new Error('unreadable');
      return Buffer.from(cipher.slice(4), 'base64').reverse().toString('utf8');
    },
  };
}

function makeGguf(seed: number): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])],
    ['general.name', Buffer.concat([u32(8), str('StandIn 4B')])],
    ['llama.block_count', Buffer.concat([u32(4), u32(32)])],
    ['llama.context_length', Buffer.concat([u32(4), u32(131072)])],
    ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])],
    ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])],
    ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
  ];
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kv.length), ...kv.flatMap(([k, v]) => [str(k), v])]);
  return Buffer.concat([head, Buffer.from(Array.from({ length: 32_000 }, (_, i) => (i * seed + seed) & 0xff))]);
}

const PUB_BYTES = makeGguf(3);
const GATED_BYTES = makeGguf(5);
const PRIV_BYTES = makeGguf(7);

interface SeenReq { path: string; rawUrl: string; auth?: string; cookie?: string; range?: string }

async function startStandinPair(opts: { gatedStatus?: 200 | 401 | 403; publicStorageStatus?: 200 | 403 } = {}) {
  const storageSeen: SeenReq[] = [];
  const storage = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/', p = decodeURIComponent(rawUrl.split('?')[0]!);
    storageSeen.push({ path: p, rawUrl, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), ...(req.headers.range ? { range: req.headers.range } : {}) });
    if (p === '/blobs/public.gguf' && opts.publicStorageStatus && opts.publicStorageStatus !== 200) {
      res.writeHead(opts.publicStorageStatus).end();
      return;
    }
    const blob = p === '/blobs/public.gguf' ? PUB_BYTES : p === '/blobs/gated.gguf' ? GATED_BYTES : p === '/blobs/private.gguf' ? PRIV_BYTES : undefined;
    if (!blob) { res.writeHead(404).end(); return; }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), blob.length - 1) : blob.length - 1;
    const part = blob.subarray(start, end + 1);
    res.writeHead(m ? 206 : 200, { 'content-length': part.length, ...(m ? { 'content-range': `bytes ${start}-${end}/${blob.length}` } : {}) }).end(part);
  });
  servers.push(storage);
  const storagePort = await new Promise<number>(r => storage.listen(0, '127.0.0.1', () => r((storage.address() as AddressInfo).port)));
  const storageBase = `http://127.0.0.1:${storagePort}`;

  const hubSeen: SeenReq[] = [];
  const hub = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/', p = decodeURIComponent(rawUrl.split('?')[0]!);
    const auth = req.headers.authorization;
    hubSeen.push({ path: p, rawUrl, ...(auth ? { auth } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), ...(req.headers.range ? { range: req.headers.range } : {}) });
    const json = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    if (p === '/api/whoami-v2') {
      if (auth === `Bearer ${FAKE_TOKEN}`) {
        return void json({
          name: 'alice-dev', fullname: 'Alice Sensitive', email: 'alice@example.invalid', orgs: [{ name: 'secret-org' }],
          auth: { type: 'access_token', accessToken: { role: 'fineGrained', displayName: 'lattice-ro', fineGrained: { canReadGatedRepos: true, global: [], scoped: [{ entity: { type: 'user', name: 'alice-dev' }, permissions: ['repo.content.read'] }] } } },
        });
      }
      if (auth === `Bearer ${FAKE_WRITE_TOKEN}`) {
        return void json({ name: 'alice-dev', auth: { accessToken: { role: 'write' } } });
      }
      if (auth === `Bearer ${FAKE_FG_WRITE_TOKEN}`) {
        return void json({
          name: 'alice-dev',
          auth: { type: 'access_token', accessToken: { role: 'fineGrained', fineGrained: { canReadGatedRepos: true, global: [], scoped: [{ entity: { type: 'user', name: 'alice-dev' }, permissions: ['repo.content.read', 'repo.write'] }] } } },
        });
      }
      return void json({ error: 'Invalid username or password.' }, 401);
    }

    if (p === '/api/models') {
      return void json([
        { id: PUB_REPO, author: 'someone', gated: false, downloads: 100, likes: 10, pipeline_tag: 'text-generation', tags: ['gguf', 'license:mit'] },
        { id: GATED_REPO, author: 'meta', gated: 'manual', downloads: 50, likes: 5, pipeline_tag: 'text-generation', tags: ['gguf', 'license:llama3'] },
      ]);
    }

    if (p === `/api/models/${PUB_REPO}`) {
      return void json({ sha: REV, gated: false, tags: ['gguf', 'license:mit'], siblings: [{ rfilename: 'public-Q4_K_M.gguf', size: PUB_BYTES.length, lfs: { sha256: sha(PUB_BYTES), size: PUB_BYTES.length } }] });
    }
    if (p === `/api/models/${GATED_REPO}`) {
      return void json({ sha: REV, gated: 'manual', tags: ['gguf', 'license:llama3'], siblings: [{ rfilename: 'gated-Q4_K_M.gguf', size: GATED_BYTES.length, lfs: { sha256: sha(GATED_BYTES), size: GATED_BYTES.length } }] });
    }
    if (p === `/api/models/${PRIV_REPO}`) {
      if (auth !== `Bearer ${FAKE_TOKEN}`) return void json({ error: 'Invalid credentials in Authorization header' }, 401);
      return void json({ sha: REV, gated: false, private: true, tags: ['gguf'], siblings: [{ rfilename: 'private-Q4_K_M.gguf', size: PRIV_BYTES.length, lfs: { sha256: sha(PRIV_BYTES), size: PRIV_BYTES.length } }] });
    }

    // Resolve endpoints -> cross-origin redirect to storageBase (different port = different origin!) with presigned query
    if (p === `/${PUB_REPO}/resolve/${REV}/public-Q4_K_M.gguf`) {
      res.writeHead(302, { location: `${storageBase}/blobs/public.gguf?X-Amz-Signature=pub-presigned-sig`, 'x-linked-etag': `"${sha(PUB_BYTES)}"` }).end();
      return;
    }
    if (p === `/${GATED_REPO}/resolve/${REV}/gated-Q4_K_M.gguf`) {
      if (!auth) return void res.writeHead(401).end();
      if (auth !== `Bearer ${FAKE_TOKEN}`) return void res.writeHead(401).end();
      if (opts.gatedStatus && opts.gatedStatus !== 200) return void res.writeHead(opts.gatedStatus).end();
      res.writeHead(302, { location: `${storageBase}/blobs/gated.gguf?X-Amz-Signature=gated-presigned-sig`, 'x-linked-etag': `"${sha(GATED_BYTES)}"` }).end();
      return;
    }
    if (p === `/${PRIV_REPO}/resolve/${REV}/private-Q4_K_M.gguf`) {
      if (auth !== `Bearer ${FAKE_TOKEN}`) return void res.writeHead(401).end();
      res.writeHead(302, { location: `${storageBase}/blobs/private.gguf?X-Amz-Signature=priv-presigned-sig`, 'x-linked-etag': `"${sha(PRIV_BYTES)}"` }).end();
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(hub);
  const hubPort = await new Promise<number>(r => hub.listen(0, '127.0.0.1', () => r((hub.address() as AddressInfo).port)));
  return { hubBase: `http://127.0.0.1:${hubPort}`, storageBase, hubSeen, storageSeen };
}

describe('HubAuth SecretStore storage, write warnings, failed replace, and restart persistence', () => {
  it('stores token only in SecretStore, never reads HF_TOKEN from env, keeps old token on failed replace, and warns on classic & fine-grained write tokens across restarts', async () => {
    process.env.HF_TOKEN = 'hf_EnvVarTokenMustNeverBeRead99999';
    const dataDir = tmp();
    const s = await startStandinPair();
    const auth = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });

    // Env var is completely ignored
    expect(await auth.readyView()).toEqual({ state: 'none', account: null });
    expect(await auth.readyHasToken()).toBe(false);
    expect(await auth.authorizationFor(s.hubBase)).toBeUndefined();

    // Validation never echoes the token
    expect(validateHfToken('')).toMatch(/hf_/);
    expect(validateHfToken('not_a_token')).toMatch(/hf_/);
    expect(validateHfToken('hf_bad\r\nheader')).toMatch(/spaces or line breaks/);
    const rejectedBad = await auth.save('hf_BadTokenRejectedByServer123456').catch((e: unknown) => e as Error);
    expect(rejectedBad).toBeInstanceOf(Error);
    expect((rejectedBad as Error).message).toMatch(/401/);
    expect((rejectedBad as Error).message).not.toContain('hf_BadTokenRejectedByServer123456');
    expect(fs.existsSync(path.join(dataDir, 'local-models', 'hf-token.json'))).toBe(false);

    // Valid read-only fine-grained token: verified via whoami-v2, stored encrypted, summary holds ONLY { name, role }, no write warning
    const saved = await auth.save(FAKE_TOKEN);
    expect(saved).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    expect(JSON.stringify(saved)).not.toMatch(/email|org|fullname|lattice-ro|FakeStandInToken|canWrite/);

    // Disk file exists under data/local-models/hf-token.json and does NOT hold plaintext token
    const rawFile = fs.readFileSync(path.join(dataDir, 'local-models', 'hf-token.json'), 'utf8');
    expect(rawFile).not.toContain(FAKE_TOKEN);
    expect(rawFile).toContain('"cipher"');

    // Failed replace (401 from whoami-v2 AND malformed token) MUST keep the old token and account summary intact
    const badReplace = await auth.save('hf_BadReplacementTokenRejected401').catch((e: unknown) => e as Error);
    expect(badReplace).toBeInstanceOf(Error);
    expect((badReplace as Error).message).toMatch(/401/);
    expect((badReplace as Error).message).not.toContain('hf_BadReplacementTokenRejected401');
    await expect(auth.save('not-a-valid-token')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(auth.view()).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    expect(await auth.authorizationFor(s.hubBase)).toBe(`Bearer ${FAKE_TOKEN}`);

    // Origin guard inside HubAuth: returns Bearer ONLY for exact allowedOrigin
    expect(await auth.authorizationFor(s.storageBase)).toBeUndefined();
    expect(await auth.authorizationFor('https://evil.example')).toBeUndefined();

    // L2: Fine-grained token WITH write permissions triggers the write warning, AND survives a restart when status is read
    const fgWriteView = await auth.save(FAKE_FG_WRITE_TOKEN);
    expect(fgWriteView).toEqual({
      state: 'saved',
      account: { name: 'alice-dev', role: 'fineGrained' },
      note: expect.stringMatching(/write access.*read-only fine-grained/),
    });
    expect(JSON.stringify(fgWriteView)).not.toMatch(/canWrite|repo\.write/);

    // Simulate service restart (brand-new HubAuth on the same dataDir): status read re-checks whoami-v2 and restores the write warning
    s.hubSeen.length = 0;
    const afterRestartFg = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    // Paused status read makes zero network requests
    expect(await afterRestartFg.readyView({ allowNetwork: false })).toEqual({ state: 'saved', account: null });
    expect(s.hubSeen).toHaveLength(0);
    // Normal status read checks whoami-v2 and restores { name, role } + write warning
    expect(await afterRestartFg.readyView()).toEqual({
      state: 'saved',
      account: { name: 'alice-dev', role: 'fineGrained' },
      note: expect.stringMatching(/write access.*read-only fine-grained/),
    });
    expect(s.hubSeen.filter(r => r.path === '/api/whoami-v2')).toHaveLength(1);

    // L2: Classic write token also produces the warning and survives a restart
    const writeView = await afterRestartFg.save(FAKE_WRITE_TOKEN);
    expect(writeView).toMatchObject({ state: 'saved', account: { name: 'alice-dev', role: 'write' }, note: expect.stringMatching(/write access.*read-only fine-grained/) });
    const afterRestartClassic = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    expect(await afterRestartClassic.readyView()).toMatchObject({ state: 'saved', account: { name: 'alice-dev', role: 'write' }, note: expect.stringMatching(/write access.*read-only fine-grained/) });

    // Clear removes file and account summary
    expect(afterRestartClassic.clear()).toEqual({ state: 'none', account: null });
    expect(fs.existsSync(path.join(dataDir, 'local-models', 'hf-token.json'))).toBe(false);
    expect(await afterRestartClassic.authorizationFor(s.hubBase)).toBeUndefined();
  });

  it('redacts hf_ tokens in redactSecrets as defense-in-depth', () => {
    expect(redactSecrets(`leaked ${FAKE_TOKEN} in log`)).toBe('leaked [redacted token] in log');
  });
});

describe('Public vs gated/private access, L3 storage-403 guard, and two-origin cross-origin redirect isolation', () => {
  it('keeps public search, listing, header and download strictly unauthenticated even with a token saved', async () => {
    const s = await startStandinPair();
    const dataDir = tmp(), folder = tmp();
    const hubAuth = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    await hubAuth.save(FAKE_TOKEN);
    s.hubSeen.length = 0;

    const lib = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.hubBase, hubHosts: ['127.0.0.1'], hubTestRedirectOrigins: [s.storageBase], hubAuth });
    libraries.push(lib);
    lib.addFolder(folder);

    await lib.hubSearch('public', 'downloads');
    const opened = await lib.hubOpen(PUB_REPO, { ownerPage: true });
    expect(opened.listing.gated).toBe(false);
    expect(opened.header?.facts?.architecture).toBe('llama');
    await lib.startSet({ repo: PUB_REPO, revision: REV, folder, files: [{ path: 'public-Q4_K_M.gguf', bytes: PUB_BYTES.length, sha256: sha(PUB_BYTES) }] }, { ownerPage: true });
    await lib.settledSet();
    expect(lib.setView()?.state).toBe('done');

    // ZERO requests to either Hub or storage carried Authorization or Cookie
    expect(s.hubSeen.length).toBeGreaterThanOrEqual(4);
    expect(s.hubSeen.some(r => r.auth || r.cookie)).toBe(false);
    expect(s.storageSeen.some(r => r.auth || r.cookie)).toBe(false);
  });

  it('L3: a 403 from a storage host on a public repository sends NO token anywhere', async () => {
    const s = await startStandinPair({ publicStorageStatus: 403 });
    const dataDir = tmp(), folder = tmp();
    const hubAuth = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    await hubAuth.save(FAKE_TOKEN);
    s.hubSeen.length = 0;
    s.storageSeen.length = 0;

    const lib = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.hubBase, hubHosts: ['127.0.0.1'], hubAuth });
    libraries.push(lib);
    lib.addFolder(folder);

    await lib.startSet({ repo: PUB_REPO, revision: REV, folder, files: [{ path: 'public-Q4_K_M.gguf', bytes: PUB_BYTES.length, sha256: sha(PUB_BYTES) }] }, { ownerPage: true });
    await lib.settledSet();
    expect(lib.setView()?.state).toBe('failed');
    expect(lib.setView()?.detail).toMatch(/The server answered 403/);
    expect(lib.setView()?.detail).not.toMatch(/gated|token/i);
    // Exactly one unauthenticated request to Hub, one unauthenticated request to storage; ZERO retries with token
    expect(s.hubSeen.filter(r => r.path === `/${PUB_REPO}/resolve/${REV}/public-Q4_K_M.gguf`)).toHaveLength(1);
    expect(s.hubSeen.some(r => r.auth || r.cookie)).toBe(false);
    expect(s.storageSeen).toHaveLength(1);
    expect(s.storageSeen.some(r => r.auth || r.cookie)).toBe(false);
  });

  it('sends Authorization ONLY to the Hub origin on owner-page gated/private opens (1 MiB header read end-to-end across two loopback origins) and downloads, stripping it permanently on cross-origin redirects', async () => {
    const s = await startStandinPair();
    const dataDir = tmp(), folder = tmp();
    const hubAuth = new HubAuth({ dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    await hubAuth.save(FAKE_TOKEN);
    s.hubSeen.length = 0;

    const lib = new ModelLibrary({ dataDir, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.hubBase, hubHosts: ['127.0.0.1'], hubTestRedirectOrigins: [s.storageBase], hubAuth });
    libraries.push(lib);
    lib.addFolder(folder);

    // 1. First-megabyte header read end-to-end against two loopback origins (gated & private)
    const gatedOpened = await lib.hubOpen(GATED_REPO, { ownerPage: true });
    expect(gatedOpened.listing.gated).toBe('manual');
    expect(gatedOpened.header?.facts?.architecture).toBe('llama');
    expect(gatedOpened.header?.facts?.contextLength).toBe(131072);
    expect(s.hubSeen.filter(r => r.path === `/api/models/${GATED_REPO}`).every(r => !r.auth)).toBe(true);
    const gatedHeaderHub = s.hubSeen.filter(r => r.path === `/${GATED_REPO}/resolve/${REV}/gated-Q4_K_M.gguf` && !!r.range);
    expect(gatedHeaderHub).toHaveLength(1);
    expect(gatedHeaderHub[0]!.auth).toBe(`Bearer ${FAKE_TOKEN}`);
    const gatedHeaderStorage = s.storageSeen.filter(r => r.path === '/blobs/gated.gguf' && !!r.range);
    expect(gatedHeaderStorage).toHaveLength(1);
    expect(gatedHeaderStorage[0]!.auth).toBeUndefined();
    expect(gatedHeaderStorage[0]!.cookie).toBeUndefined();

    const privOpened = await lib.hubOpen(PRIV_REPO, { ownerPage: true });
    expect(privOpened.listing.private).toBe(true);
    expect(privOpened.header?.facts?.architecture).toBe('llama');
    const privHeaderHub = s.hubSeen.filter(r => r.path === `/${PRIV_REPO}/resolve/${REV}/private-Q4_K_M.gguf` && !!r.range);
    expect(privHeaderHub).toHaveLength(1);
    expect(privHeaderHub[0]!.auth).toBe(`Bearer ${FAKE_TOKEN}`);
    const privHeaderStorage = s.storageSeen.filter(r => r.path === '/blobs/private.gguf' && !!r.range);
    expect(privHeaderStorage).toHaveLength(1);
    expect(privHeaderStorage[0]!.auth).toBeUndefined();
    expect(privHeaderStorage[0]!.cookie).toBeUndefined();

    // 2. Owner-page gated set download: unauthenticated first -> 401 -> authenticated retry to Hub ONLY -> stripped on redirect
    s.hubSeen.length = 0;
    s.storageSeen.length = 0;
    await lib.startSet({ repo: GATED_REPO, revision: REV, folder, files: [{ path: 'gated-Q4_K_M.gguf', bytes: GATED_BYTES.length, sha256: sha(GATED_BYTES) }] }, { ownerPage: true });
    await lib.settledSet();
    expect(lib.setView()?.state).toBe('done');
    const gatedHubReqs = s.hubSeen.filter(r => r.path === `/${GATED_REPO}/resolve/${REV}/gated-Q4_K_M.gguf`);
    expect(gatedHubReqs.map(r => !!r.auth)).toEqual([false, true]);
    const gatedStorageReqs = s.storageSeen.filter(r => r.path === '/blobs/gated.gguf');
    expect(gatedStorageReqs).toHaveLength(1);
    expect(gatedStorageReqs[0]!.auth).toBeUndefined();
    expect(gatedStorageReqs[0]!.cookie).toBeUndefined();

    // 3. Owner-page private set download
    await lib.startSet({ repo: PRIV_REPO, revision: REV, folder, files: [{ path: 'private-Q4_K_M.gguf', bytes: PRIV_BYTES.length, sha256: sha(PRIV_BYTES) }] }, { ownerPage: true });
    await lib.settledSet();
    expect(lib.setView()?.state).toBe('done');
    const privStorageReqs = s.storageSeen.filter(r => r.path === '/blobs/private.gguf');
    expect(privStorageReqs).toHaveLength(1);
    expect(privStorageReqs[0]!.auth).toBeUndefined();

    // 4. Manifests and views contain zero token, zero account name, zero presigned query
    const gatedNote = fs.readFileSync(path.join(folder, 'meta--gated-GGUF', '.agentic-os-set.json'), 'utf8');
    const privNote = fs.readFileSync(path.join(folder, 'alice--private-GGUF', '.agentic-os-set.json'), 'utf8');
    for (const blob of [gatedNote, privNote, JSON.stringify(lib.setView()), JSON.stringify(lib.download())]) {
      expect(blob).not.toContain(FAKE_TOKEN);
      expect(blob).not.toContain('alice-dev');
      expect(blob).not.toContain('presigned-sig');
      expect(blob).not.toMatch(/authorization|bearer/i);
    }

    // 5. Differentiated 403 error when user has not accepted gated terms (never echoes token)
    const s403 = await startStandinPair({ gatedStatus: 403 });
    const data403 = tmp(), folder403 = tmp();
    const auth403 = new HubAuth({ dataDir: data403, protector: fakeProtector(), hubBase: s403.hubBase });
    await auth403.save(FAKE_TOKEN);
    const lib403 = new ModelLibrary({ dataDir: data403, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s403.hubBase, hubHosts: ['127.0.0.1'], hubAuth: auth403 });
    libraries.push(lib403);
    lib403.addFolder(folder403);
    await lib403.startSet({ repo: GATED_REPO, revision: REV, folder: folder403, files: [{ path: 'gated-Q4_K_M.gguf', bytes: GATED_BYTES.length, sha256: sha(GATED_BYTES) }] }, { ownerPage: true });
    await lib403.settledSet();
    expect(lib403.setView()?.state).toBe('failed');
    expect(lib403.setView()?.detail).toMatch(/403.*Accept the repository's terms/);
    expect(lib403.setView()?.detail).not.toContain(FAKE_TOKEN);
  });
});

describe('M1: Agents and voice stay strictly unauthenticated even with a token saved', () => {
  it('sends NO Authorization header for agent tool calls or voice actions on gated and private repositories', async () => {
    const s = await startStandinPair();
    const h = testApp();
    const hubAuth = new HubAuth({ dataDir: h.config.dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    await hubAuth.save(FAKE_TOKEN);
    h.ctx.localHubAuth = hubAuth;
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.hubBase, hubHosts: ['127.0.0.1'], hubTestRedirectOrigins: [s.storageBase], hubAuth });
    libraries.push(lib);
    h.ctx.localModels = lib;
    localHardware(h.ctx, { read: async () => null, latest: () => null } as unknown as HardwareProfiler);
    localDetector(h.ctx, { check: async () => null, latest: () => null, busy: () => false } as unknown as BackendDetector);

    // Owner opens private repo first to populate owner cache — agents/voice must STILL not be able to read it
    const ownerPriv = await lib.hubOpen(PRIV_REPO, { ownerPage: true });
    expect(ownerPriv.listing.private).toBe(true);
    s.hubSeen.length = 0;
    s.storageSeen.length = 0;

    // 1. Agent tools on gated & private repos
    const fakeSession = { id: 'sess-m1', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const origGet = h.ctx.agents.managed?.get?.bind(h.ctx.agents.managed);
    if (h.ctx.agents.managed) {
      h.ctx.agents.managed.get = (id: string) => (id === fakeSession.id ? fakeSession : origGet?.(id));
    }
    const tools = localModelToolsFor(h.ctx, fakeSession, { networkGranted: true });
    const openTool = tools.find(t => t.name === 'local_models_open')!;
    const downloadTool = tools.find(t => t.name === 'local_models_download')!;
    const runOpts = { callId: 'c-m1', signal: new AbortController().signal };

    const agentGatedOpen = await openTool.run({ repo: GATED_REPO }, runOpts);
    const agentGatedText = typeof agentGatedOpen === 'string' ? agentGatedOpen : JSON.stringify(agentGatedOpen);
    const agentGatedParsed = JSON.parse(agentGatedText) as { gated?: unknown; pick?: unknown; choices?: Array<{ offered?: boolean }> };
    expect(agentGatedParsed.gated).toBe('manual');
    expect(agentGatedParsed.pick).toBeNull();
    expect(agentGatedParsed.choices?.[0]?.offered).toBe(false);
    expect(agentGatedText).not.toContain(FAKE_TOKEN);

    // "Can it run here?" (2026-11-24): a repository Hugging Face will not list without a sign-in is answered, never with the token
    const agentPriv = JSON.stringify(await openTool.run({ repo: PRIV_REPO }, runOpts));
    // a private repository reads as one that is not there (L1, review of 2026-11-24): the same words whatever is saved
    expect(agentPriv).toMatch(/Not found on Hugging Face: no public repository has that name/);
    expect(agentPriv).not.toContain(FAKE_TOKEN);
    await expect(downloadTool.run({ repo: GATED_REPO, revision: REV, choice: '/gated-Q4_K_M' }, runOpts)).rejects.toThrow(/gated|BAD_REQUEST/i);
    await expect(downloadTool.run({ repo: PRIV_REPO, revision: REV, choice: '/private-Q4_K_M' }, runOpts)).rejects.toThrow(/PROVIDER_REFUSED/);

    // 2. Voice actions on gated & private repos
    const voiceEnv = { ctx: h.ctx, confirming: false } as Parameters<(typeof LOCAL_ACTIONS)[number]['run']>[0];
    const vOpen = LOCAL_ACTIONS.find(a => a.name === 'local_models_open')!;
    const vDownload = LOCAL_ACTIONS.find(a => a.name === 'local_models_download')!;

    const voiceGatedOpen = await vOpen.run(voiceEnv, { repo: GATED_REPO } as never) as { status: string; say: string; data?: { pick?: unknown } };
    expect(voiceGatedOpen.status).toBe('answer');
    expect(voiceGatedOpen.say).toMatch(/until you accept its terms\. The owner must accept its terms on Hugging Face first/i);
    expect(voiceGatedOpen.data?.pick).toBeUndefined();

    const voicePrivOpen = await vOpen.run(voiceEnv, { repo: PRIV_REPO } as never) as { status: string; say: string };
    expect([voicePrivOpen.status, voicePrivOpen.say]).toEqual(['answer', expect.stringMatching(/^I can't tell yet\./)]);

    const voiceGatedDl = await vDownload.run(voiceEnv, { repo: GATED_REPO, revision: REV, choice: '/gated-Q4_K_M' } as never) as { status: string };
    expect(voiceGatedDl.status).toBe('refused');

    const voicePrivDl = await vDownload.run(voiceEnv, { repo: PRIV_REPO, revision: REV, choice: '/private-Q4_K_M' } as never) as { status: string };
    expect(voicePrivDl.status).toBe('refused');

    // 3. Direct unauthenticated startSet (without ownerPage) also sends NO Authorization header
    const folder = tmp();
    lib.addFolder(folder);
    await lib.startSet({ repo: GATED_REPO, revision: REV, folder, files: [{ path: 'gated-Q4_K_M.gguf', bytes: GATED_BYTES.length, sha256: sha(GATED_BYTES) }] });
    await lib.settledSet();
    expect(lib.setView()?.state).toBe('failed');
    expect(lib.setView()?.detail).toMatch(/401.*gated or private/);

    // ZERO requests from any agent tool, voice action, or non-owner set carried Authorization
    expect(s.hubSeen.length).toBeGreaterThan(0);
    expect(s.hubSeen.some(r => !!r.auth)).toBe(false);
    expect(s.storageSeen.some(r => !!r.auth)).toBe(false);
  });
});

describe('Auth routes, L1 remote door, L7 body limit, L9 pause, module switch, and zero exposure', () => {
  it('enforces page key, approval token, Origin, pause gate, body limit, module switch, and exposes nothing sensitive', async () => {
    const s = await startStandinPair();
    const h = testApp();
    const hubAuth = new HubAuth({ dataDir: h.config.dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    h.ctx.localHubAuth = hubAuth;
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.hubBase, hubHosts: ['127.0.0.1'], hubAuth });
    libraries.push(lib);
    h.ctx.localModels = lib;
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };

    // Missing page key / approval token / Origin -> 403 on all mutating routes
    for (const badHeaders of [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }]) {
      expect((await call(h.app, 'POST', '/api/local/models/hub/auth', { token: FAKE_TOKEN }, badHeaders)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/auth/check', {}, badHeaders)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/models/hub/auth/clear', {}, badHeaders)).status).toBe(403);
    }

    // L7: Oversized body (> 4 KiB) on POST /api/local/models/hub/auth -> 413 TOO_LARGE
    const big = await call(h.app, 'POST', '/api/local/models/hub/auth', { token: 'hf_' + 'a'.repeat(5000) }, owner);
    expect(big.status).toBe(413);
    expect(big.json).toMatchObject({ code: 'TOO_LARGE' });

    // Paused: save and check refused with PAUSED (no network); clear allowed
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/models/hub/auth', { token: FAKE_TOKEN }, owner)).json).toMatchObject({ code: 'PAUSED' });
    expect((await call(h.app, 'POST', '/api/local/models/hub/auth/check', {}, owner)).json).toMatchObject({ code: 'PAUSED' });
    expect((await call(h.app, 'POST', '/api/local/models/hub/auth/clear', {}, owner)).status).toBe(200);
    await h.ctx.pause.setLevel('off', 'test');

    // Save, GET, Check: return ONLY state + { name, role }, never the token
    const saved = await call(h.app, 'POST', '/api/local/models/hub/auth', { token: FAKE_TOKEN }, owner);
    expect(saved.status).toBe(200);
    expect(saved.json).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    const got = await call(h.app, 'GET', '/api/local/models/hub/auth');
    expect(got.status).toBe(200);
    expect(got.json).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    expect(JSON.stringify(got.json)).not.toContain(FAKE_TOKEN);
    const checked = await call(h.app, 'POST', '/api/local/models/hub/auth/check', {}, owner);
    expect(checked.status).toBe(200);
    expect(checked.json).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });

    // L9: While paused, even an owner-page hub/files read sends no Authorization header
    s.hubSeen.length = 0;
    await h.ctx.pause.setLevel('hold', 'test');
    const pausedPriv = await call(h.app, 'POST', '/api/local/models/hub/files', { repo: PRIV_REPO }, owner);
    expect(pausedPriv.status).toBe(409);
    expect(pausedPriv.json).toMatchObject({ code: 'PROVIDER_REFUSED' });
    expect(s.hubSeen.some(r => !!r.auth)).toBe(false);
    await h.ctx.pause.setLevel('off', 'test');

    // Agent tools & voice actions: zero auth tools exist, and status/search/open responses never contain token or account details
    expect(LOCAL_MODEL_TOOLS.some(n => /auth|token/i.test(n))).toBe(false);
    expect(LOCAL_ACTIONS.some(a => /auth|token/i.test(a.name))).toBe(false);
    localHardware(h.ctx, { read: async () => null, latest: () => null } as unknown as HardwareProfiler);
    localDetector(h.ctx, { check: async () => null, latest: () => null, busy: () => false } as unknown as BackendDetector);
    const fakeSession = { id: 'sess-1', provider: 'claude', config: { policy: 'standard', access: 'standard', approvals: 'trusted', network: 'on' } } as unknown as ManagedSession;
    const origGet = h.ctx.agents.managed?.get?.bind(h.ctx.agents.managed);
    if (h.ctx.agents.managed) {
      h.ctx.agents.managed.get = (id: string) => (id === fakeSession.id ? fakeSession : origGet?.(id));
    }
    const tools = localModelToolsFor(h.ctx, fakeSession, { networkGranted: true });
    expect(tools.some(t => /auth|token/i.test(t.name))).toBe(false);
    const statusTool = tools.find(t => t.name === 'local_models_status')!;
    const searchTool = tools.find(t => t.name === 'local_models_search')!;
    const openTool = tools.find(t => t.name === 'local_models_open')!;
    const statusOut = JSON.stringify(await statusTool.run({}, { callId: 'c1', signal: new AbortController().signal }));
    const searchOut = JSON.stringify(await searchTool.run({ term: 'public' }, { callId: 'c2', signal: new AbortController().signal }));
    const openOut = JSON.stringify(await openTool.run({ repo: GATED_REPO }, { callId: 'c3', signal: new AbortController().signal }));

    // Voice actions with token saved: zero token or account details in spoken text or data
    const voiceEnv = { ctx: h.ctx, confirming: false } as Parameters<(typeof LOCAL_ACTIONS)[number]['run']>[0];
    const vStatus = JSON.stringify(await LOCAL_ACTIONS.find(a => a.name === 'local_models_status')!.run(voiceEnv, {} as never));
    const vSearch = JSON.stringify(await LOCAL_ACTIONS.find(a => a.name === 'local_models_search')!.run(voiceEnv, { term: 'public' } as never));
    const vOpen = JSON.stringify(await LOCAL_ACTIONS.find(a => a.name === 'local_models_open')!.run(voiceEnv, { repo: GATED_REPO } as never));

    for (const out of [statusOut, searchOut, openOut, vStatus, vSearch, vOpen]) {
      expect(out).not.toContain(FAKE_TOKEN);
      expect(out).not.toContain('alice-dev');
      expect(out).not.toContain('fineGrained');
      expect(out).not.toMatch(/bearer/i);
    }

    // Clear works even while paused
    await h.ctx.pause.setLevel('hold', 'test');
    const cleared = await call(h.app, 'POST', '/api/local/models/hub/auth/clear', {}, owner);
    expect(cleared.status).toBe(200);
    expect(cleared.json).toEqual({ state: 'none', account: null });

    // Module switch: when local-models is off, all four auth routes return MODULE_OFF and ctx.localHubAuth is undefined
    const offApp = testApp({ modulesOff: ['local-models'] });
    expect(offApp.ctx.localHubAuth).toBeUndefined();
    const offOwner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': offApp.ctx.orchestration.approvalToken };
    expect((await call(offApp.app, 'GET', '/api/local/models/hub/auth')).json).toMatchObject({ code: 'MODULE_OFF' });
    expect((await call(offApp.app, 'POST', '/api/local/models/hub/auth', { token: FAKE_TOKEN }, offOwner)).json).toMatchObject({ code: 'MODULE_OFF' });
    expect((await call(offApp.app, 'POST', '/api/local/models/hub/auth/check', {}, offOwner)).json).toMatchObject({ code: 'MODULE_OFF' });
    expect((await call(offApp.app, 'POST', '/api/local/models/hub/auth/clear', {}, offOwner)).json).toMatchObject({ code: 'MODULE_OFF' });
  });

  it('L1: paired remote-door devices may save, replace, read and clear the token; unpaired devices and unguarded calls are refused', async () => {
    const s = await startStandinPair();
    const t = testApp();
    const hubAuth = new HubAuth({ dataDir: t.config.dataDir, protector: fakeProtector(), hubBase: s.hubBase });
    t.ctx.localHubAuth = hubAuth;
    const clientDir = path.join(t.root, 'client-build');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><title>Stand-in</title>');
    const door = createRemoteApp(t.ctx, { clientDir });

    const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', ORIGIN = `https://${HOST}`;
    const approval = t.ctx.orchestration.approvalToken;
    const localOwner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': approval };
    const viaDoor = async (method: string, url: string, opts: { body?: unknown; cookie?: string; origin?: string | null; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = {
        host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https',
        'tailscale-user-login': LOGIN, 'tailscale-user-name': 'Owner',
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.origin === null || (method === 'GET' && opts.origin === undefined) ? {} : { origin: opts.origin ?? ORIGIN }),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
    };

    // Enable remote door
    expect((await call(t.app, 'POST', '/api/remote/switch', { enabled: true }, localOwner)).status).toBe(200);

    // 1. Unpaired device cannot read, save, check or clear the token (401 REMOTE_UNPAIRED)
    for (const [m, p, body] of [['GET', '/api/local/models/hub/auth', undefined], ['POST', '/api/local/models/hub/auth', { token: FAKE_TOKEN }], ['POST', '/api/local/models/hub/auth/check', {}], ['POST', '/api/local/models/hub/auth/clear', {}]] as const) {
      const r = await viaDoor(m, p, { ...(body !== undefined ? { body } : {}), headers: { 'x-agentic-os-approval': approval } });
      expect(r.status).toBe(401);
      expect(r.json).toMatchObject({ code: 'REMOTE_UNPAIRED' });
    }
    expect(await hubAuth.readyHasToken()).toBe(false);

    // Pair a device
    const pair = await viaDoor('POST', '/api/remote/pair', { body: { name: 'iPad' } });
    expect((await call(t.app, 'POST', `/api/remote/pairings/${pair.json.pairingId}/approve`, undefined, localOwner)).status).toBe(200);
    const claim = await viaDoor('GET', `/api/remote/claim/${pair.json.pairingId}`, { headers: { 'x-agentic-os-claim': pair.json.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const doorPage = { cookie, headers: { 'x-agentic-os-approval': approval } };

    // 2. Paired device still must pass Origin and approval token guards
    expect((await viaDoor('POST', '/api/local/models/hub/auth', { cookie, body: { token: FAKE_TOKEN } })).status).toBe(403);
    expect((await viaDoor('POST', '/api/local/models/hub/auth', { ...doorPage, origin: null, body: { token: FAKE_TOKEN } })).status).toBe(403);
    expect((await viaDoor('POST', '/api/local/models/hub/auth', { ...doorPage, origin: 'https://evil.example', body: { token: FAKE_TOKEN } })).status).toBe(403);
    expect(await hubAuth.readyHasToken()).toBe(false);

    // 3. Paired device MAY save a token (200), returning only state + { name, role }
    const doorSave = await viaDoor('POST', '/api/local/models/hub/auth', { ...doorPage, body: { token: FAKE_TOKEN } });
    expect(doorSave.status).toBe(200);
    expect(doorSave.json).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    expect(JSON.stringify(doorSave.json)).not.toContain(FAKE_TOKEN);
    expect(await hubAuth.authorizationFor(s.hubBase)).toBe(`Bearer ${FAKE_TOKEN}`);

    // 4. Paired device MAY read status (never returning the token)
    const doorGet = await viaDoor('GET', '/api/local/models/hub/auth', { cookie });
    expect(doorGet.status).toBe(200);
    expect(doorGet.json).toEqual({ state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } });
    expect(JSON.stringify(doorGet.json)).not.toContain(FAKE_TOKEN);

    // 5. Paired device MAY replace the token
    const doorReplace = await viaDoor('POST', '/api/local/models/hub/auth', { ...doorPage, body: { token: FAKE_WRITE_TOKEN } });
    expect(doorReplace.status).toBe(200);
    expect(doorReplace.json).toMatchObject({ state: 'saved', account: { name: 'alice-dev', role: 'write' }, note: expect.stringMatching(/write access/) });
    expect(await hubAuth.authorizationFor(s.hubBase)).toBe(`Bearer ${FAKE_WRITE_TOKEN}`);

    // 6. Paired device MAY clear the token
    const doorClear = await viaDoor('POST', '/api/local/models/hub/auth/clear', { ...doorPage, body: {} });
    expect(doorClear.status).toBe(200);
    expect(doorClear.json).toEqual({ state: 'none', account: null });
    expect(await hubAuth.readyHasToken()).toBe(false);
  });
});
