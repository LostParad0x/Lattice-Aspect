import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { arrangementFromProposal, checkProposal, PROPOSABLE_PANEL_TYPES, PROPOSAL_ICONS, PROPOSAL_LIMITS, sanitizeProposals } from './workspace-proposals';
import { layoutPanelIds, type SerializedGridNode, type UserTemplate } from './workspaces';

const REVIEW = {
  name: 'Review Harbor Echo',
  reason: 'You asked for a review setup: the changes beside the diff, notes below.',
  icon: 'telescope',
  layout: { row: [{ panel: 'changes', weight: 1 }, { column: [{ stack: [{ panel: 'diff-review' }, { panel: 'editor' }], weight: 3 }, { panel: 'notes' }], weight: 2 }] },
};
const problemsOf = (raw: unknown) => {
  const r = checkProposal(raw);
  return r.ok ? [] : r.problems;
};
const groups = (n: SerializedGridNode): Array<{ id: string; views: string[] }> => (n.type === 'leaf' ? [n.data as { id: string; views: string[] }] : (n.data as SerializedGridNode[]).flatMap(groups));

describe('the proposal grammar', () => {
  it('compiles rows, columns, stacks and weights into a layout the template rules keep whole', () => {
    const r = checkProposal(REVIEW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = r.template;
    expect(t.panels.map((p) => p.type)).toEqual(['changes', 'diff-review', 'editor', 'notes']);
    expect(t.icon).toBe('telescope');
    expect(t.layout!.grid.orientation).toBe('HORIZONTAL');
    const root = t.layout!.grid.root;
    expect(root.type).toBe('branch');
    const [left, right] = root.data as SerializedGridNode[];
    // weights 1 and 2 across the 1000-wide grid; the column's stack has 3 of the 4 parts of the height
    expect(left!.size).toBe(333);
    expect(right!.size).toBe(667);
    expect((right!.data as SerializedGridNode[]).map((n) => n.size)).toEqual([525, 175]);
    expect(groups(root).map((g) => g.views.length)).toEqual([1, 2, 1]);
    expect(layoutPanelIds(t.layout)).toHaveLength(4);
    // panel types and placement only: no parameter, no title
    for (const p of Object.values(t.layout!.panels)) expect(Object.keys(p).sort()).toEqual(['contentComponent', 'id']);
  });

  it('joins a row inside a row (Dockview branches alternate), and puts a single panel in one group', () => {
    const r = checkProposal({ name: 'Flat', reason: 'Three across.', layout: { row: [{ panel: 'notes' }, { row: [{ panel: 'tasks' }, { panel: 'graph' }] }] } });
    expect(r.ok && (r.template.layout!.grid.root.data as SerializedGridNode[]).map((n) => n.type)).toEqual(['leaf', 'leaf', 'leaf']);
    const one = checkProposal({ name: 'One', reason: 'Just notes.', layout: { panel: 'notes' } });
    expect(one.ok && groups(one.template.layout!.grid.root)).toHaveLength(1);
    const col = checkProposal({ name: 'Tall', reason: 'Stacked.', layout: { column: [{ panel: 'notes' }, { panel: 'terminal' }] } });
    expect(col.ok && col.template.layout!.grid.orientation).toBe('VERTICAL');
  });

  it('refuses an unknown panel type, a reference, a parameter or a URL with a reason naming the field', () => {
    const at = (layout: unknown, extra: Record<string, unknown> = {}) => problemsOf({ name: 'X', reason: 'Y', layout, ...extra });
    expect(at({ row: [{ panel: 'notes' }, { panel: 'shell' }] })[0]).toMatch(/^layout\.row\[1\]\.panel: unknown panel type "shell"/);
    expect(at({ panel: 'https://example.com' })[0]).toMatch(/^layout\.panel: unknown panel type/);
    expect(at({ panel: 'conversation', sessionId: 'claude:abc' })[0]).toMatch(/^layout\.sessionId: a reference is not allowed; .*never a session, a file, a terminal, a URL, a draft or an approval/);
    expect(at({ stack: [{ panel: 'editor', path: 'C:\\x.ts' }] })[0]).toMatch(/^layout\.stack\[0\]\.path: a reference is not allowed/);
    expect(at({ panel: 'browser', url: 'https://example.com' })[0]).toMatch(/^layout\.url: a reference is not allowed/);
    expect(at({ panel: 'terminal', terminal: 't1' })[0]).toMatch(/^layout\.terminal: a reference/);
    expect(at({ panel: 'team', params: { view: 'tasks' } })[0]).toMatch(/^layout\.params: panel parameters are not allowed/);
    expect(at({ panel: 'team', view: 'tasks' })[0]).toMatch(/^layout\.view: panel parameters are not allowed/);
    expect(at({ panel: 'notes', approval: 'x' })[0]).toMatch(/^layout\.approval: a reference/);
    expect(at({ panel: 'notes', draft: 'd1' })[0]).toMatch(/^layout\.draft: a reference/);
    expect(at({ panel: 'notes', colour: 'red' })[0]).toBe('layout.colour: unknown field.');
    expect(at({ panel: 'notes' }, { session: 'claude:abc' })[0]).toMatch(/^session: a reference is not allowed/);
    expect(problemsOf({ ...REVIEW, name: 'See https://evil.example/x' })).toEqual(['name: contains a URL or link; a proposal names panel types and placement only.']);
    expect(problemsOf({ ...REVIEW, reason: 'Open claude://resume/abc for this' })[0]).toMatch(/^reason: contains a URL/);
    expect(problemsOf({ ...REVIEW, reason: 'Files in C:\\Dev\\Horizon' })[0]).toMatch(/^reason: contains a file path/);
    expect(problemsOf({ ...REVIEW, icon: 'skull' })[0]).toMatch(/^icon: one of /);
    // every problem at once, not only the first
    expect(at({ row: [{ panel: 'nope' }, { panel: 'notes', url: 'x' }, { stack: [{ panel: 'notes', weight: 2 }] }] })).toHaveLength(3);
  });

  it('refuses shapes it cannot read and holds its bounds', () => {
    expect(problemsOf({ name: 'X', reason: 'Y' })).toEqual(['layout: required.']);
    expect(problemsOf({ name: '', reason: 'Y', layout: { panel: 'notes' } })).toEqual(['name: required text.']);
    expect(problemsOf({ name: 'X', reason: 'Y', layout: { row: [] } })).toEqual(['layout.row: a non-empty list.']);
    expect(problemsOf({ name: 'X', reason: 'Y', layout: { row: [{ panel: 'notes' }], column: [] } })[0]).toMatch(/needs exactly one of/);
    expect(problemsOf({ name: 'X', reason: 'Y', layout: { panel: 'notes', weight: 0 } })).toEqual(['layout.weight: a number from 0.05 to 100.']);
    expect(problemsOf({ name: 'X', reason: 'Y', layout: { stack: [{ row: [] }] } })[0]).toMatch(/a stack holds panels only/);
    expect(problemsOf({ name: 'X', reason: 'Y', layout: { panel: 'notes', group: 'a' } })[0]).toMatch(/only for a panel with "context": "linked"/);
    const many = { row: Array.from({ length: 5 }, () => ({ stack: Array.from({ length: 6 }, () => ({ panel: 'notes' })) })) };
    expect(problemsOf({ name: 'X', reason: 'Y', layout: many })).toContain(`layout.row[4].stack[0]: at most ${PROPOSAL_LIMITS.panels} panels in a proposal.`);
    let deep: Record<string, unknown> = { panel: 'notes' };
    for (let i = 0; i < 8; i++) deep = { [i % 2 ? 'row' : 'column']: [deep, { panel: 'tasks' }] };
    expect(problemsOf({ name: 'X', reason: 'Y', layout: deep }).some((p) => /nested deeper than 6/.test(p))).toBe(true);
    expect(problemsOf({ name: 'X'.repeat(81), reason: 'Y', layout: { panel: 'notes' } })[0]).toMatch(/^name: at most 80/);
    expect(problemsOf({ name: 'X', reason: 'Y'.repeat(20_000), layout: { panel: 'notes' } })[0]).toMatch(/too large/);
    expect(problemsOf([])).toEqual(['The proposal must be an object with name, reason and layout.']);
    const linked = checkProposal({ name: 'L', reason: 'R', layout: { panel: 'notes', context: 'linked', group: 'b' } });
    expect(linked.ok && linked.template.panels[0]).toEqual({ key: 'p_t1', type: 'notes', context: 'linked', group: 'b' });
  });

  it('names only the Panel Library’s own types and the rail’s workspace icons', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const registry = readFileSync(path.join(here, '../client/src/panels/registry.ts'), 'utf8');
    const types = new Set([...registry.matchAll(/^\s*(?:\{ )?type: '([a-z-]+)'/gm)].map((m) => m[1]!));
    for (const v of /\.\.\.\(\[([^\]]+)\] as const\)\.map\(\(view\)/.exec(registry)![1]!.matchAll(/'([a-z]+)'/g)) types.add(`managed-${v[1]}`);
    types.delete('unavailable');
    expect([...PROPOSABLE_PANEL_TYPES].sort()).toEqual([...types].sort());
    const rail = readFileSync(path.join(here, '../client/src/workspaces/LibraryRail.tsx'), 'utf8');
    const icons = /WORKSPACE_ICONS: Record<string, LucideIcon> = \{([^}]+)\}/.exec(rail)![1]!;
    expect([...icons.matchAll(/'?([a-z-]+)'?:/g)].map((m) => m[1])).toEqual([...PROPOSAL_ICONS]);
  });
});

