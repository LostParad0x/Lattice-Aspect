import type { CollabProjectDetail } from '@shared/collab/api';
import type { DecisionLogView, DraftView, InstructionsView, ItemView, SearchResult } from '@shared/collab/knowledge';
import { meOf } from '../common';

/** Made-up records in the routes' shapes (shared/collab/knowledge.ts), for package P1's tests. */
export const PROJECT = 'sp_' + 'ab'.repeat(16);
export const DEV = '12D3KooW' + 'D'.repeat(44);
export const DEV2 = '12D3KooW' + 'E'.repeat(44);
export const ME = 'pid1_' + 'P'.repeat(43);
export const ADA = 'pid1_' + 'A'.repeat(43);
export const rid = (n: number, dev = DEV) => `${dev}:cmd${String(n).padStart(6, '0')}`;
export const actor = (personId = ME, deviceId = DEV) => ({ personId, deviceId, agent: null });
export const agentActor = (personId = ADA, deviceId = DEV2) => ({ personId, deviceId, agent: { personId, deviceId, localAgentId: 'builder-1' } });

export function detail(o: Partial<CollabProjectDetail> = {}): CollabProjectDetail {
  return {
    projectId: PROJECT, name: 'Lantern', localProjectId: 'proj_lantern', localName: 'Lantern', role: 'replica', memberRole: 'contributor', hostDeviceId: DEV2, thisDeviceHosts: false,
    state: 'connected', stateLabel: 'Connected', joined: true, open: true, active: true, ended: null, endedReason: null, endedAction: null, members: 2, connectedDevices: 1, connection: 'direct',
    pending: { commands: 0, drafts: 0 }, openInvitations: 0, needsYou: null, lastError: null, updatedAt: 1, devices: [],
    people: [
      { personId: ME, role: 'contributor', status: 'active', label: 'Sam', labelChosenBy: 'self', labelHint: {}, you: true, devices: [] },
      { personId: ADA, role: 'owner', status: 'active', label: 'Ada', labelChosenBy: 'self', labelHint: {}, you: false, devices: [] },
    ],
    peopleNext: null, invitations: [], floor: null, durability: [], content: { shared: true, note: '' },
    ...o,
  } as CollabProjectDetail;
}
export const me = (o: Partial<CollabProjectDetail> = {}) => meOf(detail(o));

const citation = { label: 'Shared document “Design notes”', sourceId: 'doc_' + '1'.repeat(32), sourceRevision: 'f'.repeat(64) };
export function item(o: Partial<ItemView> = {}): ItemView {
  return {
    itemId: rid(1), scopeId: 'project', kind: 'note', title: 'Release checklist', text: 'Ship only after the smoke test passes on both PCs.', tags: ['release'], source: { kind: 'note' }, basis: {},
    contributor: actor(), at: 1_700_000_000_000, revision: 3, status: 'active', stale: null, superseded: null, citation: { label: 'A note by Sam', sourceId: null, sourceRevision: null }, ...o,
  };
}
export const docItem = (o: Partial<ItemView> = {}) => item({ itemId: rid(2), kind: 'document', title: 'Map export rules', source: { kind: 'document', docId: 'doc_' + '1'.repeat(32), textHash: 'f'.repeat(64), range: { from: 10, to: 220 } }, citation, ...o });

export function draft(o: Partial<DraftView> = {}): DraftView {
  return {
    draftId: rid(5), scopeId: 'project', kind: 'summary', title: 'What we agreed on Tuesday', text: 'Map exports move to the nightly build.', uncertainty: 'Not sure whether Ada agreed to the nightly time.', confidence: 'medium', actions: [],
    sources: [{ ref: { type: 'item', id: rid(1) }, stale: null, superseded: null }, { ref: { type: 'decision', id: rid(9) }, stale: 'source-changed', superseded: null }],
    status: 'draft', draftedBy: agentActor(), decidedBy: null, decidedAt: null, at: 1_700_000_100_000, revision: 7, stale: 'source-changed', ...o,
  };
}

export function instructions(o: Partial<InstructionsView> = {}): InstructionsView {
  const v1 = { scopeId: 'project', version: 1, text: 'Write plain words.', note: 'first', setBy: actor(ADA, DEV2), at: 1 };
  const v2 = { scopeId: 'project', version: 2, text: 'Write plain words. Never run a formatter.', note: 'formatter rule', setBy: actor(ADA, DEV2), at: 2 };
  return { scopeId: 'project', current: v2, versions: [v2, v1], ...o };
}

export function decision(o: Partial<DecisionLogView> = {}): DecisionLogView {
  return {
    decisionId: rid(9), scopeId: 'project', statement: 'Map exports run nightly.', status: 'superseded', proposedBy: actor(ADA, DEV2), acceptedBy: ADA, acceptedAt: 3, supersededBy: rid(10), supersedes: [],
    links: [{ type: 'task', id: rid(20), from: 'proposal' }, { type: 'item', id: rid(1), from: 'link' }],
    citedBy: [{ kind: 'item', id: rid(1), title: 'Release checklist' }],
    history: [
      { change: 'proposed', by: actor(ADA, DEV2), at: 1, revision: 1, detail: null },
      { change: 'accepted', by: actor(ADA, DEV2), at: 2, revision: 2, detail: null },
      { change: 'superseded', by: actor(ADA, DEV2), at: 3, revision: 4, detail: 'by the hourly decision' },
    ],
    at: 1, revision: 4, ...o,
  };
}

export function result(o: Partial<SearchResult> = {}): SearchResult {
  return {
    passageId: 'p1', kind: 'item', id: rid(1), scopeId: 'project', itemKind: 'note', title: 'Release checklist', snippet: 'Ship only after the [smoke] test passes <script>alert(1)</script>', text: 'x', score: 1,
    citation: { label: 'A note by Sam', sourceId: null, sourceRevision: null }, contributor: actor(), status: 'active', stale: null, superseded: null, draft: false, uncertainty: null, confidence: null, ...o,
  };
}
