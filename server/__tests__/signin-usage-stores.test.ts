import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStoredSignIn, type SignInDeps, type SignInStores } from '../platform/signin/core.js';
import { ANTIGRAVITY_SOURCE } from '../platform/signin/specs.js';
import { describeAntigravityAnswer, parseAntigravityUsage, readStoredSignInUsage } from '../platform/signin/readers.js';
import { readWindowsCredential } from '../platform/signin/stores.js';
import { signInAnswersFile, StoredSignInUsage } from '../platform/signin/scheduler.js';
import { USAGE_ANSWER_CAPS } from '../../shared/usage-signin.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import type { DetectedAgent } from '../../shared/agent-detect.js';
import { connectedUsage, crewUsage } from '../platform/usage.js';
import { checkConfig } from '../config/schema.js';
import { call, testApp } from './helpers.js';

// The two stores a sign-in is read from besides a plain file (2026-11-12): Cursor's settings database and Antigravity's
// entry in Windows Credential Manager. Every database here is one this test makes in a temporary folder, every credential
// a stand-in reader's fixture, and every provider a fake fetch: no real store is opened and no provider is asked.
const NOW = 1_800_000_000_000;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-stores-'));
  dirs.push(dir);
  return dir;
}
interface Call { url: string; init: RequestInit }
function fetcher(answer: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: URL | string, init: RequestInit) => { const c = { url: String(url), init }; calls.push(c); return answer(c); }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const header = (c: Call, name: string) => Object.entries((c.init.headers ?? {}) as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
/** The real SQLite reader, on the databases this test makes; a recording one beside it. */
const STORES: SignInStores = {};
/** No test here asks a real host: without a stand-in of its own, a request fails as an unreachable provider does. */
const NO_NETWORK = (async () => { throw new Error('a test asks no real host'); }) as unknown as typeof fetch;
const deps = (over: Partial<SignInDeps> = {}): SignInDeps => ({ allowed: () => true, home: tmp(), env: {}, now: () => NOW, version: '9.9.9', stores: STORES, fetch: NO_NETWORK, ...over });
const ACCESS = 'ya29.fixture-antigravity-ACCESS-0123456789';
const REFRESH = 'fixture-antigravity-REFRESH-never-sent';
const BOM = String.fromCharCode(0xfeff);
/** go-keyring's way of keeping a value as text: base64 behind a prefix. */
const wrapped = (text: string) => Buffer.from(`go-keyring-base64:${Buffer.from(text, 'utf8').toString('base64')}`, 'utf8');
/** agy's sign-in as OpenQuota's own test lays it out: an oauth2 token, its expiry in Go's RFC 3339 with nanoseconds. */
const AGY_SIGNIN = JSON.stringify({ token: { access_token: ACCESS, token_type: 'Bearer', refresh_token: REFRESH, expiry: new Date(NOW + 3_600_000).toISOString().replace('.000Z', '.123456789Z') } });
/** A stand-in Credential Manager: the blobs it holds by target name, and each name it was asked for. */
function credentials(blobs: Record<string, Uint8Array | (() => never)>) {
  const asked: string[] = [];
  const stores: SignInStores = { windowsCredential: async (target) => { asked.push(target); const b = blobs[target]; return typeof b === 'function' ? b() : b; } };
  return { stores, asked };
}
/** OpenQuota's antigravity/fixtures/quota_summary.json. */
const QUOTA_FIXTURE = { response: { groups: [{ buckets: [{ bucketId: '3p-weekly', remainingFraction: 0.5 }, { bucketId: 'gemini-5h', remainingFraction: 0.8, resetTime: '2026-07-12T10:00:00Z' }, { bucketId: 'unknown', remainingFraction: 1.0 }] }] } };
const QUOTA_FULL = { response: { groups: [{ buckets: [
  { bucketId: 'gemini-5h', remainingFraction: 0.75, resetTime: '2027-01-15T15:00:00Z' },
  { bucketId: 'gemini-weekly', remainingFraction: 0.4, resetTime: '2027-01-19T00:00:00Z' },
  { bucketId: '3p-5h', remainingFraction: 1, resetTime: '2027-01-15T15:00:00Z' },
  { bucketId: '3p-weekly', remainingFraction: 0.9, resetTime: '2027-01-19T00:00:00Z' },
] }] } };
const SOURCE = 'Antigravity\'s own sign-in on this PC, asked live of daily-cloudcode-pa.googleapis.com';

describe('Antigravity: its sign-in in Windows Credential Manager (2026-11-12)', () => {
  it('reads the generic credential gemini:antigravity: go-keyring\'s wrapping, UTF-8 or UTF-16, the token at the top or under `token`, and its expiry; Google\'s two hosts only', async () => {
    const open = async (blob: Uint8Array) => { const c = credentials({ 'gemini:antigravity': blob }); const h = await openStoredSignIn(ANTIGRAVITY_SOURCE.signIn, deps({ stores: c.stores })); return { h, asked: c.asked }; };
    const first = await open(wrapped(AGY_SIGNIN));
    expect(first.h).toMatchObject({ state: 'ready', expiresAt: NOW + 3_600_000 + 123 });
    expect(first.asked).toEqual(['gemini:antigravity']);
    for (const blob of [
      Buffer.from(JSON.stringify({ accessToken: ACCESS, expires_at: new Date(NOW + 60_000).toISOString() }), 'utf8'),
      Buffer.from(JSON.stringify({ access_token: ACCESS }), 'utf16le'),
      Buffer.from(BOM + AGY_SIGNIN, 'utf8'),
      Buffer.from(JSON.stringify(ACCESS), 'utf8'),
      Buffer.from(`Bearer ${ACCESS}`, 'utf8'),
      Buffer.from(ACCESS, 'utf8'),
    ]) expect((await open(blob)).h.state, blob.toString('utf8')).toBe('ready');
    expect(ANTIGRAVITY_SOURCE.signIn.hosts).toEqual(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com']);
  });

  it('nothing there, a blob it cannot use, a store it cannot read, and a service with no reader are each said plainly', async () => {
    const open = async (blobs: Record<string, Uint8Array | (() => never)>) => openStoredSignIn(ANTIGRAVITY_SOURCE.signIn, deps({ stores: credentials(blobs).stores }));
    expect(await open({})).toMatchObject({ state: 'none', reason: 'Antigravity has no sign-in on this PC. Sign in with Antigravity itself.', brief: 'not signed in to Antigravity' });
    const unusable = { state: 'unreadable', reason: 'Antigravity\'s Windows Credential Manager entry was found but holds no sign-in this app can use.' };
    for (const text of ['', '{"account":{}}', '[]', '{"broken"', '[broken', 'go-keyring-base64:not-base64!', 'go-keyring-base64:/w==', 'short']) {
      expect(await open({ 'gemini:antigravity': Buffer.from(text, 'utf8') }), text).toMatchObject(unusable);
    }
    // a blob with only the renewal token holds nothing this app uses: it never reads that token
    expect(await open({ 'gemini:antigravity': Buffer.from('{"token":{"refresh_token":"only-a-refresh"}}', 'utf8') })).toMatchObject(unusable);
    expect(await open({ 'gemini:antigravity': () => { throw new Error('Windows Credential Manager could not be read.'); } })).toMatchObject({ state: 'unreadable', reason: 'Antigravity\'s Windows Credential Manager entry could not be read just now.' });
    expect(await openStoredSignIn(ANTIGRAVITY_SOURCE.signIn, deps({ stores: {} }))).toMatchObject({ state: 'unsupported', reason: 'Antigravity keeps its sign-in in its Windows Credential Manager entry, which this service does not read.', brief: 'not read by this service' });
    // the real reader refuses a name that is not plain before it starts anything
    await expect(readWindowsCredential('not plain; a name')).rejects.toThrow(/plain credential name|only on Windows/);
  });

  // the owner, 2026-12-27, before the source became public: Google's client values come out, so a lapsed sign-in is agy's to
  // renew, as every other tool's is (it was renewed here from 2026-11-12).
  it('a lapsed sign-in is left to agy: nothing is asked, with or without a renewal token beside it; Go\'s zero time is no expiry', async () => {
    for (const beside of [{}, { refresh_token: REFRESH }]) {
      const lapsed = JSON.stringify({ token: { access_token: ACCESS, ...beside, expiry: new Date(NOW - 1000).toISOString() } });
      const f = fetcher(() => json(QUOTA_FULL));
      const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: credentials({ 'gemini:antigravity': wrapped(lapsed) }).stores, fetch: f.fn }));
      expect(out).toEqual({ ok: false, stage: 'expired', reason: 'Antigravity\'s sign-in has lapsed. Run agy once and it renews it. This app never renews it.' });
      expect(f.calls).toHaveLength(0);
    }
    const zero = JSON.stringify({ token: { access_token: ACCESS, expiry: '0001-01-01T00:00:00Z' } });
    expect((await openStoredSignIn(ANTIGRAVITY_SOURCE.signIn, deps({ stores: credentials({ 'gemini:antigravity': wrapped(zero) }).stores }))).state).toBe('ready');
  });

  it('the reader holds no token address, no client secret and no way to renew', () => {
    const dir = path.join(import.meta.dirname, '..', 'platform', 'signin');
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      expect(fs.readFileSync(path.join(dir, name), 'utf8'), name).not.toMatch(/oauth2\.googleapis|client_?secret|apps\.googleusercontent|GOCSPX|grant_type/i);
    }
  });

  it('asks the daily host first with a POST of {} and User-Agent antigravity, never the refresh token, and gives the pools present', async () => {
    const f = fetcher(() => json(QUOTA_FULL));
    const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: credentials({ 'gemini:antigravity': wrapped(AGY_SIGNIN) }).stores, fetch: f.fn }));
    expect(f.calls.map((c) => c.url)).toEqual(['https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary']);
    const c = f.calls[0]!;
    expect(c.init).toMatchObject({ method: 'POST', body: '{}', redirect: 'manual' });
    expect([header(c, 'Authorization'), header(c, 'User-Agent'), header(c, 'Accept'), header(c, 'Content-Type')]).toEqual([`Bearer ${ACCESS}`, 'antigravity', 'application/json', 'application/json']);
    expect(JSON.stringify(f.calls)).not.toContain(REFRESH);
    const at = new Date(NOW).toISOString();
    expect(out).toEqual({ ok: true, usage: { provider: 'antigravity', state: 'observed', source: SOURCE, observedAt: at, scope: 'the Google account signed in to Antigravity on this PC', notes: [expect.stringMatching(/^The app couldn't find out which version of Antigravity's command-line program \(agy\) is on this PC/)], windows: [
      { name: '5-hour window (Gemini)', kind: 'five-hour', windowMinutes: 300, usedPercent: 25, resetsAt: '2027-01-15T15:00:00.000Z', observedAt: at, source: SOURCE },
      { name: 'weekly window (Gemini)', kind: 'weekly', windowMinutes: 10080, usedPercent: 60, resetsAt: '2027-01-19T00:00:00.000Z', observedAt: at, source: SOURCE },
      { name: '5-hour window (Claude)', kind: 'five-hour', windowMinutes: 300, usedPercent: 0, resetsAt: '2027-01-15T15:00:00.000Z', observedAt: at, source: SOURCE },
      { name: 'weekly window (Claude)', kind: 'weekly', windowMinutes: 10080, usedPercent: 10, resetsAt: '2027-01-19T00:00:00.000Z', observedAt: at, source: SOURCE },
    ] }, shape: { at, asks: [{ host: 'daily-cloudcode-pa.googleapis.com', as: 'plain', status: 200, ok: true }], fields: ['response', 'response.groups'], unread: [], groups: [{ buckets: ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].map((id) => ({ id, share: 'fraction', reset: true })) }] } });
  });

  it('the second host is asked when the first fails for any reason but a refused sign-in', async () => {
    const stores = () => credentials({ 'gemini:antigravity': wrapped(AGY_SIGNIN) }).stores;
    const hosts = (f: ReturnType<typeof fetcher>) => f.calls.map((c) => new URL(c.url).hostname);
    for (const first of [() => json({ error: 'busy' }, 503), () => { throw new Error('connect ETIMEDOUT'); }, () => new Response('not json', { status: 200 })]) {
      const f = fetcher((c) => (c.url.includes('daily-') ? first() : json(QUOTA_FIXTURE)));
      const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: stores(), fetch: f.fn }));
      expect(hosts(f)).toEqual(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com']);
      expect(out).toMatchObject({ ok: true, usage: { windows: [{ name: '5-hour window (Gemini)', usedPercent: 20 }, { name: 'weekly window (Claude)', usedPercent: 50 }] } });
    }
    for (const status of [401, 403]) {
      const f = fetcher(() => json({}, status));
      expect(await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: stores(), fetch: f.fn }))).toMatchObject({ ok: false, stage: 'answer', reason: `Antigravity's provider did not accept the sign-in (${status}). Run agy once and it renews it.`, shape: { asks: [{ as: 'plain', status, ok: false }] } });
      expect(hosts(f)).toEqual(['daily-cloudcode-pa.googleapis.com']);
    }
    const both = fetcher(() => json({}, 500));
    expect(await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: stores(), fetch: both.fn }))).toMatchObject({ ok: false, stage: 'answer', reason: 'Google answered with an error (500).' });
    expect(hosts(both)).toHaveLength(2);
  });

  it('the parser: OpenQuota\'s fixture, the known pools, groups at the top, the first of a bucket, and garbage', () => {
    // the fixture's third bucket says neither a 5-hour nor a weekly window: it is named, not dropped without a word
    expect(parseAntigravityUsage(QUOTA_FIXTURE)).toEqual({ ok: true, notes: ['Google’s answer named a pool this app cannot place as a 5-hour or a weekly window: unknown.'], windows: [
      { name: '5-hour window (Gemini)', kind: 'five-hour', windowMinutes: 300, usedPercent: 20, resetsAt: '2026-07-12T10:00:00.000Z' },
      { name: 'weekly window (Claude)', kind: 'weekly', windowMinutes: 10080, usedPercent: 50 },
    ] });
    expect(parseAntigravityUsage({ groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: '0.25' }, { bucketId: 'gemini-weekly', remainingFraction: 1 }] }] })).toEqual({ ok: true, notes: [], windows: [{ name: 'weekly window (Gemini)', kind: 'weekly', windowMinutes: 10080, usedPercent: 75 }] });
    // a bucket with no fraction, or one out of range, is never filled in: it has no window, and the note names it
    expect(parseAntigravityUsage({ groups: [{ buckets: [{ bucketId: 'gemini-5h' }, { bucketId: '3p-5h', remainingFraction: 1.5 }, { bucketId: '3p-weekly', remainingFraction: -0.1 }, { bucketId: 'gemini-weekly', remainingFraction: 0.5, resetTime: 'soon' }] }] })).toEqual({ ok: true,
      notes: ['Google’s answer named pools without a remaining share this app can read, so they have no figure here: 5-hour window (Gemini), 5-hour window (Claude), weekly window (Claude).'],
      windows: [{ name: 'weekly window (Gemini)', kind: 'weekly', windowMinutes: 10080, usedPercent: 50 }] });
    for (const g of [null, 'x', {}, { response: {} }, { groups: 'many' }]) expect(parseAntigravityUsage(g)).toEqual({ ok: false, reason: 'Google’s answer held no quota groups.' });
    for (const g of [{ groups: [] }, { groups: [{ buckets: 'x' }, null] }, { buckets: [] }]) expect(parseAntigravityUsage(g)).toEqual({ ok: false, reason: 'Google’s answer held no quota pool with a figure this app can show.' });
    // with no figure at all, the reason says what the answer did name
    expect(parseAntigravityUsage({ groups: [{ buckets: [{ bucketId: 'unknown', remainingFraction: 1 }, { bucketId: 'gemini-weekly', remainingAmount: '1200' }, { bucketId: 'bad id!', remainingFraction: 1 }] }] })).toEqual({ ok: false,
      reason: 'Google’s answer held no quota pool with a figure this app can show. Google’s answer named a pool without a remaining share this app can read, so it has no figure here: weekly window (Gemini) (counted as an amount). Google’s answer named a pool this app cannot place as a 5-hour or a weekly window: unknown. Google’s answer named a pool under an id this app does not print.' });
  });

  // 2026-11-24: the row "doesn't appear to be updating" (the owner). It was read every five minutes, but only four bucket ids
  // were ever taken from the answer, and his agent works on Gemini 4 Argon, whose pool has an id of its own: every reading
  // kept since 2026-11-13 was the two Claude pools at 0%. An answer shaped as the open tools describe it for such an account.
  const QUOTA_ARGON = { response: { groups: [
    { displayName: 'Gemini 4 Argon', buckets: [{ bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.37, resetTime: '2027-01-19T00:00:00Z' }] },
    { displayName: 'Claude and other models', buckets: [
      { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2027-01-15T15:00:00Z' },
      { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2027-01-22T10:00:00Z' },
    ] },
  ] } };

  it('a pool beyond OpenQuota\'s four is read: Gemini 4 Argon\'s weekly pool has its own figure, ahead of the unused Claude pools', async () => {
    expect(parseAntigravityUsage(QUOTA_ARGON)).toEqual({ ok: true, notes: [], windows: [
      { name: 'weekly window (Gemini 4 Argon)', kind: 'weekly', windowMinutes: 10080, usedPercent: 63, resetsAt: '2027-01-19T00:00:00.000Z' },
      { name: '5-hour window (Claude)', kind: 'five-hour', windowMinutes: 300, usedPercent: 0, resetsAt: '2027-01-15T15:00:00.000Z' },
      { name: 'weekly window (Claude)', kind: 'weekly', windowMinutes: 10080, usedPercent: 0, resetsAt: '2027-01-22T10:00:00.000Z' },
    ] });
    // through the reader and into the row: the figure that heads Antigravity's row is the pool in use, not Claude's 0%
    const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: credentials({ 'gemini:antigravity': wrapped(AGY_SIGNIN) }).stores, fetch: fetcher(() => json(QUOTA_ARGON)).fn }));
    if (!out.ok) throw new Error(out.reason);
    const row = connectedUsage({ checkedAt: new Date(NOW).toISOString(), providers: [out.usage] }, [{ id: 'antigravity', name: 'Antigravity CLI (Gemini)', installed: true } as DetectedAgent], false, NOW).agents[0]!;
    expect(row).toMatchObject({ id: 'antigravity', state: 'observed', weekly: { label: 'weekly window (Gemini 4 Argon)', usedPercent: 63, remainingPercent: 37 } });
    expect(row.windows.map((w) => [w.label, w.remainingPercent])).toEqual([['weekly window (Gemini 4 Argon)', 37], ['weekly window (Claude)', 100], ['5-hour window (Claude)', 100]]);
  });

  it('a pool nobody has named yet shows by itself: its group\'s own name, else its id\'s, its length from `window` or the id; a disabled pool is left out', () => {
    const out = parseAntigravityUsage({ groups: [
      { displayName: 'Gemini 5 Xenon', buckets: [
        { bucketId: 'gemini-xenon-wtu-weekly', window: 'WEEKLY', remainingFraction: 0.5, resetTime: '2027-01-19T00:00:00Z' },
        { bucketId: 'gemini-xenon-wtu-5h', remainingFraction: 0.9 },
        // a second weekly pool of the group cannot take the group's name too: it has its id's
        { bucketId: 'gemini-xenon-lite-weekly', remainingFraction: 0.8 },
      ] },
      // no name on the group, or one that is not a plain word: the id's own
      { buckets: [{ bucketId: 'gemini-krypton-weekly', remainingFraction: 1 }] },
      { displayName: '<b>Neon</b>', buckets: [{ bucketId: 'neon_5h', remainingFraction: 0.25 }] },
      // known ids keep their names whatever the group is called, and are listed first, in the row's order
      { displayName: 'Third-party models', buckets: [{ bucketId: '3p-weekly', remainingFraction: 0.9 }] },
      { displayName: 'Gemini 4 Carbon', buckets: [{ bucketId: 'gemini-carbon-wtu-weekly', disabled: true }, { bucketId: 'gemini-weekly', disabled: true, remainingFraction: 1 }] },
      { displayName: 'Daily things', buckets: [{ bucketId: 'gemini-daily', window: 'daily', remainingFraction: 0.5 }] },
    ] });
    expect(out).toEqual({ ok: true, notes: ['Google’s answer named a pool this app cannot place as a 5-hour or a weekly window: gemini-daily.'], windows: [
      { name: 'weekly window (Claude)', kind: 'weekly', windowMinutes: 10080, usedPercent: 10 },
      { name: 'weekly window (Gemini 5 Xenon)', kind: 'weekly', windowMinutes: 10080, usedPercent: 50, resetsAt: '2027-01-19T00:00:00.000Z' },
      { name: '5-hour window (Gemini 5 Xenon)', kind: 'five-hour', windowMinutes: 300, usedPercent: 10 },
      { name: 'weekly window (Gemini Xenon Lite)', kind: 'weekly', windowMinutes: 10080, usedPercent: 20 },
      { name: 'weekly window (Gemini Krypton)', kind: 'weekly', windowMinutes: 10080, usedPercent: 0 },
      { name: '5-hour window (Neon)', kind: 'five-hour', windowMinutes: 300, usedPercent: 75 },
    ] });
    // a known pool is never pushed out of its name by another pool that came first in the answer
    expect(parseAntigravityUsage({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-flash-weekly', remainingFraction: 0.6 }, { bucketId: 'gemini-weekly', remainingFraction: 0.3 }] }] })).toEqual({ ok: true, notes: [], windows: [
      { name: 'weekly window (Gemini)', kind: 'weekly', windowMinutes: 10080, usedPercent: 70 },
      { name: 'weekly window (Gemini Flash)', kind: 'weekly', windowMinutes: 10080, usedPercent: 40 },
    ] });
    // buckets beside the groups (the answer's older shape) are read as well
    expect(parseAntigravityUsage({ response: { buckets: [{ bucketId: 'gemini-argon-wtu-weekly', remainingFraction: 0.75 }] } })).toEqual({ ok: true, notes: [], windows: [{ name: 'weekly window (Gemini 4 Argon)', kind: 'weekly', windowMinutes: 10080, usedPercent: 25 }] });
  });
});