describe('a workspace from a proposal', () => {
  const template = (): UserTemplate => {
    const r = checkProposal(REVIEW);
    if (!r.ok) throw new Error('fixture');
    return { ...r.template, id: 'wp_fixture1', createdAt: '2026-11-07T00:00:00.000Z', updatedAt: '2026-11-07T00:00:00.000Z' };
  };
  let n = 0;
  const id = (kind: 'p' | 'g') => `${kind}_fresh${++n}`;

  it('gives every panel and group a new id and every panel empty parameters', () => {
    const t = template();
    const a = arrangementFromProposal(t, id, '2026-11-07T01:00:00.000Z', 'harbor-echo');
    const b = arrangementFromProposal(t, id, '2026-11-07T01:00:00.000Z', null);
    const keys = new Set(t.panels.map((p) => p.key));
    const tGroups = new Set(groups(t.layout!.grid.root).map((g) => g.id));
    for (const made of [a, b]) {
      expect(Object.keys(made.panels)).toHaveLength(4);
      for (const [pid, rec] of Object.entries(made.panels)) {
        expect(keys.has(pid)).toBe(false);
        expect(rec.params).toEqual({});
      }
      expect(layoutPanelIds(made.layout).sort()).toEqual(Object.keys(made.panels).sort());
      for (const g of groups(made.layout!.grid.root)) expect(tGroups.has(g.id)).toBe(false);
      expect(made.layout!.activeGroup).toBe(groups(made.layout!.grid.root)[0]!.id);
      expect(JSON.stringify(made)).not.toMatch(/p_t\d|g_t\d/);
    }
    // two workspaces from one proposal share no id
    expect(Object.keys(a.panels).some((k) => k in b.panels)).toBe(false);
    expect(Object.values(a.panels).every((p) => p.context.mode === 'follow')).toBe(true);
  });

  it('keeps a stored proposal only while it still passes the template rules', () => {
    const t = template();
    const good = { id: 'wp_fixture1', revision: 1, proposedBy: 'aura', reason: 'Why', template: t, createdAt: t.createdAt, updatedAt: t.updatedAt };
    expect(sanitizeProposals([good, { ...good, id: 'wp_other1' }, { ...good, id: 'bad id' }, { ...good, id: 'wp_fixture2', proposedBy: 'Not A Name' }])).toHaveLength(1);
    const tampered = JSON.parse(JSON.stringify(good));
    tampered.template.panels[0].type = 'not a type!';
    tampered.template.layout.panels.p_t1.params = { sessionId: 'claude:abc' };
    const kept = sanitizeProposals([tampered])[0]!;
    expect(kept.template.panels.map((p) => p.type)).toEqual(['diff-review', 'editor', 'notes']);
    expect(JSON.stringify(kept)).not.toContain('claude:abc');
  });
});
