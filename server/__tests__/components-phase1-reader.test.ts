import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tmpDir } from './helpers.js';
import { questionRecord, studioRecord } from './components-fixture.js';
import type * as Components from '../../shared/components.js';

// A build that does not know the Studio result (Phase 2, 2026-11-25, docs/COMPONENTS.md "Phase 2"): its registry has the
// question alone, as the Phase 1 build's did. The reader of that build looks the type up before it reads anything else, so a
// Studio result, with its links, presses and evidence, is listed as its stored text and never rewritten; the evidence folder
// beside the records is not one of the names its loader reads. The registry is replaced for this file only.
vi.mock('../../shared/components.js', async (original) => {
  const real = await original<typeof Components>();
  return { ...real, componentType: (type: string) => (type === 'question' ? real.QUESTION : undefined) };
});
const { ManagedComponents } = await import('../agents/managed/components.js');
const { componentType } = await import('../../shared/components.js');
const { drawsAs } = await import('../../client/src/agents/components/model.js');

const S = 'e'.repeat(32);
describe('a build that knows only the question', () => {
  it('lists a Studio result as its text (drawable false), reads its questions whole, skips nothing, and rewrites no file', () => {
    expect(componentType('studio-result')).toBeUndefined();
    const dir = tmpDir(), folder = path.join(dir, 'managed-components', S), q = questionRecord(S);
    const r = { ...studioRecord(S), rev: 3, interactions: [{ id: 'press-0001', kind: 'action', action: 'make-again', by: 'person', at: new Date().toISOString(), text: 'Make again pressed.', status: 'done', outcome: { runId: 'abcdef12' } }], evidence: [{ id: 'e1', kind: 'studio-run', at: new Date().toISOString(), bytes: 7, sha256: 'a'.repeat(64) }] };
    fs.mkdirSync(path.join(folder, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(folder, `${q.id}.json`), JSON.stringify(q));
    fs.writeFileSync(path.join(folder, `${r.id}.json`), JSON.stringify(r));
    fs.writeFileSync(path.join(folder, 'evidence', `${r.id}.1.json`), '{"a":1}');
    const bytes = () => fs.readdirSync(folder).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(folder, n), 'utf8'));
    const before = bytes(), store = new ManagedComponents(dir), listed = store.list(S);
    expect(listed.map((c) => [c.record.type, c.drawable])).toEqual(expect.arrayContaining([['question', true], ['studio-result', false]]));
    const shown = listed.find((c) => c.record.type === 'studio-result')!;
    expect(shown.record).toMatchObject({ text: r.text, body: null, interactions: [], refs: [], state: 'open', rev: 3 });
    expect(store.skipped(S)).toBe(0);
    expect(() => store.save({ ...q, id: r.id })).toThrow(/show only as text/);
    expect(bytes()).toEqual(before);
  });

  it('a plan review is listed as its text by a build that knows only the question, and never rewritten', () => {
    const dir = tmpDir(), folder = path.join(dir, 'managed-components', S), q = questionRecord(S);
    const p = { ...questionRecord(S), type: 'plan-review', body: { question: 'Ship it', steps: [{ label: 'a' }, { label: 'b' }] }, sources: { question: 'agent', steps: 'agent', earlier: 'lattice', review: 'person' }, text: 'Plan review: Ship it\n1. a\n2. b\nApprove, hold or add a note to each step.\nOpen.' };
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${q.id}.json`), JSON.stringify(q)); fs.writeFileSync(path.join(folder, `${p.id}.json`), JSON.stringify(p));
    const before = fs.readFileSync(path.join(folder, `${p.id}.json`), 'utf8'), listed = new ManagedComponents(dir).list(S);
    expect(listed.map((c) => [c.record.type, c.drawable])).toEqual(expect.arrayContaining([['question', true], ['plan-review', false]]));
    expect(listed.find((c) => c.record.type === 'plan-review')!.record.text).toBe(p.text);
    expect(fs.readFileSync(path.join(folder, `${p.id}.json`), 'utf8')).toBe(before);
  });

  it('the page draws a type it has no renderer for as its text, and any record this build cannot read whole', () => {
    // a made-up type no build has a renderer for (the registry's exact contents are not this test's to say); the Phase 1
    // reader's own behaviour for a studio-result is the test above
    expect(drawsAs({ drawable: true, type: 'poll-from-a-newer-build' })).toBe('text');
    expect(drawsAs({ drawable: false, type: 'question' })).toBe('text');
    expect(drawsAs({ drawable: false, type: 'studio-result' })).toBe('text');
  });
});
