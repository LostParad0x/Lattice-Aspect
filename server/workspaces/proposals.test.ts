import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { call, NO_PAGE_KEY, testApp } from '../__tests__/helpers.js';
import { ProposalStore } from './proposals.js';
import { PROPOSAL_LIMITS } from '../../shared/workspace-proposals.js';
import { layoutPanelIds, type SerializedGridNode } from '../../shared/workspaces.js';

/**
 * Agent-proposed starting points (Herdr H6, 2026-11-07) on a disposable app: the gateway's route stores a checked
 * proposal and nothing else; only the page's instantiate (behind the page key) makes a workspace, with fresh ids, and it
 * starts, sends and grants nothing. No real agent, session or gateway key is reached.
 */

const PROPOSAL = { name: 'Review', reason: 'You asked for a review setup.', icon: 'telescope', layout: { row: [{ panel: 'changes' }, { column: [{ stack: [{ panel: 'diff-review' }, { panel: 'editor' }] }, { panel: 'terminal' }] }] } };
const groups = (n: SerializedGridNode): Array<{ id: string }> => (n.type === 'leaf' ? [n.data as { id: string }] : (n.data as SerializedGridNode[]).flatMap(groups));

function fixture() {
  const t = testApp();
  const delivery = { 'x-agentic-os-mcp-delivery': deliveryKey(t.config.dataDir) };
  const propose = (body: Record<string, unknown>, headers: Record<string, string> = delivery) => call(t.app, 'POST', '/api/platform/mcp/workspace-proposals', body, headers);
  /** Everything that would start, send or grant: none may run. */
  const m = t.ctx.agents.managed;
  const watched = [vi.spyOn(t.ctx.agents, 'send'), vi.spyOn(t.ctx.agents, 'startNew'), vi.spyOn(t.ctx.agents, 'openTerminal'), vi.spyOn(t.ctx.terminals, 'create'), vi.spyOn(t.ctx.rooms, 'send'), vi.spyOn(t.ctx.rooms, 'create'), ...(m ? [vi.spyOn(m, 'send'), vi.spyOn(m, 'create'), vi.spyOn(m, 'grantNetwork')] : []), vi.spyOn(t.ctx.grants, 'grant')];
  return { ...t, delivery, propose, watched };
}

