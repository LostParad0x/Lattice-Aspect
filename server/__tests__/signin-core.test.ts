import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStoredSignIn, SIGNIN_LIMITS, type SignInDeps, type StoredSignInFile, type StoredSignInSpec } from '../platform/signin/core.js';

// The one module allowed to read a sign-in a tool already holds (docs/DECISIONS.md, 2026-11-10). These tests are the
// proof of its limits: it reads only when turned on, sends only to the provider's own hosts, never renews, and the
// sign-in never comes back out. Everything here is a fixture in a temporary home; no real tool's file is touched.
const TOKEN = 'fixture-sign-in-AAAA1111bbbb2222CCCC3333';
const spec: StoredSignInSpec = {
  id: 'standin', tool: 'Stand-in',
  stores: [{ env: 'STANDIN_HOME', home: ['.standin'], name: 'auth.json', token: ['oauth', 'accessToken'], expiresAt: ['oauth', 'expiresAt'], facts: { plan: ['oauth', 'plan'], account: ['account', 'id'] } }],
  hosts: ['api.standin.example'],
};
const homes: string[] = [];
function home(doc?: unknown, raw?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
  homes.push(dir);
  if (doc !== undefined || raw !== undefined) {
    fs.mkdirSync(path.join(dir, '.standin'));
    fs.writeFileSync(path.join(dir, '.standin', 'auth.json'), raw ?? JSON.stringify(doc));
  }
  return dir;
}
const signedIn = (extra: Record<string, unknown> = {}) => ({ oauth: { accessToken: TOKEN, refreshToken: 'fixture-refresh-never-used', plan: 'max', ...extra }, account: { id: 'acct_1' } });
type Call = { url: string; init: RequestInit };
function fetcher(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: URL | string, init: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const deps = (dir: string, over: Partial<SignInDeps> = {}): SignInDeps => ({ allowed: () => true, home: dir, env: {}, now: () => 1_800_000_000_000, version: '9.9.9', ...over });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('reading is off until the user turns it on', () => {
  it('opens nothing and asks nothing while the provider is off', async () => {
    const dir = home(signedIn());
    const read = vi.spyOn(fs.promises, 'readFile');
    const stat = vi.spyOn(fs.promises, 'stat');
    const f = fetcher(() => json({}));
    const h = await openStoredSignIn(spec, deps(dir, { allowed: () => false, fetch: f.fn }));
    expect(h.state).toBe('off');
    expect(h.reason).toMatch(/is off/);
    expect(h.facts).toEqual({});
    expect((await h.get('https://api.standin.example/usage')).ok).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(0);
  });
});

describe('what it finds on the PC', () => {
  it('says there is no sign-in when the tool has none', async () => {
    const h = await openStoredSignIn(spec, deps(home()));
    expect(h.state).toBe('none');
    expect(h.reason).toMatch(/Sign in with Stand-in itself/);
  });
  it('says unreadable for a file with no token, bad JSON, or a file too large', async () => {
    expect((await openStoredSignIn(spec, deps(home({ oauth: {} })))).state).toBe('unreadable');
    expect((await openStoredSignIn(spec, deps(home(undefined, '{not json')))).state).toBe('unreadable');
    const big = home(undefined, JSON.stringify({ oauth: { accessToken: TOKEN }, pad: 'x'.repeat(SIGNIN_LIMITS.fileBytes) }));
    expect((await openStoredSignIn(spec, deps(big))).state).toBe('none');
  });
  it('uses the folder the tool\'s own environment variable names', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-env-'));
    homes.push(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'auth.json'), JSON.stringify(signedIn()));
    const h = await openStoredSignIn(spec, deps(home(), { env: { STANDIN_HOME: elsewhere } }));
    expect(h.state).toBe('ready');
  });
  it('ignores a spec whose folder or file name is not a plain name', async () => {
    const dir = home(signedIn());
    for (const bad of [{ home: ['..', '.standin'], name: 'auth.json' }, { home: ['.standin'], name: '..\\auth.json' }, { home: ['C:'], name: 'auth.json' }]) {
      const h = await openStoredSignIn({ ...spec, stores: [{ ...(spec.stores[0] as StoredSignInFile), env: undefined, ...bad }] }, deps(dir));
      expect(h.state).toBe('none');
    }
  });
  it('reads only the facts the spec names, and never the refresh token', async () => {
    const h = await openStoredSignIn(spec, deps(home(signedIn())));
    expect(h.state).toBe('ready');
    expect(h.facts).toEqual({ plan: 'max', account: 'acct_1' });
    const leak = await openStoredSignIn({ ...spec, stores: [{ ...(spec.stores[0] as StoredSignInFile), facts: { same: ['oauth', 'accessToken'] } }] }, deps(home(signedIn())));
    expect(leak.facts).toEqual({});
  });
});