// 2026-11-24, after the fix above was installed and the owner’s row did not change: two windows only, the Claude pools at 0%.
// CC Switch's notes on the same route say Google answers by the User-Agent: asked without `antigravity/cli/<version>` it
// leaves the Gemini group out. So the reader asks first with agy's client mark after this app's own name, keeps the plain
// ask as its fallback, and keeps what each answer held as structure, so the next cause is read off a real answer.
describe('Antigravity: the ask that names agy\'s client, and what the answer held (2026-11-24)', () => {
  /** The answer as CC Switch's own test lays it out for an account with every group (its values changed). */
  const QUOTA_WHOLE = { groups: [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2027-01-19T00:00:00Z', remainingFraction: 1 },
      { bucketId: 'gemini-5h', window: '5h', resetTime: '2027-01-15T15:00:00Z', remainingFraction: 0.5 },
      { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', resetTime: '2027-01-19T09:00:00Z', remainingFraction: 0.6 },
    ] },
    { displayName: 'Claude and GPT models', buckets: [
      { bucketId: '3p-weekly', window: 'weekly', resetTime: '2027-01-22T10:00:00Z', remainingFraction: 1 },
      { bucketId: '3p-5h', window: '5h', resetTime: '2027-01-15T15:00:00Z', remainingFraction: 1 },
    ] },
  ] };
  /** What the owner's row showed: the Claude and GPT group alone. */
  const QUOTA_3P = { groups: [QUOTA_WHOLE.groups[1]] };
  const DAILY = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
  const SECOND = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
  const NAMED = 'AgenticOS/9.9.9 (antigravity/cli/1.5.14)';
  const signedIn = () => credentials({ 'gemini:antigravity': wrapped(AGY_SIGNIN) }).stores;
  const agy = (id: string) => (id === 'antigravity' ? '1.5.14' : undefined);
  const named = (c: Call) => /\(antigravity\/cli\/\d+\.\d+\.\d+\)$/.test(header(c, 'User-Agent') ?? '');
  /** A stand-in of Google as those notes describe it: the Gemini group only for a request that names agy's client. */
  const google = () => fetcher((c) => json(named(c) ? QUOTA_WHOLE : QUOTA_3P));
  const names = (out: Awaited<ReturnType<typeof readStoredSignInUsage>>) => (out.ok ? out.usage.windows.map((w) => w.name) : []);
  const CLAUDE_ONLY = ['5-hour window (Claude)', 'weekly window (Claude)'];
  const WHOLE = ['5-hour window (Gemini)', 'weekly window (Gemini)', 'weekly window (Gemini 4 Argon)', ...CLAUDE_ONLY];
  const UNNAMED_NOTE = 'The app couldn\'t find out which version of Antigravity\'s command-line program (agy) is on this PC, so it asked Google without it. Asked that way, Google has sent only the Claude and GPT limits, so others may be missing here.';

  it('with agy\'s version known, one ask names agy\'s client after this app\'s own name, and the Gemini pools are read', async () => {
    const f = google();
    const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: f.fn, toolVersion: agy }));
    expect(f.calls.map((c) => [c.url, header(c, 'User-Agent')])).toEqual([[DAILY, NAMED]]);
    expect(f.calls[0]!.init).toMatchObject({ method: 'POST', body: '{}', redirect: 'manual' });
    expect(names(out)).toEqual(WHOLE);
    if (!out.ok) throw new Error(out.reason);
    expect(out.usage.notes).toEqual([]);
    expect(out.usage.windows.find((w) => w.name === 'weekly window (Gemini 4 Argon)')).toMatchObject({ usedPercent: 40, resetsAt: '2027-01-19T09:00:00.000Z' });
    expect(out.shape).toEqual({ at: new Date(NOW).toISOString(), asks: [{ host: 'daily-cloudcode-pa.googleapis.com', as: 'identified', status: 200, ok: true }], fields: ['groups'], unread: [], groups: [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', share: 'fraction', reset: true }, { id: 'gemini-5h', window: '5h', share: 'fraction', reset: true }, { id: 'gemini-argon-wtu-weekly', window: 'weekly', share: 'fraction', reset: true }] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', share: 'fraction', reset: true }, { id: '3p-5h', window: '5h', share: 'fraction', reset: true }] },
    ] });
    expect(JSON.stringify(out)).not.toMatch(/ya29|REFRESH|Bearer/);
  });

  it('switching off during the version check cancels it and sends no provider request', async () => {
    const f = google();
    let enabled = true, signal: AbortSignal | undefined;
    const scheduler = new StoredSignInUsage({
      allowed: id => enabled && id === 'antigravity', paused: () => undefined,
      stores: signedIn(), fetch: f.fn, home: tmp(), env: {}, now: () => NOW,
      toolVersion: async (id, stop) => {
        signal = stop;
        enabled = false;
        scheduler.changed('antigravity');
        return agy(id);
      },
    });
    await scheduler.tick();
    expect(f.calls).toHaveLength(0);
    expect(signal?.aborted).toBe(true);
    expect(scheduler.readings()).toEqual([]);
    enabled = true;
    expect(scheduler.report().providers.find(p => p.provider === 'antigravity')?.state).toBe('waiting');
  });

  it('keeps a rejected version lookup out of messages and the saved answer', async () => {
    const f = google(), file = signInAnswersFile(tmp());
    const scheduler = new StoredSignInUsage({
      allowed: id => id === 'antigravity', paused: () => undefined, answersFile: file,
      stores: signedIn(), fetch: f.fn, home: tmp(), env: {}, now: () => NOW,
      toolVersion: async () => { throw new Error('private-lookup-fixture ' + ACCESS); },
    });
    await scheduler.tick();
    expect(f.calls.map(c => header(c, 'User-Agent'))).toEqual(['antigravity']);
    const shown = JSON.stringify([scheduler.readings(), scheduler.report()]) + fs.readFileSync(file, 'utf8');
    expect(shown).not.toMatch(/private-lookup-fixture|ya29|REFRESH|Bearer/);
  });

  it('a version that has to be asked for first is waited for, so a new workspace reads every pool too', async () => {
    const f = google();
    const toolVersion = async (id: string) => { await new Promise((r) => setTimeout(r, 5)); return agy(id); };
    const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: f.fn, toolVersion }));
    expect(f.calls.map((c) => header(c, 'User-Agent'))).toEqual([NAMED]);
    expect(names(out)).toEqual(WHOLE);
    const broken = google();
    expect(names(await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: broken.fn, toolVersion: () => Promise.reject(new Error('no agy')) })))).toEqual(CLAUDE_ONLY);
  });

  it('with no version known, or something that is not a version, it asks as it did before and the row says so', async () => {
    for (const toolVersion of [undefined, () => undefined, () => 'latest', () => '1.5.14 (beta)', () => '1.5.14\r\nX-Injected: 1', () => { throw new Error('no record'); }]) {
      const f = google();
      const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: f.fn, ...(toolVersion ? { toolVersion } : {}) }));
      expect(f.calls.map((c) => [c.url, header(c, 'User-Agent')])).toEqual([[DAILY, 'antigravity']]);
      expect(names(out)).toEqual(CLAUDE_ONLY);
      expect(out).toMatchObject({ ok: true, usage: { notes: [UNNAMED_NOTE] }, shape: { asks: [{ as: 'plain', status: 200, ok: true }], groups: [{ name: 'Claude and GPT models' }] } });
    }
  });

  it('a named ask that gives nothing falls back to the plain one; a refused sign-in stops; the second host is only ever asked plainly', async () => {
    const ua = (f: ReturnType<typeof fetcher>) => f.calls.map((c) => [new URL(c.url).hostname.split('.')[0], named(c) ? 'named' : header(c, 'User-Agent')]);
    // refused for the mark (403), a server fault and no answer at all: each time the plain ask is made, and its answer stands
    for (const [first, said] of [[() => json({ error: 'no licence' }, 403), 'it answered 403'], [() => json({}, 500), 'it answered 500'], [() => { throw new Error('connect ETIMEDOUT'); }, 'no answer']] as Array<[() => Response, string]>) {
      const f = fetcher((c) => (named(c) ? first() : json(QUOTA_3P)));
      const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: f.fn, toolVersion: agy }));
      expect(ua(f)).toEqual([['daily-cloudcode-pa', 'named'], ['daily-cloudcode-pa', 'antigravity']]);
      expect(names(out)).toEqual(CLAUDE_ONLY);
      expect(out).toMatchObject({ ok: true, usage: { notes: [`Google gave no reading when the app named Antigravity's version (${said}), so the app asked again without it. Asked that way, Google has sent only the Claude and GPT limits, so others may be missing here.`] }, shape: { asks: [{ as: 'identified', ok: false }, { as: 'plain', status: 200, ok: true }] } });
    }
    // the daily host down for both asks: the second host is asked once, without the mark (its Gemini pools are not agy's)
    const down = fetcher((c) => (c.url === SECOND ? json(QUOTA_3P) : json({}, 503)));
    const second = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: down.fn, toolVersion: agy }));
    expect(ua(down)).toEqual([['daily-cloudcode-pa', 'named'], ['daily-cloudcode-pa', 'antigravity'], ['cloudcode-pa', 'antigravity']]);
    expect(second).toMatchObject({ ok: true, shape: { asks: [{ host: 'daily-cloudcode-pa.googleapis.com', as: 'identified', status: 503 }, { host: 'daily-cloudcode-pa.googleapis.com', as: 'plain', status: 503 }, { host: 'cloudcode-pa.googleapis.com', as: 'plain', status: 200 }] } });
    // the sign-in itself refused (401): nothing more is asked, and what was asked is still kept
    const refused = fetcher(() => json({}, 401));
    const out = await readStoredSignInUsage(ANTIGRAVITY_SOURCE, deps({ stores: signedIn(), fetch: refused.fn, toolVersion: agy }));
    expect(refused.calls).toHaveLength(1);
    expect(out).toEqual({ ok: false, stage: 'answer', reason: 'Antigravity\'s provider did not accept the sign-in (401). Run agy once and it renews it.', shape: { at: new Date(NOW).toISOString(), asks: [{ host: 'daily-cloudcode-pa.googleapis.com', as: 'identified', status: 401, ok: false }], fields: [], groups: [], unread: [] } });
  });

  it('what the answer held is names and yes-or-no only: no figure, no time, no value that could name an account', () => {
    const hostile = { project: 'projects/1234567890', 'odd key!': 1, response: { userEmail: 'someone@example.invalid', groups: [
      { displayName: 'someone@example.invalid', description: 'secret words', buckets: [
        { bucketId: 'project-1234567890-weekly', window: 'weekly', remainingFraction: 0.123456, resetTime: '2027-01-19T00:00:00Z', accountEmail: 'someone@example.invalid', quotaUser: '9876543210' },
        { bucketId: 'gemini-5h', window: '5h', disabled: true, remainingAmount: '4200' },
        { bucketId: 'x', displayName: 'A label', window: 'a window that is far too long to be one' },
        'not a bucket',
      ] },
      { displayName: 'Gemini Models', buckets: 'none' },
    ] } };
    const shape = describeAntigravityAnswer(hostile);
    expect(shape).toEqual({ more: true, fields: ['project', 'response', 'response.userEmail', 'response.groups'], unread: ['group.description', 'bucket.accountEmail', 'bucket.quotaUser', 'bucket.displayName'], groups: [
      { buckets: [{ window: 'weekly', share: 'fraction', reset: true }, { id: 'gemini-5h', window: '5h', disabled: true, share: 'amount', reset: false }, { id: 'x', share: 'none', reset: false }] },
      { name: 'Gemini Models', buckets: [] },
    ] });
    expect(JSON.stringify(shape)).not.toMatch(/example\.invalid|1234567890|9876543210|4200|0\.123|2027|secret|A label/);
    // nothing to read is an empty shape, and long lists are cut with `more`
    for (const g of [undefined, null, 'x', 42, []]) expect(describeAntigravityAnswer(g)).toEqual({ fields: [], groups: [], unread: [] });
    const many = describeAntigravityAnswer({ groups: Array.from({ length: 40 }, (_, i) => ({ displayName: `G${i}`, buckets: Array.from({ length: 40 }, (_, j) => ({ bucketId: `b${j}-5h` })) })), buckets: [{ bucketId: 'loose-weekly' }] });
    expect([many.more, many.groups.length, many.groups[0]!.buckets.length]).toEqual([true, USAGE_ANSWER_CAPS.groups, USAGE_ANSWER_CAPS.buckets]);
    // pools beside the groups are their own entry
    expect(describeAntigravityAnswer({ response: { buckets: [{ bucketId: '3p-5h', remainingFraction: 1 }] } })).toEqual({ fields: ['response', 'response.buckets'], unread: [], groups: [{ loose: true, buckets: [{ id: '3p-5h', share: 'fraction', reset: false }] }] });
  });

  it('the scheduler keeps the last answer for the page and in one small file of the data folder; switching the reading off forgets it', async () => {
    const data = tmp(), file = signInAnswersFile(data);
    expect(file).toBe(path.join(data, 'usage', 'signin-answers.json'));
    let t = NOW, on = true;
    const f = google();
    // a sign-in good for the whole test (the usual fixture lapses after an hour)
    const longLived = credentials({ 'gemini:antigravity': wrapped(JSON.stringify({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry: new Date(NOW + 6 * 3_600_000).toISOString() } })) }).stores;
    const usage = new StoredSignInUsage({ allowed: (p) => p === 'antigravity' && on, paused: () => undefined, home: tmp(), env: {}, now: () => t, version: '9.9.9', stores: longLived, fetch: f.fn, toolVersion: (p) => (p === 'antigravity' ? '1.5.14' : undefined), answersFile: file });
    const row = () => usage.report().providers.find((p) => p.provider === 'antigravity')!;
    expect(row().answer).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
    expect(await usage.tick()).toBe(true);
    expect(row()).toMatchObject({ state: 'ok', answer: { at: new Date(NOW).toISOString(), asks: [{ as: 'identified', status: 200 }], groups: [{ name: 'Gemini Models' }, { name: 'Claude and GPT models' }] } });
    const kept = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; writtenAt: string; answers: Record<string, unknown> };
    expect(kept()).toMatchObject({ version: 1, writtenAt: new Date(NOW).toISOString(), answers: { antigravity: row().answer } });
    // nothing of the sign-in, and no figure or reset time out of the answer
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/ya29|REFRESH|Bearer|remainingFraction|resetTime|2027-01-19|2027-01-22|0\.5|0\.6/);
    expect(fs.statSync(file).size).toBeLessThan(4096);
    // the same structure five minutes later: the report has the new time, the file is left as it is
    t += 5 * 60_000;
    expect(await usage.tick()).toBe(true);
    expect(row().answer!.at).toBe(new Date(t).toISOString());
    expect(kept().writtenAt).toBe(new Date(NOW).toISOString());
    // after an hour it is written again, so the file says the answer is still what it holds
    t += 61 * 60_000;
    expect(await usage.tick()).toBe(true);
    expect(kept().writtenAt).toBe(new Date(t).toISOString());
    // a failed reading keeps what was asked and how it was answered
    const failing = new StoredSignInUsage({ allowed: (p) => p === 'antigravity', paused: () => undefined, home: tmp(), env: {}, now: () => t, stores: longLived, fetch: fetcher(() => json({}, 500)).fn, toolVersion: () => '1.5.14' });
    await failing.tick();
    expect(failing.report().providers.find((p) => p.provider === 'antigravity')).toMatchObject({ state: 'failed', answer: { asks: [{ as: 'identified', status: 500 }, { as: 'plain', status: 500 }, { host: 'cloudcode-pa.googleapis.com', as: 'plain', status: 500 }], groups: [] } });
    // switched off: gone from the report and from the file
    on = false;
    usage.changed('antigravity');
    expect(row()).toMatchObject({ state: 'off' });
    expect(row().answer).toBeUndefined();
    expect(kept().answers).toEqual({});
  });
});

