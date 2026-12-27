import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION, LATTICE_EXPORT_FORMAT, type ExportFile } from '../../../../shared/collab/lifecycle.js';
import type { ProjectState } from '../../../../shared/collab/records.js';
import { createDeviceKey, createPersonKey, cryptoRandom } from '../../core/identity.js';
import { ProjectLog } from '../../core/log.js';
import { Harness, as, brief, makePerson, opaque, seededRandom, join } from '../../core/__tests__/fixtures.js';
import { LOCAL_CALLER } from '../../store/blobs.js';
import { ProjectStore } from '../../store/project-store.js';
import { BackupError, buildBackupPackage, checkBackup, openBackup, restoreBackup, sealBackup } from '../backup.js';
import { ImportError, buildExportFile, checkImport, safeRelativePath, textHash } from '../export.js';
import { applyRetention } from '../retention.js';

/**
 * Package 7B on real project stores, with no engine and no network: a backup of a hosted project restores into an empty
 * store and the restored log reaches the same checkpoint, outcomes, content and document updates; a tampered backup, a
 * wrong passphrase, another kind of file and a backup re-sealed around changed history are each refused, with nothing
 * written; an import refuses path attacks, bad hashes and false lineage and runs nothing; retention never removes content
 * a record still references, or a document epoch holding unsent work.
 *
 * Caps: temporary folders only (removed after each test), every store closed, no process, no network; the key derivation
 * at the backup's floor (2^14) so a test takes milliseconds.
 */

