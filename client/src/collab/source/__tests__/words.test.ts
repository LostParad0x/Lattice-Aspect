import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DURABILITY_STATES } from '@shared/collab/protocol';
import { FILE_CHANGES, PROPOSAL_STATUSES, branchNameSchema } from '@shared/collab/source';
import { CHANGE_LETTER, CHANGE_WORDS, PROPOSAL_STATES, PROPOSAL_WORDS, REFUSAL_WORDS, approvalWords, checkoutWarnings, durabilityWords, fetchBranchName, fileWords, inFilter, proposalState, refusalWords } from '../words';
import { pid, summary } from './fixtures';

/**
 * The source tab's words (package P2): every proposal state, every refusal code the source routes answer, every durability
 * a change can come back with, and the checkout's states before proposing, each said in plain words with what to do next.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const routesFile = fs.readFileSync(path.resolve(here, '../../../../../server/collab/source/routes.ts'), 'utf8');

describe('a proposal\'s state', () => {
  it('every state has a label, a tone and a sentence', () => {
    for (const s of PROPOSAL_STATES) {
      expect(PROPOSAL_WORDS[s].label.length, s).toBeGreaterThan(3);
      expect(PROPOSAL_WORDS[s].about.length, s).toBeGreaterThan(10);
    }
    // every status of the log is one of the states
    for (const s of PROPOSAL_STATUSES) expect(PROPOSAL_STATES).toContain(s);
  });
  it('an open proposal is stale before anything else, then changes requested, then approved', () => {
    expect(proposalState(summary({ stale: true, ready: true, changesRequested: 1 }))).toBe('stale');
    expect(proposalState(summary({ stale: false, changesRequested: 1, ready: false }))).toBe('changes');
    expect(proposalState(summary({ ready: true }))).toBe('approved');
    expect(proposalState(summary({ ready: false }))).toBe('open');
    expect(proposalState(summary({ status: 'integrated', stale: true }))).toBe('integrated');
    expect(proposalState(summary({ status: 'withdrawn' }))).toBe('withdrawn');
    expect(proposalState(summary({ status: 'rejected' }))).toBe('rejected');
  });
  it('approvals are said against the project\'s rule', () => {
    expect(approvalWords(1, 2)).toBe('1 of 2 approvals');
    expect(approvalWords(0, 0)).toBe('No approval required');
    expect(approvalWords(2, 0)).toBe('2 approvals (none required)');
  });
  it('the filters split the queue without losing a proposal', () => {
    for (const s of PROPOSAL_STATUSES) expect(inFilter({ status: s }, 'all')).toBe(true);
    expect(inFilter({ status: 'rejected' }, 'closed')).toBe(true);
    expect(inFilter({ status: 'withdrawn' }, 'closed')).toBe(true);
    expect(inFilter({ status: 'open' }, 'closed')).toBe(false);
  });
});

describe('refusals in words', () => {
  it('every code the source routes answer has words and a next step (read from the routes file)', () => {
    const codes = new Set([...routesFile.matchAll(/'([A-Z][A-Z_]+)',\s*[45]\d\d\b/g)].map((m) => m[1]!));
    for (const m of routesFile.matchAll(/code: '([A-Z_]+)'/g)) codes.add(m[1]!);
    expect(codes.size).toBeGreaterThan(30);
    // the document route's own codes belong to a flow this tab does not offer
    for (const c of ['PENDING', 'DOC_REFUSED', 'CHANGED']) codes.delete(c);
    for (const c of codes) {
      expect(REFUSAL_WORDS[c], c).toBeDefined();
      expect(REFUSAL_WORDS[c]!.next.length, c).toBeGreaterThan(5);
    }
  });
  it('an unknown code keeps the service\'s sentence', () => {
    expect(refusalWords('SOMETHING_NEW', 'It broke.')).toEqual({ title: 'It broke.', next: 'Try again.' });
    expect(refusalWords('STALE', 'x').title).toMatch(/moved on/);
  });
});

describe('what a change\'s answer says', () => {
  it('every durability is said, and only "accepted" is not pending', () => {
    for (const d of DURABILITY_STATES) {
      const w = durabilityWords(d);
      expect(w.text.length, d).toBeGreaterThan(5);
      expect(w.pending, d).toBe(d !== 'accepted' && d !== 'rejected');
      if (w.pending) expect(w.text, d).toMatch(/Not accepted yet/);
    }
  });
});

describe('files and branches', () => {
  it('every kind of change has a letter and words; renames and mode changes say what moved', () => {
    for (const c of FILE_CHANGES) { expect(CHANGE_LETTER[c]).toMatch(/^[A-Z]$/); expect(CHANGE_WORDS[c].length).toBeGreaterThan(3); }
    expect(fileWords({ path: 'b.ts', from: 'a.ts', change: 'rename', mode: '100644', oldMode: '100644' })).toBe('renamed, from a.ts');
    expect(fileWords({ path: 'x.sh', from: null, change: 'mode', mode: '100755', oldMode: '100644' })).toBe('mode changed, a regular file → executable (100644 → 100755)');
  });
  it('a suggested branch name for a fetched proposal is one Git accepts', () => {
    const name = fetchBranchName(pid(7), 3);
    expect(branchNameSchema.safeParse(name).success).toBe(true);
    expect(name).toMatch(/-r3$/);
  });
});

describe('the checkout before proposing', () => {
  const ok = { repo: true, objectFormat: 'sha1' as const, head: 'a'.repeat(40), branch: 'main', dirty: 0, shallow: false, hasAccepted: true, acceptedRef: null, lfs: false, submodules: false };
  const acc = { commit: 'a'.repeat(40) };
  it('nothing in the way says nothing', () => { expect(checkoutWarnings(ok, true, acc, 'branch')).toEqual([]); });
  it('not attached, not a repository, no accepted revision and missing history each block, in words', () => {
    expect(checkoutWarnings(ok, false, acc, 'branch')[0]).toMatchObject({ blocks: true, text: expect.stringMatching(/not attached/) });
    expect(checkoutWarnings({ ...ok, repo: false }, true, acc, 'branch')[0]).toMatchObject({ blocks: true, text: expect.stringMatching(/not a Git checkout/) });
    expect(checkoutWarnings(ok, true, null, 'branch')[0]).toMatchObject({ blocks: true, text: expect.stringMatching(/no accepted source revision/) });
    expect(checkoutWarnings({ ...ok, hasAccepted: false }, true, acc, 'branch')[0]).toMatchObject({ blocks: true, text: expect.stringMatching(/does not have the accepted revision aaaaaaaaaa/) });
  });
  it('shallow, LFS, submodules and uncommitted changes are said without blocking; no working changes blocks a working proposal', () => {
    const w = checkoutWarnings({ ...ok, shallow: true, lfs: true, submodules: true, dirty: 2 }, true, acc, 'branch');
    expect(w.map((x) => x.blocks)).toEqual([false, false, false, false]);
    expect(w.map((x) => x.text).join(' ')).toMatch(/shallow.*LFS.*submodules.*2 uncommitted changes are/);
    expect(checkoutWarnings(ok, true, acc, 'working')).toEqual([{ text: expect.stringMatching(/no uncommitted changes/), blocks: true }]);
  });
});
