import type { IntegrationFileDiff, ManifestEntry, TeamSnapshot, TeamTask } from '@shared/teams';
import type { AppliedFile } from '../changes-work';

/**
 * Fixtures for the work view (slice 4): a teammate's task whose own worktree changed four files (one added, two changed with
 * two hunks each, one removed), waiting in review, and a solo agent's changes already in the project. Shaped as the service
 * answers GET /api/teams/:id (a TeamSnapshot's task) and GET …/integration/diff?path=, and as the managed conversation
 * reports its transcript's files.
 */
export const TEAM = 'a'.repeat(32);
export const TASK = 't0000abcd';
export const MANIFEST = 'm-2026-12-01-1';

export const ENTRIES: ManifestEntry[] = [
  { path: 'client/src/ui/Meter.tsx', status: 'added', kind: 'text', base: null, after: 'b1', adds: 42, dels: 0, association: 'task', evidence: ['changed in T3\'s turn at 14:02'], decision: 'include', decidedBy: 'default' },
  { path: 'client/src/panels/ConversationTabs.tsx', status: 'modified', kind: 'text', base: 'a2', after: 'b2', adds: 9, dels: 4, association: 'task', evidence: ['changed in T3\'s turn at 14:03'], decision: 'include', decidedBy: 'default' },
  { path: 'shared/teams.ts', status: 'modified', kind: 'text', base: 'a3', after: 'b3', adds: 3, dels: 1, association: 'task', evidence: ['changed in T3\'s turn at 14:04'], decision: 'include', decidedBy: 'default' },
  { path: 'client/src/old/Legacy.tsx', status: 'deleted', kind: 'text', base: 'a4', after: null, adds: 0, dels: 27, association: 'task', evidence: ['changed in T3\'s turn at 14:05'], decision: 'include', decidedBy: 'default' },
];

export const DIFFS: Record<string, IntegrationFileDiff> = {
  'client/src/panels/ConversationTabs.tsx': {
    path: 'client/src/panels/ConversationTabs.tsx', status: 'modified', kind: 'text', base: 'a2', after: 'b2', selectable: true, truncated: false,
    hunks: [
      { id: 'h1', header: '@@ -12,4 +12,6 @@', before: ['import { a } from \'./a\';', 'import { b } from \'./b\';', 'import { c } from \'./c\';'], lines: [{ t: ' ', s: 'const x = 1;' }, { t: '-', s: 'const y = 2;' }, { t: '+', s: 'const y = 3;' }, { t: '+', s: 'const z = 4;' }, { t: ' ', s: 'export {};' }], after: ['', '// end of imports'] },
      { id: 'h2', header: '@@ -80,3 +82,5 @@', before: ['function f() {'], lines: [{ t: '-', s: '  return 1;' }, { t: '+', s: '  const v = 2;' }, { t: '+', s: '  return v;' }], after: ['}', '', 'export default f;'] },
    ],
  },
  'shared/teams.ts': {
    path: 'shared/teams.ts', status: 'modified', kind: 'text', base: 'a3', after: 'b3', selectable: true, truncated: false,
    hunks: [
      { id: 'h1', header: '@@ -5,2 +5,3 @@', before: [], lines: [{ t: ' ', s: 'export type A = 1;' }, { t: '+', s: 'export type B = 2;' }], after: [] },
      { id: 'h2', header: '@@ -40,3 +41,3 @@', before: ['// state'], lines: [{ t: '-', s: 'let n = 0;' }, { t: '+', s: 'let n = 1;' }, { t: '+', s: 'let m = 2;' }], after: [] },
    ],
  },
};

export const OWNER = { id: 'p1', handle: 'kepler', sessionId: 's-kepler' };

export function reviewTask(entries: ManifestEntry[] = ENTRIES, state: NonNullable<TeamTask['integration']>['state'] = 'review'): TeamTask {
  return {
    id: TASK, teamId: TEAM, number: 3, title: 'Add the meter', detail: '', acceptance: [], kind: 'code', status: 'done', ownerId: OWNER.id,
    integration: { state, participantId: OWNER.id, at: '2026-12-01T14:06:00.000Z', manifest: { id: MANIFEST, builtAt: '2026-12-01T14:06:00.000Z', snapshot: 'snap', base: 'base', destination: 'C:\\Projects\\demo', worktree: { path: 'C:\\Worktrees\\kepler', branch: 'team/kepler' }, entries } },
  } as unknown as TeamTask;
}

export function teamWith(task: TeamTask): TeamSnapshot {
  return {
    team: { id: TEAM, name: 'Demo team', projectId: 'proj1', conversations: [] },
    participants: [{ ...OWNER, provider: 'codex', role: 'Builder', color: 2, state: 'idle', workRoot: { path: 'C:\\Worktrees\\kepler', branch: 'team/kepler' } }],
    tasks: [task],
  } as unknown as TeamSnapshot;
}

/** A solo Claude agent that edited the project's files directly: what its transcript holds. */
export const APPLIED: AppliedFile[] = [
  { path: 'C:\\Projects\\demo\\src\\app.ts', added: 5, removed: 2, lines: [{ t: 'del', s: 'const a = 1;' }, { t: 'add', s: 'const a = 2;' }], cut: false, op: 'update' },
  { path: 'C:\\Projects\\demo\\src\\new.ts', added: 12, lines: [{ t: 'add', s: 'export const n = 1;' }], cut: false, op: 'write' },
];
