import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ME, docId, faultyFs, lines, quiet, rig, sha, stateOf, until, type Faults, type Rig } from './fixtures.js';

/**
 * The disk bridge with real folders and the real recursive watcher: attaching a checkout with dirty local work (A02),
 * external saves with the baseline current and with the document advanced (A12), save-by-rename and duplicate
 * notifications, the bridge's own writes causing nothing (no loop), the format guard, and deletes and renames from the
 * project against a locally modified file.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const BASE = lines('one', 'two', 'three', 'four', 'five', 'six');

describe('attaching a checkout (A02)', () => {
  it('attaches identical files silently, keeps dirty local work, writes what is missing and lists extra files', async () => {
    r = rig();
    const [same, dirty, missing, crlf] = [1, 2, 3, 4].map(docId) as [string, string, string, string];
    r.docs.add(same, BASE);
    r.docs.add(dirty, BASE);
    r.docs.add(missing, lines('new from the project'));
    r.docs.add(crlf, lines('alpha', 'beta'));
    r.write('same.md', BASE);
    r.write('src/dirty.md', BASE.replace('three', 'my local three'));
    r.write('crlf.md', 'alpha\r\nbeta\r\n');
    r.write('extra/local-only.txt', 'mine');
    r.write('.git/HEAD', 'ref: refs/heads/main\n');
    const before = { same: fs.statSync(r.file('same.md')).mtimeMs, dirty: fs.statSync(r.file('src/dirty.md')).mtimeMs };
    const b = r.make({ mapping: { 'same.md': same, 'src/dirty.md': dirty, 'missing/new.md': missing, 'crlf.md': crlf } });
    const snap = await b.start();
    expect(stateOf(b, 'same.md')).toMatchObject({ state: 'in-sync', diskHash: sha(BASE), revision: 1 });
    expect(fs.statSync(r.file('same.md')).mtimeMs).toBe(before.same);
    // Dirty local work: never overwritten, kept in the side store, with the three choices.
    expect(stateOf(b, 'src/dirty.md')).toMatchObject({ state: 'dirty-local', choices: ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'] });
    expect(r.read('src/dirty.md')).toContain('my local three');
    expect(fs.statSync(r.file('src/dirty.md')).mtimeMs).toBe(before.dirty);
    const preserved = stateOf(b, 'src/dirty.md')!.preserved!;
    expect(fs.readFileSync(path.join(r.state, 'preserved', preserved.hash), 'utf8')).toContain('my local three');
    // The same text with Windows line ends is the same content, and later writes keep them.
    expect(stateOf(b, 'crlf.md')).toMatchObject({ state: 'in-sync' });
    expect(r.read('missing/new.md')).toBe(lines('new from the project'));
    expect(snap.extraLocal).toEqual(['extra/local-only.txt']);
    expect(r.docs.submitted).toEqual([]);
    expect(r.docs.proposals).toEqual([]);
    r.docs.set(crlf, lines('alpha', 'beta', 'gamma'));
    await until(() => expect(r.read('crlf.md')).toBe('alpha\r\nbeta\r\ngamma\r\n'));
  }, 30_000);

  it('the choices: keep mine as a proposal, or take the project\'s and keep mine beside it', async () => {
    r = rig();
    const [a, c] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    r.docs.add(c, BASE);
    r.write('a.md', 'mine a\n');
    r.write('dir/c.md', 'mine c\n');
    const b = r.make({ mapping: { 'a.md': a, 'dir/c.md': c } });
    await b.start();
    const viewA = await b.resolveLocal('a.md', 'keep-mine-as-proposal');
    expect(viewA).toMatchObject({ state: 'proposal-pending' });
    expect(r.docs.proposals).toHaveLength(1);
    expect(r.docs.proposals[0]!.proposal).toMatchObject({ proposed: { text: 'mine a\n' }, current: { text: BASE }, origin: { kind: 'tool', actor: ME, tool: 'external-tool' } });
    expect(r.read('a.md')).toBe('mine a\n');
    // The project takes the proposal: the document now equals the file, which is in step again.
    r.docs.set(a, 'mine a\n');
    await until(() => expect(stateOf(b, 'a.md')?.state).toBe('in-sync'));
    const viewC = await b.resolveLocal('dir/c.md', 'take-project-keep-side-file');
    expect(r.read('dir/c.md')).toBe(BASE);
    const side = fs.readdirSync(r.file('dir')).find((n) => n.startsWith('c.mine-'))!;
    expect(fs.readFileSync(path.join(r.file('dir'), side), 'utf8')).toBe('mine c\n');
    expect(viewC).toMatchObject({ state: 'in-sync' });
    expect(r.docs.submitted).toEqual([]);
  }, 30_000);

  it('a different base is a paused state with a separate folder offered; nothing is written', async () => {
    r = rig();
    r.docs.add(docId(1), BASE);
    const b = r.make({ mapping: { 'a.md': docId(1) }, base: { local: 'feature', project: 'main' } });
    const snap = await b.start();
    expect(snap).toMatchObject({ status: 'paused', pause: { reason: 'base-mismatch', options: ['resume', 'use-separate-folder'] } });
    expect(fs.existsSync(r.file('a.md'))).toBe(false);
    await b.resume({ base: { local: 'main', project: 'main' } });
    expect(r.read('a.md')).toBe(BASE);
  });

  it('versioned-only and too-large files are tracked by hash and reported only once shared, never live-bridged or written', async () => {
    r = rig();
    const [pic, big] = [docId(1), docId(2)];
    const picBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    r.docs.addVersioned(pic, sha(picBytes));
    r.docs.add(big, BASE);
    // The local picture is the project's version: tracked. The large log is local work over a live document: held.
    r.write('art/logo.png', picBytes);
    const huge = 'x'.repeat(4 * 1024 * 1024 + 10);
    r.write('big.log', huge);
    const b = r.make({ mapping: { 'art/logo.png': pic, 'big.log': big } });
    await b.start();
    expect(r.docs.artifacts).toEqual([]);
    expect(stateOf(b, 'art/logo.png')?.state).toBe('versioned-only');
    expect(stateOf(b, 'big.log')).toMatchObject({ state: 'dirty-local', preserved: { stored: false, size: huge.length } });
    // The project's live text for it does not replace the large local file.
    r.docs.set(big, BASE.replace('one', 'uno'));
    await quiet(b);
    expect(r.read('big.log')).toBe(huge);
    expect(r.docs.submitted).toEqual([]);
    await quiet(b);
    // A new local version of the picture is reported with its hash; nothing is written back.
    const next = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 7, 7, 7, 7]);
    fs.writeFileSync(r.file('art/logo.png'), next);
    await until(() => expect(r.docs.artifacts.map((a) => a.hash)).toContain(sha(next)));
    expect(fs.readFileSync(r.file('art/logo.png'))).toEqual(next);
    expect(r.docs.submitted).toEqual([]);
  }, 30_000);
});

describe('external saves (A12)', () => {
  it('with the baseline current: one attributed change by the local person, origin external-tool, and nothing written back', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    r.write('a.md', BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    const saved = BASE.replace('three', 'THREE');
    r.write('a.md', saved);
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    expect(r.docs.submitted[0]).toMatchObject({ actor: ME, origin: 'external-tool', kind: 'applied', edits: [{ from: 8, to: 13, insert: 'THREE' }] });
    expect(r.docs.text(id)).toBe(saved);
    await quiet(b);
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'in-sync', diskHash: sha(saved), revision: 2 });
    expect(r.docs.submitted).toHaveLength(1);
  }, 30_000);

  it('with the document advanced: non-overlapping edits merge and the merge is projected', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await quiet(b);
    // A peer's change is accepted but its notification has not reached the bridge yet when the editor saves.
    r.docs.set(id, BASE.replace('one', 'ONE (peer)'), { notify: false });
    r.write('a.md', BASE.replace('six', 'SIX (editor)'));
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    expect(r.docs.submitted[0]!.kind).toBe('merged');
    const merged = BASE.replace('one', 'ONE (peer)').replace('six', 'SIX (editor)');
    expect(r.docs.text(id)).toBe(merged);
    await until(() => expect(r.read('a.md')).toBe(merged));
    await quiet(b);
    expect(r.docs.submitted).toHaveLength(1);
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
  }, 30_000);

  it('with the document advanced: overlapping edits become a conflict proposal with every text kept, and nothing is overwritten', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await quiet(b);
    const current = BASE.replace('three', 'three (peer)');
    const external = BASE.replace('three', 'three (editor)');
    r.docs.set(id, current, { notify: false });
    r.write('a.md', external);
    await until(() => expect(r.docs.proposals).toHaveLength(1));
    expect(r.docs.proposals[0]!.proposal).toMatchObject({ base: { text: BASE }, current: { text: current }, proposed: { text: external }, reason: 'overlap', origin: { actor: ME, tool: 'external-tool' } });
    expect(r.docs.submitted).toEqual([]);
    expect(r.docs.text(id)).toBe(current);
    expect(r.read('a.md')).toBe(external);
    await until(() => expect(stateOf(b, 'a.md')?.state, JSON.stringify(stateOf(b, 'a.md'))).toBe('conflict'));
    const view = stateOf(b, 'a.md')!;
    expect(view).toMatchObject({ state: 'conflict', proposalId: r.docs.proposals[0]!.proposal.id });
    expect(fs.readFileSync(path.join(r.state, 'preserved', view.preserved!.hash), 'utf8')).toBe(external);
    // The document moving on does not overwrite the held file.
    r.docs.set(id, current.replace('one', 'uno'));
    await quiet(b);
    expect(r.read('a.md')).toBe(external);
  }, 30_000);

  it('save-by-rename and a duplicate notification are one change', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await quiet(b);
    const saved = BASE.replace('two', 'TWO');
    // An editor's atomic save: write a temporary file, then rename it over the target; then touch it again.
    const tmp = r.file('.a.md.swp');
    fs.writeFileSync(tmp, saved);
    fs.renameSync(tmp, r.file('a.md'));
    fs.utimesSync(r.file('a.md'), new Date(), new Date());
    fs.writeFileSync(r.file('a.md'), saved);
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    await quiet(b, 500);
    expect(r.docs.submitted).toHaveLength(1);
    expect(r.docs.text(id)).toBe(saved);
  }, 30_000);

  it('delete then create is one change, not a removal', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    await quiet(b);
    fs.rmSync(r.file('a.md'));
    fs.writeFileSync(r.file('a.md'), BASE.replace('four', 'FOUR'));
    await until(() => expect(r.docs.submitted).toHaveLength(1));
    await quiet(b);
    expect(stateOf(b, 'a.md')?.state).toBe('in-sync');
  }, 30_000);
});

describe('projection to disk', () => {
  it('the bridge\'s own write causes no change, also under a format-on-save that rewrites the same content', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, BASE);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    const next = BASE.replace('five', 'FIVE');
    r.docs.set(id, next);
    await until(() => expect(r.read('a.md')).toBe(next));
    await quiet(b);
    expect(r.docs.submitted).toEqual([]);
    // An editor with format-on-save writes the identical bytes back.
    fs.writeFileSync(r.file('a.md'), next);
    await quiet(b);
    expect(r.docs.submitted).toEqual([]);
    expect(stateOf(b, 'a.md')).toMatchObject({ state: 'in-sync', revision: 2 });
    // No temporary file is left beside it.
    expect(fs.readdirSync(r.root)).toEqual(['a.md']);
  }, 30_000);

  it('two formatters rewriting each other stop after one round', async () => {
    r = rig();
    const id = docId(1);
    const tabs = lines('\tindented');
    const spaces = lines('    indented');
    r.docs.add(id, tabs);
    r.write('a.md', tabs);
    const b = r.make({ mapping: { 'a.md': id } });
    await b.start();
    // The project's formatter turns spaces back into tabs whenever the folder's formatter submits spaces.
    r.docs.afterSubmit = (change) => { if (change.text === spaces) setTimeout(() => r.docs.set(id, tabs), 10); };
    // The folder's formatter turns tabs into spaces whenever they are written.
    const watcher = fs.watch(r.root, () => { try { if (fs.readFileSync(r.file('a.md'), 'utf8') === tabs) fs.writeFileSync(r.file('a.md'), spaces); } catch { /* mid-write */ } });
    try {
      r.write('a.md', spaces);
      await until(() => expect(stateOf(b, 'a.md')?.state).toBe('cycle-guarded'), 8_000);
      expect(r.docs.submitted).toHaveLength(1);
      await quiet(b, 500);
      expect(r.docs.submitted).toHaveLength(1);
    } finally { watcher.close(); }
  }, 30_000);

  it('a delete from the project removes an unmodified file and keeps a locally modified one', async () => {
    r = rig();
    const [a, c] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    r.docs.add(c, BASE);
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': a, 'c.md': c }, fs: faultyFs(faults) });
    await b.start();
    r.docs.notify({ kind: 'delete', docId: a, path: 'a.md' });
    await until(() => expect(fs.existsSync(r.file('a.md'))).toBe(false));
    await quiet(b);
    // A local edit the watcher has not delivered yet: the bridge reads the file before deleting and finds it changed.
    faults.muteWatch = true;
    fs.writeFileSync(r.file('c.md'),'my unsaved idea\n');
    r.docs.notify({ kind: 'delete', docId: c, path: 'c.md' });
    await until(() => expect(stateOf(b, 'c.md')?.state).toBe('deleted-in-project-kept'));
    expect(r.read('c.md')).toBe('my unsaved idea\n');
    expect(stateOf(b, 'a.md')).toBeUndefined();
  }, 30_000);

  it('a rename from the project moves an unmodified file and keeps a locally modified one under its old name', async () => {
    r = rig();
    const [a, c] = [docId(1), docId(2)];
    r.docs.add(a, BASE);
    r.docs.add(c, lines('c text'));
    const faults: Faults = {};
    const b = r.make({ mapping: { 'a.md': a, 'c.md': c }, fs: faultyFs(faults) });
    await b.start();
    r.docs.notify({ kind: 'rename', docId: a, from: 'a.md', to: 'moved/a2.md' });
    await until(() => expect(fs.existsSync(r.file('moved/a2.md'))).toBe(true));
    expect(fs.existsSync(r.file('a.md'))).toBe(false);
    expect(r.read('moved/a2.md')).toBe(BASE);
    await quiet(b);
    // As above, the local edit reaches the bridge only through the rename's own read.
    faults.muteWatch = true;
    fs.writeFileSync(r.file('c.md'), 'local edit\n');
    r.docs.notify({ kind: 'rename', docId: c, from: 'c.md', to: 'c2.md' });
    await until(() => expect(stateOf(b, 'c.md')?.state).toBe('renamed-in-project-kept'));
    await until(() => expect(fs.existsSync(r.file('c2.md'))).toBe(true));
    expect(r.read('c.md')).toBe('local edit\n');
    expect(r.read('c2.md')).toBe(lines('c text'));
    faults.muteWatch = false;
    await quiet(b);
    expect(r.docs.submitted).toEqual([]);
    expect(stateOf(b, 'moved/a2.md')?.state).toBe('in-sync');
    expect(stateOf(b, 'c2.md')?.state).toBe('in-sync');
  }, 30_000);
});