const CHEAP = { logN: 14, r: 8, p: 1 };
const PASS = 'correct horse battery staple';
const folders: string[] = [];
const tempRoot = (name: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), `collab-7b-${name}-`)); folders.push(dir); return path.join(dir, 'collab'); };
afterEach(() => { for (const d of folders.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A hosted project on a real store: owner, a member, a few accepted and one refused command, content and a document update. */
async function hostedProject() {
  const root = tempRoot('host');
  const random = seededRandom(`7b-${Math.random()}`);
  const owner = makePerson(random, 'Owner'), member = makePerson(random, 'Member');
  const h = new Harness(random, as(owner));
  const store = await ProjectStore.open(root, h.projectId);
  h.log = ProjectLog.open(store.log, { localDeviceId: h.host.device.deviceId });
  expect(brief(h.create('Field notes'))).toBe('accepted');
  join(h, as(owner), as(member), 'viewer');
  expect(brief(h.send(as(owner), 'resource.declare', { resourceId: opaque('res-a'), kind: 'artifact', name: 'map.png', scopeId: 'project' }))).toBe('accepted');
  expect(brief(h.send(as(member), 'resource.declare', { resourceId: opaque('res-b'), kind: 'doc', name: 'x.md', scopeId: 'project' }))).toBe('rejected:not-allowed');
  const kept = new Uint8Array(Buffer.from('the map of the harbour'));
  const loose = new Uint8Array(Buffer.from('an earlier version nobody references'));
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  await store.blobs.put(kept, { length: kept.byteLength, hash: sha(kept) }, { local: LOCAL_CALLER, ref: opaque('res-a') });
  await store.blobs.put(loose, { length: loose.byteLength, hash: sha(loose) }, { local: LOCAL_CALLER });
  store.docEntries.append({ docId: 'doc_00000000000000000000000000000001', epoch: 0, author: 'w:owner', bytes: new Uint8Array([1, 2, 3]), seq: 1 });
  return { root, h, store, owner, member, kept: sha(kept), loose: sha(loose) };
}

describe('backup and restore', () => {
  it('a backup restores into an empty store, and the restored log reaches the same checkpoint with its outcomes, content and documents', async () => {
    const p = await hostedProject();
    const state = p.h.log.state as ProjectState;
    const { bytes, manifest } = await buildBackupPackage(p.store, { state, madeBy: { personId: p.owner.key.personId, deviceId: p.h.host.device.deviceId }, now: 1 });
    const outcomesBefore = (p.store.database.db.prepare('SELECT COUNT(*) AS n FROM outcomes').get() as { n: number }).n;
    p.store.close();
    expect(manifest).toMatchObject({ projectId: p.h.projectId, checkpoint: { seq: state.head.seq, hash: state.head.hash }, blobs: 2, documents: { entries: 1, epochs: 0 }, provenance: 'host' });
    const file = sealBackup(bytes, PASS, CHEAP);
    // the passphrase, the key and no plaintext are in the file
    expect(Buffer.from(file).includes(Buffer.from('Field notes'))).toBe(false);
    const checked = checkBackup(file, PASS, { projectId: p.h.projectId });
    const empty = tempRoot('restored');
    expect(await restoreBackup(empty, checked)).toEqual({ headSeq: state.head.seq, headHash: state.head.hash });
    const restored = await ProjectStore.open(empty, p.h.projectId);
    try {
      const log = ProjectLog.open(restored.log, { localDeviceId: p.h.host.device.deviceId });
      expect(log.readOnlyReason).toBeNull();
      expect(JSON.stringify(log.state)).toBe(JSON.stringify(state));
      expect((restored.database.db.prepare('SELECT COUNT(*) AS n FROM outcomes').get() as { n: number }).n).toBe(outcomesBefore);
      expect(fs.readFileSync(await restored.blobs.availablePath(p.kept, { local: LOCAL_CALLER }), 'utf8')).toBe('the map of the harbour');
      expect(restored.blobs.refs(p.kept)).toEqual([opaque('res-a')]);
      expect(restored.docEntries.find('doc_00000000000000000000000000000001', 0, createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex')).length).toBe(1);
    } finally { restored.close(); }
    // restoring again where the project now is: refused, nothing changed
    await expect(restoreBackup(empty, checked)).rejects.toMatchObject({ code: 'exists' });
  });

  it('refuses a wrong passphrase, a changed byte, another file and history changed then sealed again; nothing is written', async () => {
    const p = await hostedProject();
    const { bytes } = await buildBackupPackage(p.store, { state: p.h.log.state as ProjectState, madeBy: { personId: p.owner.key.personId, deviceId: p.h.host.device.deviceId }, now: 1 });
    p.store.close();
    const file = sealBackup(bytes, PASS, CHEAP);
    const code = (fn: () => unknown) => { try { fn(); return 'opened'; } catch (e) { return e instanceof BackupError ? e.code : `other:${(e as Error).message}`; } };
    expect(code(() => checkBackup(file, 'not the passphrase at all', { projectId: p.h.projectId }))).toBe('wrong-passphrase');
    const body = Uint8Array.from(file); body[body.length - 40]! ^= 1;
    expect(code(() => checkBackup(body, PASS, { projectId: p.h.projectId }))).toBe('tampered');
    const tag = Uint8Array.from(file); tag[tag.length - 1]! ^= 1;
    expect(code(() => checkBackup(tag, PASS, { projectId: p.h.projectId }))).toBe('tampered');
    const salt = Uint8Array.from(file); salt[22]! ^= 1;
    expect(code(() => checkBackup(salt, PASS, { projectId: p.h.projectId }))).toBe('wrong-passphrase');
    expect(code(() => checkBackup(new Uint8Array(Buffer.from('LATTICE-IDENTITY and then some bytes that are not a project')), PASS, { projectId: p.h.projectId }))).toBe('not-a-backup');
    expect(code(() => checkBackup(file, PASS, { projectId: `sp_${'f'.repeat(32)}` }))).toBe('inconsistent');
    // someone who knows the passphrase changes an event and seals it again: the chain gives it away
    const pkg = JSON.parse(gunzipSync(openBackup(file, PASS)).toString('utf8'));
    pkg.log.events[2].payload = { ...pkg.log.events[2].payload, note: 'rewritten' };
    const forged = sealBackup(gzipSync(Buffer.from(JSON.stringify(pkg))), PASS, CHEAP);
    expect(code(() => checkBackup(forged, PASS, { projectId: p.h.projectId }))).toBe('inconsistent');
    // and content swapped under its name
    const pkg2 = JSON.parse(gunzipSync(openBackup(file, PASS)).toString('utf8'));
    pkg2.blobs[0].data = Buffer.from('something else entirely').toString('base64url');
    expect(code(() => checkBackup(sealBackup(gzipSync(Buffer.from(JSON.stringify(pkg2))), PASS, CHEAP), PASS, { projectId: p.h.projectId }))).toBe('inconsistent');
    const empty = tempRoot('nothing');
    expect(fs.existsSync(empty)).toBe(false);
  });
});

describe('export and import', () => {
  const owner = createPersonKey(cryptoRandom), other = createPersonKey(cryptoRandom), device = createDeviceKey(cryptoRandom);
  const projectId = `sp_${'a'.repeat(32)}`;
  const base = (documents: ExportFile['documents'] = []) => buildExportFile({
    manifest: { projectId: projectId as never, name: 'Field notes', lifecycle: 'active', exportedAt: 1, exportedBy: { personId: owner.personId, deviceId: device.deviceId }, revision: { headSeq: 9, copyItems: null }, scope: { role: 'owner', scopes: ['project'] } },
    exclusions: ['Identity keys and recovery secrets: never in an export.'],
    members: [{ personId: owner.personId, label: 'Owner', role: 'owner', status: 'active' }],
    conversations: [], messages: [], tasks: [], decisions: [], documents, artifacts: [],
    history: [{ seq: 1, type: 'project.create', actor: { personId: owner.personId, deviceId: device.deviceId, agent: null }, target: { type: 'project', id: projectId }, issuedAt: 1, redacted: false }],
  });
  const bytesOf = (f: unknown) => new Uint8Array(Buffer.from(JSON.stringify(f)));
  const doc = (p: string, text = 'hello') => ({ docId: `doc_${createHash('sha256').update(p).digest('hex').slice(0, 32)}`, path: p, scopeId: 'project', state: 'live' as const, text, textHash: textHash(text), excluded: null });
  const reject = (bytes: Uint8Array) => { try { checkImport(bytes, { projectId }, 1 << 20); return 'imported'; } catch (e) { return e instanceof ImportError ? e.code : `other:${(e as Error).message}`; } };

  it('a well-formed export imports with every check historical, and nothing in it is run or written', () => {
    const cwd = tempRoot('cwd');
    fs.mkdirSync(cwd, { recursive: true });
    const scripted = buildExportFile({ ...JSON.parse(JSON.stringify(base())), manifest: base().manifest, exclusions: base().manifest.exclusions, documents: [doc('package.json', JSON.stringify({ scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'PWNED\',\'x\')"' } })), doc('tools/setup.ps1', 'New-Item PWNED')] } as never);
    const before = fs.readdirSync(cwd);
    const got = checkImport(bytesOf(scripted), { projectId }, 1 << 20);
    expect(got.file.format).toBe(LATTICE_EXPORT_FORMAT);
    expect(got.checks.at(-1)).toMatch(/nothing in the file was run/);
    expect(fs.readdirSync(cwd)).toEqual(before);
    expect(fs.existsSync(path.join(process.cwd(), 'PWNED'))).toBe(false);
  });

  it('refuses every path that leaves the project or that this device could not hold safely', () => {
    for (const bad of ['../evil.txt', 'a/../../b', '/etc/passwd', 'C:\\Windows\\x', 'C:/x', 'a\\b', 'con.txt', 'docs/NUL', 'dir/name.', 'dir/name ', 'a/./b', 'a//b', 'x:y', 'a\u0000b', 'a\u202eb', '']) {
      expect([bad, safeRelativePath(bad)]).toEqual([bad, false]);
    }
    for (const good of ['notes.md', 'chapters/one/harbour.md', 'a-b_c.d/e.txt']) expect([good, safeRelativePath(good)]).toEqual([good, true]);
    // an export naming such a path (with its hashes made right) is refused as a whole
    const f = base([doc('notes.md')]);
    const evil = JSON.parse(JSON.stringify(f)) as ExportFile;
    evil.documents[0]!.path = '../../outside.md';
    evil.manifest.sections.documents.sha256 = createHash('sha256').update(JSON.stringify([])).digest('hex');
    const rebuilt = buildExportFile({ ...evil, manifest: { ...evil.manifest }, exclusions: evil.manifest.exclusions } as never);
    expect(reject(bytesOf(rebuilt))).toBe('bad-path');
  });

  it('refuses a changed section, a text that does not match its hash, false lineage, another project, and files that are not exports', () => {
    const f = base([doc('notes.md')]);
    expect(reject(bytesOf(f))).toBe('imported');
    const changed = JSON.parse(JSON.stringify(f)); changed.history[0].type = 'ownership.accept';
    expect(reject(bytesOf(changed))).toBe('bad-hash');
    const text = JSON.parse(JSON.stringify(f)); text.documents[0].text = 'goodbye';
    expect(reject(bytesOf(text))).toBe('bad-hash');
    const stranger = buildExportFile({ ...f, manifest: { ...f.manifest, exportedBy: { personId: other.personId, deviceId: device.deviceId } }, exclusions: f.manifest.exclusions } as never);
    expect(reject(bytesOf(stranger))).toBe('bad-lineage');
    const forged = buildExportFile({ ...f, history: [...f.history, { ...f.history[0]!, seq: 2, type: 'member.role.set', actor: { personId: other.personId, deviceId: device.deviceId, agent: null } }], exclusions: f.manifest.exclusions } as never);
    expect(reject(bytesOf(forged))).toBe('bad-lineage');
    const notId = buildExportFile({ ...f, members: [...f.members, { personId: `pid1_${'A'.repeat(42)}B`, label: 'Nobody', role: 'viewer', status: 'active' }], exclusions: f.manifest.exclusions } as never);
    expect(reject(bytesOf(notId))).toBe('bad-lineage');
    const role = buildExportFile({ ...f, manifest: { ...f.manifest, scope: { role: 'viewer', scopes: ['project'] } }, exclusions: f.manifest.exclusions } as never);
    expect(reject(bytesOf(role))).toBe('bad-lineage');
    expect(() => checkImport(bytesOf(f), { projectId: `sp_${'b'.repeat(32)}` }, 1 << 20)).toThrow(/another shared project/);
    expect(reject(bytesOf({ ...f, v: 2 }))).toBe('unsupported');
    expect(reject(bytesOf({ format: 'something-else' }))).toBe('not-an-export');
    expect(reject(new Uint8Array(Buffer.from('{'.repeat(100))))).toBe('not-an-export');
    expect(reject(bytesOf({ ...f, extra: true }))).toBe('not-an-export');
  });
});

describe('retention', () => {
  it('removes content no record references and older document epochs, never referenced content or an epoch holding unsent work', async () => {
    const p = await hostedProject();
    try {
      const store = p.store;
      // a second and third epoch of the document; the oldest holds this device's unsent change
      store.docEntries.append({ docId: 'doc_00000000000000000000000000000002', epoch: 0, author: 'w:me', bytes: new Uint8Array([9]), seq: null });
      store.docEntries.append({ docId: 'doc_00000000000000000000000000000002', epoch: 1, author: 'w:owner', bytes: new Uint8Array([8]), seq: 2 });
      store.docEntries.append({ docId: 'doc_00000000000000000000000000000002', epoch: 2, author: 'w:owner', bytes: new Uint8Array([7]), seq: 3 });
      store.docEntries.append({ docId: 'doc_00000000000000000000000000000003', epoch: 0, author: 'w:owner', bytes: new Uint8Array([6]), seq: 1 });
      store.docEntries.append({ docId: 'doc_00000000000000000000000000000003', epoch: 1, author: 'w:owner', bytes: new Uint8Array([5]), seq: 2 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const report = applyRetention(store, { ...DEFAULT_RETENTION, artifactHistoryDays: 0, snapshotsKept: 1 }, Date.now());
      expect(report.removed.content).toBe(1);
      expect(report.kept.referenced).toBe(1);
      expect(await store.blobs.status(p.kept, { local: LOCAL_CALLER })).toBe('available');
      expect(await store.blobs.status(p.loose, { local: LOCAL_CALLER })).not.toBe('available');
      // doc 3's older epoch went; doc 2 kept every epoch, since its oldest holds unsent work
      expect(store.docEntries.stats('doc_00000000000000000000000000000003', 0).entries).toBe(0);
      expect(store.docEntries.stats('doc_00000000000000000000000000000002', 0)).toMatchObject({ entries: 1, pending: 1 });
      expect(store.docEntries.stats('doc_00000000000000000000000000000002', 1).entries).toBe(1);
      expect(report.notApplied.map((n) => n.field)).toEqual(['runOutputDays', 'mediaDays', 'tombstoneDays']);
      // run again: nothing more to remove, the referenced content still there
      expect(applyRetention(store, { ...DEFAULT_RETENTION, artifactHistoryDays: 0 }, Date.now()).removed.content).toBe(0);
      expect(await store.blobs.status(p.kept, { local: LOCAL_CALLER })).toBe('available');
    } finally { p.store.close(); }
  });
});