describe('proposed starting points', () => {
  it('stores a checked proposal from the gateway only, and nothing exists until Robin clicks', async () => {
    const f = fixture();
    const before = f.ctx.workspaces.state.workspaces.length;
    // without the gateway's key the route is not there; a page holds no exemption here either
    expect((await f.propose({ from: 'aura', proposal: PROPOSAL }, {})).status).toBe(404);
    expect((await f.propose({ from: 'aura', proposal: PROPOSAL }, { ...f.delivery, origin: 'http://127.0.0.1:4871' })).status).toBe(404);
    const made = await f.propose({ from: 'aura', requestId: 'req-00000001', proposal: PROPOSAL });
    expect(made.status).toBe(200);
    expect(made.json).toEqual({ accepted: true, problems: [], proposal: { id: expect.stringMatching(/^wp_/), revision: 1, name: 'Review', panels: 4 } });
    // a retry with the same request id answers with that proposal, adding none
    const again = await f.propose({ from: 'aura', requestId: 'req-00000001', proposal: PROPOSAL });
    expect(again.json).toMatchObject({ accepted: true, replayed: true, proposal: { id: made.json.proposal.id } });
    const list = await call(f.app, 'GET', '/api/workspace-proposals');
    expect(list.json.proposals).toHaveLength(1);
    expect(list.json.proposals[0]).toMatchObject({ proposedBy: 'aura', reason: 'You asked for a review setup.', template: { name: 'Review', icon: 'telescope' } });
    expect(f.ctx.workspaces.state.workspaces.length).toBe(before);
    for (const s of f.watched) expect(s).not.toHaveBeenCalled();
  });

  it('answers a broken proposal with problems naming the field, and stores nothing', async () => {
    const f = fixture();
    const bad = await f.propose({ from: 'aura', proposal: { ...PROPOSAL, layout: { row: [{ panel: 'conversation', sessionId: 'claude:abc' }, { panel: 'shell' }, { panel: 'browser', url: 'https://x.example' }] } } });
    expect(bad.status).toBe(200);
    expect(bad.json.accepted).toBe(false);
    expect(bad.json.proposal).toBeNull();
    expect(bad.json.problems).toEqual([
      expect.stringMatching(/^layout\.row\[0\]\.sessionId: a reference is not allowed/),
      expect.stringMatching(/^layout\.row\[1\]\.panel: unknown panel type "shell"/),
      expect.stringMatching(/^layout\.row\[2\]\.url: a reference is not allowed/),
    ]);
    expect((await f.propose({ from: 'aura', proposal: { ...PROPOSAL, layout: { panel: 'team', params: { view: 'tasks' } } } })).json.problems[0]).toMatch(/^layout\.params: panel parameters are not allowed/);
    // the envelope itself is closed: no session or target rides beside the proposal
    expect((await f.propose({ from: 'aura', proposal: PROPOSAL, sessionId: 'claude:abc' })).status).toBe(400);
    expect((await call(f.app, 'GET', '/api/workspace-proposals')).json.proposals).toEqual([]);
    expect(fs.existsSync(path.join(f.config.dataDir, 'workspaces', 'proposals.json'))).toBe(false);
  });

  it('keeps at most 20: the 21st is refused, and replaces revises the proposer’s own', async () => {
    const f = fixture();
    const ids: string[] = [];
    for (let i = 0; i < PROPOSAL_LIMITS.proposals; i++) ids.push((await f.propose({ from: i % 2 ? 'nova' : 'aura', proposal: { ...PROPOSAL, name: `Review ${i + 1}` } })).json.proposal.id);
    const over = await f.propose({ from: 'aura', proposal: { ...PROPOSAL, name: 'Review 21' } });
    expect(over.json).toEqual({ accepted: false, problems: [expect.stringMatching(/^At most 20 proposals are kept/)], proposal: null });
    expect((await call(f.app, 'GET', '/api/workspace-proposals')).json.proposals).toHaveLength(20);
    // at the cap an agent may still revise its own (revision 2), never another's
    const revised = await f.propose({ from: 'aura', replaces: ids[0], proposal: { ...PROPOSAL, name: 'Review, revised' } });
    expect(revised.json).toMatchObject({ accepted: true, proposal: { id: ids[0], revision: 2, name: 'Review, revised' } });
    expect((await f.propose({ from: 'nova', replaces: ids[0], proposal: PROPOSAL })).json.problems).toEqual(['replaces: only the agent that made a proposal can revise it.']);
  });

  it('makes one workspace on Robin’s click, behind the page key, with fresh ids, and starts, sends and grants nothing', async () => {
    const f = fixture();
    const p = (await f.propose({ from: 'aura', proposal: PROPOSAL })).json.proposal;
    const before = f.ctx.workspaces.state.workspaces.length;
    const url = `/api/workspace-proposals/${p.id}/instantiate`;
    // a local script without the page key gets nothing
    expect((await call(f.app, 'POST', url, { revision: 1 }, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(f.app, 'POST', url, { revision: 1 }, { ...NO_PAGE_KEY, ...f.delivery })).status).toBe(403);
    // a proposal revised since the page read it is not made
    expect((await call(f.app, 'POST', url, { revision: 9 })).status).toBe(409);
    expect((await call(f.app, 'POST', url, { revision: 1, sessionId: 'x' })).status).toBe(400);
    expect(f.ctx.workspaces.state.workspaces.length).toBe(before);
    const got = await call(f.app, 'POST', url, { revision: 1, projectId: null });
    expect(got.status).toBe(200);
    const ws = got.json.workspace;
    expect(f.ctx.workspaces.state.workspaces.length).toBe(before + 1);
    expect(ws).toMatchObject({ name: 'Review', icon: 'telescope', projectId: null, templateId: p.id });
    const panels = Object.values(ws.panels) as Array<{ id: string; type: string; params: unknown }>;
    expect(panels.map((x) => x.type).sort()).toEqual(['changes', 'diff-review', 'editor', 'terminal']);
    for (const x of panels) {
      expect(x.id).not.toMatch(/^p_t\d/);
      expect(x.params).toEqual({});
    }
    expect(layoutPanelIds(ws.layout).sort()).toEqual(panels.map((x) => x.id).sort());
    for (const g of groups(ws.layout.grid.root)) expect(g.id).not.toMatch(/^g_t\d/);
    // the proposal is used up; a second click finds nothing
    expect((await call(f.app, 'GET', '/api/workspace-proposals')).json.proposals).toEqual([]);
    expect((await call(f.app, 'POST', url, { revision: 1 })).status).toBe(404);
    // a second workspace from an equal proposal gets its own name and ids
    const q = (await f.propose({ from: 'nova', proposal: PROPOSAL })).json.proposal;
    const second = (await call(f.app, 'POST', `/api/workspace-proposals/${q.id}/instantiate`, { revision: 1 })).json.workspace;
    expect(second.name).toBe('Review 2');
    expect(Object.keys(second.panels).some((k) => k in ws.panels)).toBe(false);
    expect(f.ctx.terminals.list()).toEqual([]);
    for (const s of f.watched) expect(s).not.toHaveBeenCalled();
  });

  it('dismisses behind the page key, and keeps its file atomic with a backup', async () => {
    const f = fixture();
    const a = (await f.propose({ from: 'aura', proposal: PROPOSAL })).json.proposal;
    await f.propose({ from: 'aura', proposal: { ...PROPOSAL, name: 'Second' } });
    const url = `/api/workspace-proposals/${a.id}/dismiss`;
    expect((await call(f.app, 'POST', url, { revision: 1 }, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(f.app, 'POST', url, { revision: 1 })).status).toBe(200);
    const file = path.join(f.config.dataDir, 'workspaces', 'proposals.json');
    expect(fs.existsSync(`${file}.bak`)).toBe(true);
    expect(new ProposalStore(f.config.dataDir).list().map((p) => p.template.name)).toEqual(['Second']);
    // a damaged file is kept aside and the last good copy restored
    fs.writeFileSync(file, '{ not json');
    const reread = new ProposalStore(f.config.dataDir);
    expect(reread.recovery).toMatch(/last good copy was restored/);
    expect(reread.list()).toHaveLength(2);
    expect(fs.readdirSync(path.dirname(file)).some((n) => n.startsWith('proposals.json.unreadable-'))).toBe(true);
    // a newer build's file is left untouched and nothing is saved
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 9, proposals: [] }));
    const newer = new ProposalStore(f.config.dataDir);
    expect(newer.propose('aura', PROPOSAL)).toEqual({ accepted: false, problems: [expect.stringMatching(/newer Lattice Aspect/)] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion).toBe(9);
  });
});