describe('Antigravity\'s row and its switch', () => {
  const at = new Date(NOW).toISOString();
  const reading: ProviderUsage = { provider: 'antigravity', state: 'observed', source: SOURCE, observedAt: at, scope: 'the Google account signed in to Antigravity on this PC', notes: [], windows: [
    { name: '5-hour window (Gemini)', kind: 'five-hour', windowMinutes: 300, usedPercent: 25, resetsAt: new Date(NOW + 3_600_000).toISOString() },
    { name: 'weekly window (Gemini)', kind: 'weekly', windowMinutes: 10080, usedPercent: 60, resetsAt: new Date(NOW + 86_400_000).toISOString() },
    { name: 'weekly window (Claude)', kind: 'weekly', windowMinutes: 10080, usedPercent: 10, resetsAt: new Date(NOW + 86_400_000).toISOString() },
  ] };
  const found = { id: 'antigravity', name: 'Antigravity CLI (Gemini)', installed: true } as DetectedAgent;

  it('the connected row shows the pools when the reading is in the report, else that the reading is off; Nebula takes it too', () => {
    const row = connectedUsage({ checkedAt: at, providers: [reading] }, [found], false, NOW).agents[0]!;
    expect(row).toMatchObject({ id: 'antigravity', name: 'Antigravity', state: 'observed', weekly: { label: 'weekly window (Gemini)', remainingPercent: 40 } });
    expect(row.windows.map((w) => [w.label, w.remainingPercent])).toEqual([['weekly window (Gemini)', 40], ['weekly window (Claude)', 90], ['5-hour window (Gemini)', 75]]);
    const off = connectedUsage({ checkedAt: at, providers: [] }, [found], false, NOW).agents[0]!;
    expect(off).toMatchObject({ id: 'antigravity', state: 'unknown', source: 'No provider-reported source on this PC', windows: [] });
    expect(off.notes[0]).toMatch(/^Antigravity reports no quota to this PC by itself .*that reading is off\. It can be turned on in Settings\.$/);
    expect(crewUsage({ checkedAt: at, providers: [reading] }, NOW).crew.find((m) => m.callsign === 'nebula')).toMatchObject({ platform: 'Antigravity', state: 'observed', weekly: { label: 'weekly window (Gemini)', remainingPercent: 40 } });
  });

  it('its switch is off by default, listed with its own paragraph, and a stand-in service is handed no reader of Credential Manager', async () => {
    expect(testApp().config.usage?.storedSignIn.antigravity).toBe(false);
    expect(checkConfig({ usage: { storedSignIn: { antigravity: 'yes' } } }).problems).toEqual(['"usage.storedSignIn.antigravity" must be true or false; it was left out.']);
    const h = testApp();
    const read = await call(h.app, 'GET', '/api/platform/usage/signin');
    expect(read.json.providers.map((p: any) => [p.provider, p.on])).toEqual([['claude', false], ['codex', false], ['grok', false], ['antigravity', false]]);
    expect(read.json.providers.find((p: any) => p.provider === 'antigravity')).toEqual({ provider: 'antigravity', tool: 'Antigravity', company: 'Google', via: 'sign-in', on: false, state: 'off', explain: 'Lattice Aspect reads the sign-in Antigravity keeps in Windows Credential Manager on this PC and asks Google for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.' });
    // by construction: the stand-in's schedule holds no store readers at all, so it can never start the credential script
    const opts = (h.ctx.signInUsage as unknown as { opts: { stores?: unknown; toolVersion(id: string): Promise<string | undefined> } }).opts;
    expect(opts.stores).toBeUndefined();
    const resolve = vi.spyOn(h.ctx.providers, 'refreshBinaryAsync').mockResolvedValue(undefined);
    expect(await opts.toolVersion('antigravity')).toBeUndefined();
    expect(resolve).not.toHaveBeenCalledWith('antigravity');
    h.ctx.config.usage!.storedSignIn.antigravity = true;
    expect(await h.ctx.signInUsage!.tick()).toBe(true);
    expect(h.ctx.signInUsage!.report().providers.find((p) => p.provider === 'antigravity')).toMatchObject({ state: 'skipped', reason: 'Antigravity keeps its sign-in in its Windows Credential Manager entry, which this service does not read.' });
    expect(h.ctx.signInUsage!.readings().find((r) => r.provider === 'antigravity')).toMatchObject({ state: 'unavailable', brief: 'not read by this service' });
  });
});
