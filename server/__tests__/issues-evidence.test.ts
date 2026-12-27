import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pageCookieOf } from './helpers.js';
import { ORIGIN, PNG, agent, issuesApp, key, owner, restartService } from './issues-fixture.js';
import { EVIDENCE_LIMITS } from '../../shared/issues.js';

/**
 * Issues and Releases, evidence (2026-11-19; assignment section 4). Section 12 row: attachment cleanup (issue-owned files
 * survive the seven-day prune of unsent uploads and the conversation's archive; no local path is exposed; names cannot
 * escape the store), plus explicit limits that refuse rather than evict, tombstones, idempotent uploads and bounded excerpts.
 */
const DAY = 86_400_000;

function fixture() {
  const f = issuesApp();
  const issue = f.h.ctx.issues!.create({ idempotencyKey: key(), projectId: 'aos', title: 'Screenshot shows a blank panel', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
  const base = `/api/issues/aos/${issue.id}`;
  const raw = (method: string, url: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}) => f.h.app.request(`${ORIGIN}${url}`, { method, ...init, headers: { cookie: pageCookieOf(f.h.ctx), ...init.headers } } as RequestInit);
  const upload = (name: string, body: BodyInit, headers: Record<string, string> = {}, idem = key('up')) => raw('POST', `${base}/evidence`, { headers: { ...f.page, 'content-type': 'application/octet-stream', 'x-evidence-name': encodeURIComponent(name), 'x-idempotency-key': idem, ...headers }, body });
  return { ...f, issue, base, raw, upload };
}

describe('issue evidence', () => {
  it('stores an upload in the issue\'s own store, never names a local path, shows only sniffed images inline, and retries once', async () => {
    const f = fixture();
    const res = await f.upload('blank panel.png', PNG, {}, 'upload-retry-0001');
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.evidence).toMatchObject({ kind: 'screenshot', name: 'blank panel.png', blob: { type: 'image/png', image: true, bytes: PNG.length }, provenance: 'manual', origin: { kind: 'upload' } });
    const again = await (await f.upload('blank panel.png', PNG, {}, 'upload-retry-0001')).json();
    expect(again).toMatchObject({ replayed: true, evidence: { id: body.evidence.id } });
    const list = await f.req('GET', `${f.base}/evidence`);
    expect(list.json.evidence).toHaveLength(1);
    const text = JSON.stringify(list.json) + JSON.stringify((await f.req('GET', f.base)).json);
    expect(text).not.toContain(f.h.ctx.issues!.evidence.root);
    expect(text).not.toContain(f.h.root);
    const img = await f.raw('GET', `${f.base}/evidence/${body.evidence.id}/file`);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('content-disposition')).toMatch(/^inline; filename="blank panel.png"/);
    expect(img.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await img.arrayBuffer())).toEqual(PNG);
    const log = await (await f.upload('server.log', 'line one\nline two')).json();
    const dl = await f.raw('GET', `${f.base}/evidence/${log.evidence.id}/file`);
    expect([dl.headers.get('content-type'), dl.headers.get('content-disposition')?.split(';')[0]]).toEqual(['application/octet-stream', 'attachment']);
  });

  it('a name can never escape the store, and a credentials-looking name is refused', async () => {
    const f = fixture();
    const r = await (await f.upload('..\\..\\..\\outside.txt', 'x')).json();
    expect(r.evidence.name).toBe('outside.txt');
    const file = f.h.ctx.issues!.evidenceFile('aos', f.issue.id, r.evidence.id).file;
    expect(path.relative(f.h.ctx.issues!.evidence.root, file).startsWith('..')).toBe(false);
    expect(path.basename(file)).toMatch(/^[a-f0-9]{64}$/);
    const secret = await f.upload('.env', 'TOKEN=1');
    expect(secret.status).toBe(403);
    expect((await f.raw('GET', `${f.base}/evidence/../../../etc/passwd/file`)).status).toBe(404);
  });

  it('survives the attachments\' seven-day prune and the conversation\'s archive (copy-on-attach)', async () => {
    const f = fixture(), ctx = f.h.ctx;
    const s = ctx.agents.managed!.create({ provider: 'claude', projectId: 'aos', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const att = await ctx.attachments.add('managed', s.id, 'crash.png', PNG);
    const r = await f.req('POST', `${f.base}/evidence/attachment`, { idempotencyKey: key(), conversationKind: 'managed', conversationId: s.id, attachmentId: att.id });
    expect(r.status).toBe(201);
    expect(r.json.evidence).toMatchObject({ kind: 'screenshot', name: 'crash.png', origin: { kind: 'attachment', conversationKind: 'managed', conversationId: s.id, attachmentId: att.id } });
    // a week later the unsent attachment is swept, and the conversation is archived
    expect(ctx.attachments.sweep({ now: Date.now() + 8 * DAY }).removed).toBe(1);
    expect(ctx.attachments.list('managed', s.id)).toEqual([]);
    ctx.agents.managed!.archive(s.id);
    const dl = await f.raw('GET', `${f.base}/evidence/${r.json.evidence.id}/file`);
    expect(dl.status).toBe(200);
    expect(Buffer.from(await dl.arrayBuffer())).toEqual(PNG);
    // the evidence store is outside every conversation's folder the sweep reads
    expect(path.relative(ctx.attachments.folder('managed', s.id), f.h.ctx.issues!.evidenceFile('aos', f.issue.id, r.json.evidence.id).file).startsWith('..')).toBe(true);
  });

  it('removal leaves an attributable tombstone and makes the bytes unavailable; bytes another issue holds stay for it', async () => {
    const f = fixture(), svc = f.h.ctx.issues!;
    const other = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Same screenshot elsewhere', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
    const mine = await (await f.upload('shared.png', PNG)).json();
    const theirs = await svc.addEvidenceUpload('aos', other.id, { name: 'shared.png', body: new Uint8Array(PNG), idempotencyKey: key() }, owner);
    const blob = svc.evidenceFile('aos', f.issue.id, mine.evidence.id).file;
    expect(svc.evidenceFile('aos', other.id, theirs.evidence.id).file).toBe(blob);
    const removed = await f.req('POST', `${f.base}/evidence/${mine.evidence.id}/remove`, { reason: 'Contains a private window' });
    expect(removed.json.issue.evidence[0]).toMatchObject({ id: mine.evidence.id, removed: { reason: 'Contains a private window', by: { kind: 'owner' } } });
    expect((await f.raw('GET', `${f.base}/evidence/${mine.evidence.id}/file`)).status).toBe(410);
    expect(fs.existsSync(blob)).toBe(true);
    svc.removeEvidence('aos', other.id, theirs.evidence.id, 'not needed', owner);
    expect(fs.existsSync(blob)).toBe(false);
    expect((await f.req('GET', `${f.base}/activity`)).json.events.map((e: { op: string }) => e.op)).toContain('evidence.remove');
  });

  it('refuses past its limits with a clear error and keeps what it had (never evicting)', async () => {
    const f = fixture();
    const big = await f.upload('huge.bin', 'x', { 'content-length': String(EVIDENCE_LIMITS.fileBytes + 1) });
    expect(big.status).toBe(413);
    for (let i = 0; i < EVIDENCE_LIMITS.perIssueFiles; i++) expect((await f.upload(`file-${i}.txt`, `content ${i}`)).status).toBe(201);
    const over = await f.upload('one-more.txt', 'more');
    expect(over.status).toBe(413);
    expect((await over.json()).error).toMatch(/at most 40 files of evidence/);
    expect((await f.req('GET', `${f.base}/evidence`)).json.evidence).toHaveLength(EVIDENCE_LIMITS.perIssueFiles);
  });

  it('keeps a bounded excerpt, gives an agent a shorter one, and fetches more on demand', () => {
    const f = fixture(), svc = f.h.ctx.issues!;
    const long = 'x'.repeat(EVIDENCE_LIMITS.excerptChars + 5000);
    const r = svc.addEvidenceText('aos', f.issue.id, { idempotencyKey: key(), kind: 'test-output', name: 'vitest.txt', text: long }, agent());
    expect(r.evidence).toMatchObject({ truncated: true, provenance: 'agent-reported' });
    expect(r.evidence.text!.length).toBe(EVIDENCE_LIMITS.excerptChars);
    expect(svc.listEvidence('aos', f.issue.id, { agent: true })[0]!.text!.length).toBe(EVIDENCE_LIMITS.agentExcerptChars);
    const page = svc.evidenceExcerpt('aos', f.issue.id, r.evidence.id, { offset: 0, max: 1000 });
    expect(page).toMatchObject({ offset: 0, total: EVIDENCE_LIMITS.excerptChars, more: true });
    expect(page.text.length).toBe(1000);
  });

  it('a crash between the bytes and the record leaves no orphan after recovery', async () => {
    const f = fixture();
    const crashing = restartService(f.h, { faults: { afterEvidenceBlob: () => { throw new Error('stopped after the bytes'); } } });
    await expect(crashing.addEvidenceUpload('aos', f.issue.id, { name: 'orphan.txt', body: new TextEncoder().encode('orphan bytes'), idempotencyKey: key() }, owner)).rejects.toThrow(/stopped after the bytes/);
    const restarted = restartService(f.h);
    expect(restarted.recover().evidenceReleased).toBe(1);
    expect(restarted.evidence.totalBytes()).toBe(0);
    expect(restarted.get('aos', f.issue.id).evidence).toHaveLength(0);
  });
});
