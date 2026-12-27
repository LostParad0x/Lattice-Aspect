import type { SourceProposalSummary, SourceProposalView } from '@shared/collab/source';
import type { CollabPersonView } from '@shared/collab/api';

/**
 * Stand-in values for the source tab's tests and its screenshot harness (package P2): shapes from shared/collab/source.ts,
 * values invented. Ids follow the real patterns (a device id is a libp2p peer id, a proposal id `<deviceId>:<commandId>`).
 */

export const HOST_DEVICE = '12D3KooW' + 'H'.repeat(44);
export const MEMBER_DEVICE = '12D3KooW' + 'M'.repeat(44);
export const ADA = 'pid1_' + 'A'.repeat(43);
export const BEN = 'pid1_' + 'B'.repeat(43);
export const CY = 'pid1_' + 'C'.repeat(43);
export const PROJECT = 'sp_' + '0123456789abcdef'.repeat(2);
export const oid = (c: string) => c.repeat(40).slice(0, 40);
export const pid = (n: number, device = MEMBER_DEVICE) => `${device}:cmd${String(n).padStart(8, '0')}`;
export const th = (n: number) => 'th_' + n.toString(16).padStart(32, '0');
export const re = (n: number) => 're_' + n.toString(16).padStart(32, '0');

export const people = (me: string): CollabPersonView[] => [
  { personId: ADA, role: 'owner', status: 'active', label: 'Ada Lovelace', labelChosenBy: 'self', labelHint: {}, you: me === ADA, devices: [{ deviceId: HOST_DEVICE, connection: 'connected', thisDevice: me === ADA }] },
  { personId: BEN, role: 'contributor', status: 'active', label: 'Ben Okafor', labelChosenBy: 'self', labelHint: {}, you: me === BEN, devices: [{ deviceId: MEMBER_DEVICE, connection: 'connected', thisDevice: me === BEN }] },
  { personId: CY, role: 'reviewer', status: 'active', label: 'Cy Tanaka', labelChosenBy: 'self', labelHint: {}, you: me === CY, devices: [] },
];

export const summary = (over: Partial<SourceProposalSummary> = {}): SourceProposalSummary => ({
  proposalId: pid(1), title: 'Cache the route table between turns', status: 'open', author: { personId: BEN, deviceId: MEMBER_DEVICE, agent: null },
  rev: 2, base: { commit: oid('a'), tree: oid('b') }, tree: oid('c'), files: 3, approvals: 1, changesRequested: 0, threads: 2,
  stale: false, ready: true, content: 'here', createdAt: 1_763_800_000_000, updatedAt: 1_763_810_000_000, ...over,
});

export const DIFF = [
  'diff --git a/src/routes/table.ts b/src/routes/table.ts',
  'index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644',
  '--- a/src/routes/table.ts',
  '+++ b/src/routes/table.ts',
  '@@ -10,6 +10,9 @@ export class RouteTable {',
  '   private readonly routes = new Map<string, Route>();',
  '-  lookup(name: string): Route | undefined {',
  '-    return this.routes.get(name);',
  '+  private cache = new Map<string, Route>();',
  '+  lookup(name: string): Route | undefined {',
  '+    const hit = this.cache.get(name);',
  '+    if (hit) return hit;',
  '+    return this.routes.get(name);',
  '   }',
  ' ',
  '   add(route: Route): void {',
  'diff --git a/src/util/old-name.ts b/src/util/new-name.ts',
  'similarity index 92%',
  'rename from src/util/old-name.ts',
  'rename to src/util/new-name.ts',
  'index 3333333333333333333333333333333333333333..4444444444444444444444444444444444444444 100644',
  '--- a/src/util/old-name.ts',
  '+++ b/src/util/new-name.ts',
  '@@ -1,3 +1,3 @@',
  '-export const name = \'old\';',
  '+export const name = \'new\';',
  ' export default name;',
  ' // end',
  'diff --git a/scripts/build.sh b/scripts/build.sh',
  'old mode 100644',
  'new mode 100755',
  'diff --git a/assets/logo.png b/assets/logo.png',
  'index 5555555555555555555555555555555555555555..6666666666666666666666666666666666666666 100644',
  'Binary file changed (not shown).',
  '',
].join('\n');

export const view = (over: Partial<SourceProposalView> = {}): SourceProposalView => ({
  ...summary(),
  body: 'Lookups were hitting the map on every turn.\nThis keeps a small cache.',
  patch: { hash: 'f'.repeat(64), length: 4_096 },
  fileList: [
    { path: 'src/routes/table.ts', from: null, change: 'modify', mode: '100644', oldMode: '100644', blob: oid('2'), oldBlob: oid('1') },
    { path: 'src/util/new-name.ts', from: 'src/util/old-name.ts', change: 'rename', mode: '100644', oldMode: '100644', blob: oid('4'), oldBlob: oid('3') },
    { path: 'scripts/build.sh', from: null, change: 'mode', mode: '100755', oldMode: '100644', blob: oid('7'), oldBlob: oid('7') },
    { path: 'assets/logo.png', from: null, change: 'modify', mode: '100644', oldMode: '100644', blob: oid('6'), oldBlob: oid('5') },
  ],
  links: { task: null, issue: 'LA-42' }, evidence: ['tests:route-table'], document: null,
  approvedBy: [ADA], changesBy: [],
  revisions: [
    { rev: 1, base: { commit: oid('9'), tree: oid('8') }, tree: oid('d'), patch: { hash: 'e'.repeat(64), length: 3_000 }, files: 2, by: { personId: BEN, deviceId: MEMBER_DEVICE, agent: null }, at: 1_763_800_000_000 },
    { rev: 2, base: { commit: oid('a'), tree: oid('b') }, tree: oid('c'), patch: { hash: 'f'.repeat(64), length: 4_096 }, files: 4, by: { personId: BEN, deviceId: MEMBER_DEVICE, agent: { personId: BEN, deviceId: MEMBER_DEVICE, localAgentId: 'codex-builder' } }, at: 1_763_805_000_000 },
  ],
  reviews: [
    { rev: 1, verdict: 'approve', body: 'Looks right.', by: CY, at: 1_763_801_000_000, current: false },
    { rev: 2, verdict: 'approve', body: '', by: ADA, at: 1_763_806_000_000, current: true },
  ],
  threadList: [
    { threadId: th(1), rev: 2, anchor: { path: 'src/routes/table.ts', line: 13, side: 'new' }, body: 'Should the cache be cleared in add()?', by: { personId: ADA, deviceId: HOST_DEVICE, agent: null }, at: 1_763_806_500_000, resolved: false,
      replies: [{ replyId: re(1), body: 'Yes: done in the next revision.\n```suggestion\n    const hit = this.cache.get(name) ?? null;\n```', by: { personId: BEN, deviceId: MEMBER_DEVICE, agent: null }, at: 1_763_806_900_000 }] },
    { threadId: th(2), rev: 1, anchor: { path: 'src/routes/table.ts', line: 11, side: 'new' }, body: 'Name nit.', by: { personId: CY, deviceId: HOST_DEVICE, agent: null }, at: 1_763_801_500_000, resolved: true, replies: [] },
  ],
  trimmed: false, integrated: null, rejected: null,
  ...over,
});
