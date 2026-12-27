import { describe, expect, it } from 'vitest';
import { PROPOSAL_STATE } from '../MemoryProposal.js';

// The owner, 2026-11-12: the changes in Memory review must be told apart at a glance: waiting for approval, approved, undone.
describe('a change to a note says its state at a glance', () => {
  it('every state has its own words and a signal: amber waits, green is done, red needs a look, grey is closed', () => {
    expect(Object.keys(PROPOSAL_STATE).sort()).toEqual(['applied', 'approved', 'proposed', 'rejected', 'stale', 'undone']);
    expect(PROPOSAL_STATE.proposed).toMatchObject({ label: 'Waiting for you', tone: 'wait' });
    expect(PROPOSAL_STATE.approved.tone).toBe('done'); expect(PROPOSAL_STATE.applied).toMatchObject({ label: 'Applied', tone: 'done' });
    expect(PROPOSAL_STATE.stale.tone).toBe('look');
    expect(PROPOSAL_STATE.undone).toMatchObject({ label: 'Undone', tone: 'closed' }); expect(PROPOSAL_STATE.rejected.tone).toBe('closed');
    expect(new Set(Object.values(PROPOSAL_STATE).map((s) => s.label)).size).toBe(6);
    for (const s of Object.values(PROPOSAL_STATE)) expect(s.about).toMatch(/\S/);
  });
});
