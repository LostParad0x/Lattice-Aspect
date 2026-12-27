import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { VaultAudit, type AccessEntry, type AuditLimits } from '../trust/audit.js';
import { TrustService } from '../trust/service.js';
import { DEFAULT_VAULT_LAYOUT } from '../../shared/vault-areas.js';
import { AUDIT_EXCERPT_CHARS, AUDIT_LIMITS, type AgentPrincipal, type Principal, type VaultAccessRecord } from '../../shared/trust.js';

// The record of vault reads and writes (upgrade plan 1.0, docs/TRUST-MODEL.md): its fields, its bounds and its
// rotation. Disposable data folders; no vault is read, and every credential-looking string here is made up.
const A = 'a'.repeat(32);
const START = Date.parse('2026-11-10T12:00:00.000Z'), DAY = 86_400_000;
const entry = (over: Partial<AccessEntry> = {}): AccessEntry => ({
  asked: { kind: 'user' }, for: { kind: 'agent', id: A, runtime: 'claude', network: false }, action: 'read', via: { kind: 'context-packet', ref: 'packet-1' },
  scope: { basis: 'user-selection' }, matched: { area: 'project', project: 'project a', paths: ['03 - Projects/Project A/Plan.md'], version: 'f'.repeat(64), bytes: 1200 }, approval: 'user-selection', outcome: 'allowed', ...over,
});
function make(limits: Partial<AuditLimits> = {}, dir = tmpDir()) {
  let now = START;
  const audit = new VaultAudit(dir, { now: () => now, limits });
  const lines = (name = 'vault-access.jsonl') => { try { return fs.readFileSync(path.join(audit.dir, name), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const closed = () => { try { return fs.readdirSync(audit.dir).filter((n) => n !== 'vault-access.jsonl').sort(); } catch { return []; } };
  const everything = () => [...closed(), 'vault-access.jsonl'].flatMap((n) => lines(n)).join('\n');
  return { dir, audit, lines, closed, everything, tick: (ms: number) => { now += ms; }, at: () => now };
}

describe('one record', () => {
  it('says who asked, on whose behalf, which scope was used, what matched, whether approval was needed and the outcome', () => {
    const t = make();
    const r = t.audit.append(entry({ asked: { kind: 'agent', id: A }, onBehalfOf: { kind: 'external', id: 'aura' }, via: { kind: 'tool', tool: 'vault.search' }, action: 'search', scope: { basis: 'grant', grantId: 'tg_0123456789abcdef', level: 'tool' }, matched: { area: 'mixed', paths: ['01 - Personal/Working Style.md', '03 - Projects/Project A.md'], count: 7, query: 'what did we decide about the frame', excerpt: 'We decided the frame keeps one accent.' }, approval: 'grant' }));
    expect(r).toEqual({
      v: 1, id: expect.stringMatching(/^va_[a-z0-9]+$/), at: '2026-11-10T12:00:00.000Z',
      asked: { kind: 'agent', id: A }, onBehalfOf: { kind: 'external', id: 'aura' }, for: { kind: 'agent', id: A, runtime: 'claude', network: false },
      action: 'search', via: { kind: 'tool', tool: 'vault.search' }, scope: { basis: 'grant', grantId: 'tg_0123456789abcdef', level: 'tool' },
      matched: { area: 'mixed', paths: ['01 - Personal/Working Style.md', '03 - Projects/Project A.md'], count: 7, query: 'what did we decide about the frame', excerpt: 'We decided the frame keeps one accent.' },
      approval: 'grant', outcome: 'allowed',
    });
    expect(t.lines().map((l) => JSON.parse(l))).toEqual([r]);
    // a refusal says why, and that approval was needed and not there
    const refused = t.audit.append(entry({ asked: { kind: 'agent', id: A }, scope: { basis: 'none' }, matched: { area: 'project', project: 'project b', paths: ['03 - Projects/Project B/Plan.md'] }, approval: 'needed', outcome: 'denied', code: 'outside-scope', reason: 'This is outside the agent\'s default scope.' }));
    expect(refused).toMatchObject({ scope: { basis: 'none' }, matched: { area: 'project', project: 'project b', paths: ['03 - Projects/Project B/Plan.md'], count: 1 }, approval: 'needed', outcome: 'denied', code: 'outside-scope', reason: 'This is outside the agent\'s default scope.' });
    expect(refused.onBehalfOf).toBeUndefined();
  });

  it('lives in the app\'s own state, never in the vault', () => {
    const t = make();
    t.audit.append(entry());
    expect(path.relative(t.dir, t.audit.file).split(path.sep)).toEqual(['trust', 'audit', 'vault-access.jsonl']);
    expect(fs.readdirSync(t.dir)).toEqual(['trust']);
  });

  it('is built from what the service decided', () => {
    const dir = tmpDir(), trust = new TrustService({ dataDir: dir, layout: DEFAULT_VAULT_LAYOUT, projects: () => [{ id: 'proj_a', vaultNotePath: '03 - Projects/Project A.md' }], now: () => START });
    const agent: AgentPrincipal = { kind: 'agent', id: A, runtime: 'codex', projectId: 'proj_a', projectKeys: ['project a'], network: true }, user: Principal = { kind: 'user' };
    const record = (path: string, by?: Principal, extra: object = {}) => { const { area, decision } = trust.vault({ principal: agent, path, action: 'read', ...(by ? { selectedBy: by } : {}) }); return trust.record({ asked: by ?? agent, ...(by ? {} : { onBehalfOf: user }), for: agent, action: 'read', via: { kind: 'tool', tool: 'vault.read' }, area, decision, paths: [path], ...extra }); };
    expect(record('01 - Personal/Working Style.md', undefined, { version: 'e'.repeat(64), bytes: 10 })).toMatchObject({ asked: { kind: 'agent', id: A }, onBehalfOf: { kind: 'user' }, for: { kind: 'agent', id: A, runtime: 'codex', network: true }, scope: { basis: 'default' }, matched: { area: 'essentials', part: 'personal', version: 'e'.repeat(64), bytes: 10 }, approval: 'not-needed', outcome: 'allowed' });
    expect(record('05 - Timeline/2026-11.md')).toMatchObject({ scope: { basis: 'none' }, matched: { area: 'other' }, approval: 'needed', outcome: 'denied', code: 'outside-scope' });
    expect(record('05 - Timeline/2026-11.md', user)).toMatchObject({ asked: { kind: 'user' }, scope: { basis: 'user-selection' }, approval: 'user-selection', outcome: 'allowed' });
    expect(record('../outside.md')).toMatchObject({ matched: { area: 'invalid' }, approval: 'not-possible', outcome: 'denied', code: 'invalid' });
    expect(record('03 - Projects/Project A/Gone.md', undefined, { error: { code: 'NOT_FOUND', reason: 'That file no longer exists.' } })).toMatchObject({ scope: { basis: 'default' }, matched: { area: 'project', project: 'project a' }, approval: 'not-needed', outcome: 'error', code: 'NOT_FOUND', reason: 'That file no longer exists.' });
    const granted = trust.give(user, { subject: { level: 'agent', holder: { kind: 'agent', id: A } }, scopes: [{ area: 'other' }], actions: ['read'], network: true });
    expect(record('05 - Timeline/2026-11.md')).toMatchObject({ scope: { basis: 'grant', grantId: granted.id, level: 'agent' }, approval: 'grant', outcome: 'allowed' });
    expect(trust.audit.read().records).toHaveLength(6);
  });
});

describe('what a record never holds', () => {
  it('more of a note or a query than a short excerpt, however much it was given', () => {
    const t = make();
    const r = t.audit.append(entry({ matched: { area: 'other', paths: Array.from({ length: 60 }, (_v, i) => `05 - Timeline/${'n'.repeat(400)}-${i}.md`), count: 60, query: 'q'.repeat(5000), excerpt: 'e'.repeat(5000), project: 'p'.repeat(5000) }, reason: 'r'.repeat(5000), code: 'C'.repeat(500) }));
    expect(AUDIT_EXCERPT_CHARS).toBe(160);
    expect(r.matched.excerpt).toHaveLength(AUDIT_LIMITS.excerptChars);
    expect(r.matched.query).toHaveLength(AUDIT_LIMITS.queryChars);
    expect(r.reason).toHaveLength(AUDIT_LIMITS.reasonChars);
    expect(r.code).toHaveLength(40);
    expect(r.matched.project).toHaveLength(120);
    // the paths are cut in number and length; how many there were is kept
    expect(r.matched.paths).toHaveLength(AUDIT_LIMITS.paths);
    expect(Math.max(...r.matched.paths.map((p) => p.length))).toBe(AUDIT_LIMITS.pathChars);
    expect(r.matched.count).toBe(60);
    expect(Buffer.byteLength(t.lines()[0]!)).toBeLessThanOrEqual(AUDIT_LIMITS.lineBytes);
  });

  it('a line longer than its limit, even when every character is four bytes', () => {
    const t = make();
    const wide = '\u{1F600}'.repeat(400);
    const r = t.audit.append(entry({ matched: { area: 'other', paths: Array.from({ length: 20 }, (_v, i) => `${wide}${i}.md`), count: 20, query: wide, excerpt: wide }, reason: wide }));
    expect(Buffer.byteLength(t.lines()[0]!)).toBeLessThanOrEqual(AUDIT_LIMITS.lineBytes);
    expect(r.matched.count).toBe(20);
    expect(r.matched.paths.length).toBeLessThan(20);
    expect(JSON.parse(t.lines()[0]!)).toEqual(r);
  });

  it('a credential, an absolute path, or a control character that could break a line', () => {
    const t = make();
    const secrets = [`sk-ant-${'k'.repeat(40)}`, `ghp_${'g'.repeat(36)}`, `Bearer ${'b'.repeat(40)}`, `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`, 'hunter2-not-real'];
    const dirty = `token ${secrets[0]} and ${secrets[1]} with Authorization: ${secrets[2]} jwt ${secrets[3]} password=${secrets[4]}\nat C:\\Users\\someone\\vault\\01 - Personal\\x.md and \\\\server\\share\\x and /home/someone/x and ~/notes\u0000\u202e\r\n{"v":1,"outcome":"allowed"}`;
    const r = t.audit.append(entry({ matched: { area: 'other', paths: ['05 - Timeline/2026.md', `notes/${secrets[0]}.md`, 'C:\\Users\\someone\\secret.md'], query: dirty, excerpt: dirty }, reason: dirty, outcome: 'denied', approval: 'needed', scope: { basis: 'none' } }));
    const written = t.lines();
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!)).toEqual(r);
    for (const s of secrets) expect(written[0]!, s.slice(0, 12)).not.toContain(s);
    // as a JSON line would spell them: the drive path, the share, the control characters and the line breaks
    for (const leak of ['C:\\\\Users', 'someone', '\\\\\\\\server', '/home/', '\\u0000', '\u202e', '\\n', '\\r']) expect(written[0]!, JSON.stringify(leak)).not.toContain(leak);
    expect(r.matched.paths).toEqual(['05 - Timeline/2026.md', 'notes/[redacted api key].md', '[path]']);
    expect(r.matched.query).toContain('[path]');
    expect(r.matched.query).toContain('[redacted');
    // who is named by kind and id only: no name a device or an agent chose, and nothing that is not an id
    const named = t.audit.append(entry({ asked: { kind: 'device', id: 'rd1', name: `iPad ${secrets[0]}` } as never, for: { kind: 'agent', id: `${A} or "1"="1"\n`, runtime: 'claude; rm -rf', network: false } }));
    expect(named.asked).toEqual({ kind: 'device', id: 'rd1' });
    expect(named.for).toEqual({ kind: 'agent', id: `${A}or11`, runtime: 'clauderm-rf', network: false });
  });

  it('a record that does not say who, or one marked allowed by mistake', () => {
    const t = make();
    for (const bad of [{ asked: undefined }, { asked: { kind: 'root' } }, { for: { kind: 'everyone' } }, { asked: 'user' }]) expect(() => t.audit.append(entry(bad as never))).toThrowError(/could not be written/);
    expect(t.lines()).toEqual([]);
    // what cannot be read as an outcome, an approval or a scope is never recorded as allowed
    const odd = t.audit.append(entry({ outcome: 'ALLOWED' as never, approval: 'yes' as never, scope: { basis: 'root' as never, grantId: 'not-a-grant', level: 'galaxy' as never }, action: 'delete' as never, via: { kind: 'magic' as never, tool: 'Not A Tool', ref: '../../x y' }, matched: { area: 'everything' as never, part: 'secret' as never, paths: 'x' as never, version: 'not-a-hash', bytes: -4, count: -1 } }));
    expect(odd).toMatchObject({ outcome: 'error', approval: 'needed', scope: { basis: 'none' }, action: 'read', via: { kind: 'tool', ref: '....xy' }, matched: { area: 'invalid', paths: [], count: 0 } });
    expect(odd.scope).toEqual({ basis: 'none' });
    expect(odd.via.tool).toBeUndefined();
    expect(odd.matched).toEqual({ area: 'invalid', paths: [], count: 0 });
  });
});

describe('append-only, bounded, with rotation', () => {
  it('writes each record once and never changes a line', () => {
    const t = make();
    const first = t.audit.append(entry());
    const line = t.lines()[0]!;
    for (let i = 0; i < 5; i++) { t.tick(1000); t.audit.append(entry({ outcome: i % 2 ? 'denied' : 'allowed' })); }
    expect(t.lines()).toHaveLength(6);
    expect(t.lines()[0]).toBe(line);
    expect(JSON.parse(line)).toEqual(first);
    expect(fs.readFileSync(t.audit.file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('closes the file at its count of records, and keeps only so many closed files', () => {
    const t = make({ fileRecords: 5, files: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) { t.tick(1000); ids.push(t.audit.append(entry()).id); }
    expect(t.closed()).toEqual([]);
    t.tick(1000); ids.push(t.audit.append(entry()).id);
    // the five went to a closed file named for its newest record; the sixth began a new one
    expect(t.closed()).toEqual(['vault-access.20261110T120005000Z.jsonl']);
    expect(t.lines('vault-access.20261110T120005000Z.jsonl').map((l) => JSON.parse(l).id)).toEqual(ids.slice(0, 5));
    expect(t.lines().map((l) => JSON.parse(l).id)).toEqual([ids[5]]);
    for (let i = 6; i < 23; i++) { t.tick(1000); ids.push(t.audit.append(entry()).id); }
    // 23 records were written; the two newest closed files and the open one hold the newest 13
    expect(t.closed()).toHaveLength(2);
    expect(t.lines()).toHaveLength(3);
    const kept = t.audit.read({ limit: 500 }).records.map((r) => r.id);
    expect(kept).toEqual(ids.slice(10).reverse());
    expect(t.audit.kept()).toMatchObject({ files: 3, oldest: '2026-11-10T12:00:11.000Z' });
    expect(t.audit.kept().bytes).toBe([...t.closed(), 'vault-access.jsonl'].reduce((n, f) => n + fs.statSync(path.join(t.audit.dir, f)).size, 0));
  });

  it('closes the file at its size', () => {
    const one = Buffer.byteLength(`${JSON.stringify(make().audit.append(entry()))}\n`);
    const t = make({ fileBytes: one * 3 + 10, files: 50 });
    for (let i = 0; i < 10; i++) { t.tick(1000); t.audit.append(entry()); }
    // three records fit in a file, so ten make three closed files and one open
    expect(t.closed()).toHaveLength(3);
    expect(t.lines()).toHaveLength(1);
    for (const name of [...t.closed(), 'vault-access.jsonl']) expect(fs.statSync(path.join(t.audit.dir, name)).size).toBeLessThanOrEqual(one * 3 + 10);
    expect(t.audit.read({ limit: 500 }).records).toHaveLength(10);
  });

  it('closes the file when its first record is too old, and drops a closed file once its newest record is past the age limit', () => {
    const t = make({ activeDays: 30, maxAgeDays: 180, files: 50 });
    const days = () => t.audit.read({ limit: 500 }).records.map((r) => r.at.slice(0, 10));
    /** How old the oldest record kept is, in days: never more than the two limits together. */
    const oldest = () => (t.at() - Date.parse(t.audit.kept().oldest!)) / DAY;
    t.audit.append(entry());
    t.tick(29 * DAY); t.audit.append(entry());
    expect(t.closed()).toEqual([]);
    // 31 days after its first record the file is closed, under the time of its newest record
    t.tick(2 * DAY); t.audit.append(entry());
    expect(t.closed()).toEqual(['vault-access.20261209T120000000Z.jsonl']);
    expect(t.lines()).toHaveLength(1);
    t.tick(149 * DAY); t.audit.append(entry());
    expect(t.closed()).toHaveLength(2);
    expect(days()).toEqual(['2027-05-09', '2026-12-11', '2026-12-09', '2026-11-10']);
    expect(oldest()).toBe(180);
    // the first closed file's newest record is now 182 days old: it goes; the second's is 180, and stays
    t.tick(31 * DAY); t.audit.append(entry());
    expect(days()).toEqual(['2027-06-09', '2027-05-09', '2026-12-11']);
    expect(oldest()).toBe(180);
    t.tick(31 * DAY); t.audit.append(entry());
    expect(days()).toEqual(['2027-07-10', '2027-06-09', '2027-05-09']);
    expect(t.closed()).toHaveLength(2);
    expect(oldest()).toBeLessThanOrEqual(180 + 30);
  });

  it('lets go of what is past its age at start too, and once a day while it is written, without waiting for a rotation', () => {
    const t = make({ activeDays: 30, maxAgeDays: 180, files: 50 });
    t.audit.append(entry());
    t.tick(40 * DAY); t.audit.append(entry());
    expect(t.closed()).toEqual(['vault-access.20261110T120000000Z.jsonl']);
    // 150 days on, with nothing rotated: the open file is 150 days old and the closed one's newest record 190
    t.tick(150 * DAY);
    const later = new VaultAudit(t.dir, { now: () => t.at(), limits: { activeDays: 30, maxAgeDays: 180, files: 50 } });
    expect(t.closed()).toEqual(['vault-access.20261220T120000000Z.jsonl']);
    expect(later.read().records.map((r) => r.at.slice(0, 10))).toEqual(['2026-12-20']);
    expect(later.kept()).toMatchObject({ files: 1 });
    // a year on, a start keeps nothing
    t.tick(365 * DAY);
    const muchLater = new VaultAudit(t.dir, { now: () => t.at() });
    expect(muchLater.read().records).toEqual([]);
    expect(muchLater.kept()).toEqual({ files: 0, bytes: 0 });
    // while it is written: a closed file past its age goes within a day, though the open file is not due to be closed
    const u = make({ activeDays: 30, maxAgeDays: 180, files: 50 });
    u.audit.append(entry());
    for (let i = 0; i < 5; i++) { u.tick(31 * DAY); u.audit.append(entry()); }
    expect(u.closed()).toHaveLength(5);
    expect(u.closed()[0]).toBe('vault-access.20261110T120000000Z.jsonl');
    // day 179: the oldest closed file's newest record is 179 days old, and the open file 24
    u.tick(24 * DAY); u.audit.append(entry());
    expect(u.closed()).toHaveLength(5);
    // day 181: the write lets it go, and closes nothing
    u.tick(2 * DAY); u.audit.append(entry());
    expect(u.closed()).toHaveLength(4);
    expect(u.closed()).not.toContain('vault-access.20261110T120000000Z.jsonl');
    expect(u.lines()).toHaveLength(3);
  });

  it('keeps its count across a restart', () => {
    const t = make({ fileRecords: 4 });
    for (let i = 0; i < 3; i++) { t.tick(1000); t.audit.append(entry()); }
    const again = make({ fileRecords: 4 }, t.dir);
    again.tick(10_000);
    again.audit.append(entry());
    expect(again.closed()).toEqual([]);
    again.tick(1000); again.audit.append(entry());
    expect(again.closed()).toHaveLength(1);
    expect(again.lines()).toHaveLength(1);
    expect(again.audit.read().records).toHaveLength(5);
  });

  it('holds within its whole size at the shipped limits', () => {
    expect(AUDIT_LIMITS).toMatchObject({ fileBytes: 2 * 1024 * 1024, fileRecords: 10_000, files: 5, maxAgeDays: 180, activeDays: 30, lineBytes: 8192, excerptChars: 160 });
    expect((AUDIT_LIMITS.files + 1) * AUDIT_LIMITS.fileBytes).toBe(12 * 1024 * 1024);
    expect(new VaultAudit(tmpDir()).limits).toEqual(AUDIT_LIMITS);
  });

  it('refuses to hand anything over when it cannot write', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'trust'), { recursive: true });
    // a file where its folder should be
    fs.writeFileSync(path.join(dir, 'trust', 'audit'), 'not a folder');
    const audit = new VaultAudit(dir);
    let code: string | undefined;
    try { audit.append(entry()); } catch (error) { code = (error as { code?: string }).code; expect((error as Error).message).toMatch(/could not be written .* so nothing was handed over/); }
    expect(code).toBe('UNAVAILABLE');
    expect(audit.read().records).toEqual([]);
    expect(audit.kept()).toEqual({ files: 0, bytes: 0 });
  });
});

describe('reading it back', () => {
  it('gives the newest first, a page at a time, for one principal or one outcome', () => {
    const t = make({ fileRecords: 4 });
    const made: VaultAccessRecord[] = [];
    for (let i = 0; i < 10; i++) { t.tick(60_000); made.push(t.audit.append(entry({ for: { kind: i % 3 === 0 ? 'external' : 'agent', id: i % 3 === 0 ? 'aura' : A }, outcome: i % 2 ? 'denied' : 'allowed' }))); }
    const all = t.audit.read();
    expect(all).toEqual({ records: [...made].reverse(), more: false });
    const page = t.audit.read({ limit: 4 });
    expect(page).toEqual({ records: made.slice(6).reverse(), more: true });
    expect(t.audit.read({ limit: 4, before: page.records.at(-1)!.at })).toEqual({ records: made.slice(2, 6).reverse(), more: true });
    expect(t.audit.read({ limit: 4, before: made[2]!.at })).toEqual({ records: made.slice(0, 2).reverse(), more: false });
    expect(t.audit.read({ for: 'external:aura' }).records.map((r) => r.id)).toEqual([made[9]!, made[6]!, made[3]!, made[0]!].map((r) => r.id));
    expect(t.audit.read({ for: `agent:${A}`, outcome: 'denied' }).records.map((r) => r.id)).toEqual([made[7]!, made[5]!, made[1]!].map((r) => r.id));
    expect(t.audit.read({ for: 'agent:someone-else' }).records).toEqual([]);
    // the limit has a ceiling of its own
    expect(make().audit.read({ limit: 1_000_000 })).toEqual({ records: [], more: false });
    expect(t.audit.read({ limit: 0 }).records).toHaveLength(10);
  });

  it('skips a torn line and a record of a shape it does not know, and reads the rest', () => {
    const t = make();
    const a = t.audit.append(entry());
    fs.appendFileSync(t.audit.file, '{"v":1,"id":"va_torn","at":"2026-11-10T12:00:0\n{"v":2,"id":"va_newer","at":"2026-11-10T12:00:01.000Z","for":{"kind":"agent"},"matched":{}}\nnot json at all\n\n');
    t.tick(5000);
    const b = t.audit.append(entry());
    expect(t.audit.read().records).toEqual([b, a]);
  });
});