describe('an expired sign-in is reported, never renewed', () => {
  it('refuses and asks nothing, whatever form the expiry takes', async () => {
    for (const expiresAt of [1_700_000_000_000, 1_700_000_000, '2023-11-14T22:13:20Z']) {
      const f = fetcher(() => json({}));
      const h = await openStoredSignIn(spec, deps(home(signedIn({ expiresAt })), { fetch: f.fn }));
      expect(h.state).toBe('expired');
      expect(h.reason).toMatch(/this app never does/);
      expect((await h.get('https://api.standin.example/usage')).ok).toBe(false);
      expect(f.calls).toHaveLength(0);
    }
  });
  it('is ready while the expiry is ahead', async () => {
    const h = await openStoredSignIn(spec, deps(home(signedIn({ expiresAt: 1_900_000_000_000 }))));
    expect(h.state).toBe('ready');
    expect(h.expiresAt).toBe(1_900_000_000_000);
  });
});

describe('where the sign-in may be sent', () => {
  it('sends it to the provider\'s own host over https, as a GET, with this app\'s own User-Agent and no redirect following', async () => {
    const f = fetcher(() => json({ five_hour: { utilization: 42 } }));
    const h = await openStoredSignIn(spec, deps(home(signedIn()), { fetch: f.fn }));
    const a = await h.get('https://api.standin.example/usage', { 'x-extra': '1' });
    expect(a).toEqual({ ok: true, status: 200, json: { five_hour: { utilization: 42 } } });
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0]!;
    expect(url).toBe('https://api.standin.example/usage');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(init.body).toBeUndefined();
    const sent = init.headers as Record<string, string>;
    expect(sent.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent['User-Agent']).toBe('AgenticOS/9.9.9 (usage reading)');
    expect(sent['x-extra']).toBe('1');
  });
  it('refuses every other destination without asking', async () => {
    const f = fetcher(() => json({}));
    const h = await openStoredSignIn(spec, deps(home(signedIn()), { fetch: f.fn }));
    for (const url of ['https://evil.example/usage', 'http://api.standin.example/usage', 'https://api.standin.example.evil.example/usage', 'https://user:pw@api.standin.example/usage', 'https://API.standin.example.:8443@evil.example/', 'not an address', 'file:///C:/x']) {
      const a = await h.get(url);
      expect(a.ok, url).toBe(false);
    }
    expect(f.calls).toHaveLength(0);
  });
  it('refuses a caller that tries to set Authorization, Cookie or User-Agent', async () => {
    const f = fetcher(() => json({}));
    const h = await openStoredSignIn(spec, deps(home(signedIn()), { fetch: f.fn }));
    for (const name of ['Authorization', 'cookie', 'User-Agent', 'Proxy-Authorization', 'Host']) expect((await h.get('https://api.standin.example/usage', { [name]: 'x' })).ok, name).toBe(false);
    expect((await h.get('https://api.standin.example/usage', { 'x-a': 'line\r\nbreak' })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
  it('does not follow a redirect, so the sign-in is not sent on', async () => {
    const f = fetcher(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } }));
    const h = await openStoredSignIn(spec, deps(home(signedIn()), { fetch: f.fn }));
    const a = await h.get('https://api.standin.example/usage');
    expect(a.ok).toBe(false);
    expect(a.error).toMatch(/redirect/);
    expect(f.calls).toHaveLength(1);
  });
  it('reports a refusal, an error status, an oversized or a non-JSON answer in plain words', async () => {
    const cases: Array<[Response, RegExp]> = [
      [json({}, 401), /did not accept the sign-in/],
      [json({}, 500), /^Stand-in answered with an error \(500\)\.$/],
      [new Response('x'.repeat(SIGNIN_LIMITS.answerBytes + 1), { status: 200 }), /more than a usage answer/],
      [new Response('<html>', { status: 200 }), /not a usage reading/],
    ];
    for (const [res, words] of cases) {
      const f = fetcher(() => res);
      const h = await openStoredSignIn(spec, deps(home(signedIn()), { fetch: f.fn }));
      const a = await h.get('https://api.standin.example/usage');
      expect(a.ok).toBe(false);
      expect(a.error).toMatch(words);
    }
  });
});

describe('the sign-in never comes back out', () => {
  it('is not in the handle, an answer, an error, or anything written to the console', async () => {
    const spoken: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { spoken.push(util.format(...args)); });
    const dir = home(signedIn());
    const seen: string[] = [];
    const answers: Array<() => Response | Promise<Response>> = [
      () => json({ echoed: `Bearer ${TOKEN}`, nested: { t: TOKEN } }),
      () => new Response(`denied for ${TOKEN}`, { status: 500 }),
      () => { throw new Error(`connect failed with header Bearer ${TOKEN}`); },
      () => new Response(`not json ${TOKEN}`, { status: 200 }),
    ];
    for (const answer of answers) {
      const f = fetcher(answer);
      const h = await openStoredSignIn(spec, deps(dir, { fetch: f.fn }));
      seen.push(JSON.stringify(h), util.inspect(h, { depth: 6, showHidden: true }), String(h.get), String(h.request));
      const a = await h.get('https://api.standin.example/usage');
      seen.push(JSON.stringify(a), util.inspect(a, { depth: 6 }));
    }
    for (const text of [...seen, ...spoken]) expect(text).not.toContain(TOKEN);
    expect(seen.join('\n')).not.toContain('fixture-refresh-never-used');
    expect(seen.join('\n')).toContain('[sign-in removed]');
  });
});
