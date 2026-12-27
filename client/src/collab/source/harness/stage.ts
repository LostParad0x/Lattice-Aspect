import type { CollabProjectDetail } from '@shared/collab/api';
import type { SourceProposalSummary, SourceProposalView } from '@shared/collab/source';
import { ADA, BEN, CY, DIFF, HOST_DEVICE, MEMBER_DEVICE, PROJECT, oid, people, pid, summary, th, view } from '../__tests__/fixtures';

/**
 * Test-only staging for the source tab's screenshots (package P2): the page's own fetch answered in the page from staged
 * values (shapes from shared/collab, values invented), so the tab runs exactly as it would against the service, with no
 * engine, no service and no network. Never imported by the app: only harness/main.tsx loads it.
 */

export type Scene = 'host' | 'member' | 'empty' | 'disconnected' | 'refused' | 'loading';
const now = Date.now();
const ago = (m: number) => now - m * 60_000;

const LONG_DIFF = DIFF.replace('diff --git a/src/util/old-name.ts', [
  'diff --git a/src/routes/planner.ts b/src/routes/planner.ts',
  'index 7777777777777777777777777777777777777777..8888888888888888888888888888888888888888 100644',
  '--- a/src/routes/planner.ts',
  '+++ b/src/routes/planner.ts',
  '@@ -40,16 +40,19 @@ export function plan(table: RouteTable, from: string, to: string): Plan {',
  '   const start = table.lookup(from);',
  '   const goal = table.lookup(to);',
  '   if (!start || !goal) return { steps: [], reason: \'unknown stop\' };',
  '-  const open = [start];',
  '-  const seen = new Set<string>();',
  '+  // a frontier ordered by cost, so the cheapest route is found first',
  '+  const open = new MinHeap<Route>((a, b) => a.cost - b.cost);',
  '+  open.push(start);',
  '+  const seen = new Set<string>([start.name]);',
  '   while (open.length) {',
  '-    const next = open.shift()!;',
  '+    const next = open.pop()!;',
  '     if (next.name === goal.name) return { steps: trace(next), reason: null };',
  '     for (const edge of next.edges) {',
  '-      if (seen.has(edge.to)) continue;',
  '-      seen.add(edge.to);',
  '-      open.push(table.lookup(edge.to)!);',
  '+      const stop = table.lookup(edge.to);',
  '+      if (!stop || seen.has(stop.name)) continue;',
  '+      seen.add(stop.name);',
  '+      open.push({ ...stop, cost: next.cost + edge.weight });',
  '     }',
  '   }',
  '   return { steps: [], reason: \'no route\' };',
  ' }',
  'diff --git a/src/util/old-name.ts',
].join('\n'));

function projectDetail(scene: Scene, me: string): CollabProjectDetail {
  const host = me === ADA;
  return {
    projectId: PROJECT, name: 'Atlas route planner', localProjectId: 'proj_atlas', localName: 'Atlas', role: host ? 'host' : 'replica', memberRole: me === ADA ? 'owner' : me === CY ? 'maintainer' : 'contributor',
    hostDeviceId: HOST_DEVICE, thisDeviceHosts: host, state: scene === 'disconnected' ? 'waiting-for-host' : host ? 'hosting' : 'connected', stateLabel: scene === 'disconnected' ? 'Waiting for the host' : host ? 'Hosting' : 'Connected',
    joined: true, open: true, active: true, ended: null, endedReason: null, endedAction: null, members: 3, connectedDevices: 1, connection: 'direct', pending: { commands: 0, drafts: 0 }, openInvitations: 0,
    needsYou: null, lastError: null, updatedAt: now, devices: [], people: people(me).map((p) => (p.personId === CY ? { ...p, role: 'maintainer' as const, devices: [{ deviceId: '12D3KooW' + 'Q'.repeat(44), connection: 'connected' as const, thisDevice: me === CY }] } : p)),
    peopleNext: null, invitations: [], floor: null, durability: [], content: { note: '', shared: [] } as never,
  };
}

const proposals = (): SourceProposalView[] => {
  const base = view({ title: 'Cache the route table between turns', updatedAt: ago(12), createdAt: ago(240) });
  base.threadList[0]!.at = ago(30); base.threadList[0]!.replies[0]!.at = ago(25); base.threadList[1]!.at = ago(200);
  base.reviews[0]!.at = ago(210); base.reviews[1]!.at = ago(20);
  base.revisions[0]!.at = ago(240); base.revisions[1]!.at = ago(60);
  base.fileList.splice(1, 0, { path: 'src/routes/planner.ts', from: null, change: 'modify', mode: '100644', oldMode: '100644', blob: oid('8'), oldBlob: oid('7') });
  base.files = 5;
  const author = (personId: string, deviceId: string, agent: string | null = null) => ({ personId, deviceId, agent: agent ? { personId, deviceId, localAgentId: agent } : null }) as SourceProposalView['author'];
  const mk = (n: number, over: Partial<SourceProposalView>): SourceProposalView => ({ ...base, fileList: view().fileList, files: 4, evidence: [], links: { task: null, issue: null }, proposalId: pid(n), threadList: [], reviews: [], approvedBy: [], approvals: 0, threads: 0, revisions: [base.revisions[1]!], rev: 1, ...over });
  return [
    { ...base, proposalId: pid(1) },
    mk(2, { title: 'Let walking routes skip closed stations', author: author(ADA, HOST_DEVICE), ready: false, updatedAt: ago(35), body: 'Closed stations are marked in the timetable feed. This reads the flag.' }),
    mk(3, { title: 'Show transfer times in the plan summary', author: author(BEN, MEMBER_DEVICE, 'claude-ui'), ready: false, changesRequested: 1, changesBy: [ADA], updatedAt: ago(90),
      reviews: [{ rev: 1, verdict: 'changes', body: 'The summary should round to whole minutes.', by: ADA, at: ago(95), current: true }] }),
    mk(4, { title: 'Move timetable parsing into its own module', author: author(CY, '12D3KooW' + 'Q'.repeat(44)), stale: true, ready: false, approvals: 1, updatedAt: ago(180), base: { commit: oid('9'), tree: oid('8') } }),
    mk(5, { title: 'Upgrade the CSV reader', status: 'integrated', updatedAt: ago(1440), integrated: { commit: oid('a'), seq: 41 as never, by: ADA } }),
    mk(6, { title: 'Rewrite the planner in WebAssembly', status: 'rejected', updatedAt: ago(2880), rejected: { reason: 'Too large a change for now. Let us measure first.', by: ADA } }),
    mk(7, { title: 'Experiment: dark map tiles', status: 'withdrawn', author: author(BEN, MEMBER_DEVICE), updatedAt: ago(4000) }),
  ];
};
const summaryOf = (v: SourceProposalView): SourceProposalSummary => {
  const keys = Object.keys(summary()) as Array<keyof SourceProposalSummary>;
  return Object.fromEntries(keys.map((k) => [k, v[k]])) as SourceProposalSummary;
};

const json = (data: unknown, status = 200, delay = 0) => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })), delay));

/** Installs the staged answers in front of the page's fetch. */
export function stage(scene: Scene, me: string) {
  const list = proposals();
  const detail = projectDetail(scene, me);
  const accepted = scene === 'empty' ? null : { commit: oid('a'), tree: oid('b'), seq: 41, proposalId: pid(5), revisions: 12 };
  const checkout = { repo: true, objectFormat: 'sha1', head: oid('a'), branch: me === ADA ? 'main' : 'feature/transfer-times', dirty: me === ADA ? 0 : 3, shallow: false, hasAccepted: true, acceptedRef: oid('a'), lfs: false, submodules: false };
  // replaces the page's fetch with the staged answers (nothing is passed on: this page reaches no service and no network)
  const staged = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.origin);
    // the tab asks nothing but its own service's routes: anything else is answered here too, never sent anywhere
    if (!url.pathname.startsWith('/api/')) return json({ error: 'Not staged.' }, 404);
    const method = (init?.method ?? 'GET').toUpperCase();
    const p = url.pathname;
    if (p === '/api/page/approval') return json({ token: 'harness-token' });
    if (p === '/api/collab/identity') return json({ state: 'ready', personId: me, deviceId: me === ADA ? HOST_DEVICE : MEMBER_DEVICE });
    if (p === `/api/collab/projects/${PROJECT}`) return json(detail);
    if (p.endsWith('/room/tasks')) return json({ tasks: [{ taskId: `${MEMBER_DEVICE}:task0001`, scopeId: 'project', title: 'Plans feel slow on long routes', body: '', status: 'open', priority: 'high', review: 'none', owner: null, dependsOn: [], criteria: [], links: [], createdBy: { personId: ADA, deviceId: HOST_DEVICE, agent: null }, at: now, updatedAt: now, revision: 3 }], next: null });
    const src = `/api/collab/projects/${PROJECT}/source`;
    if (scene === 'loading') return new Promise<Response>(() => undefined);
    if (scene === 'refused' && method === 'GET') return json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module. If it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
    if (method === 'GET' && p === src) return json({ accepted, settings: { requiredApprovals: 1 }, checkout, journal: false, attached: true });
    if (method === 'GET' && p === `${src}/proposals`) return json({ proposals: scene === 'empty' ? [] : list.map(summaryOf), next: null });
    const m = /\/source\/proposals\/([^/]+)(\/.*)?$/.exec(p);
    const v = m ? list.find((x) => x.proposalId === decodeURIComponent(m[1]!)) : undefined;
    if (method === 'GET' && v && !m![2]) return json(v, 200, 60);
    if (method === 'GET' && v && m![2] === '/diff') return json({ rev: Number(url.searchParams.get('rev') ?? v.rev), text: v.proposalId === pid(1) ? LONG_DIFF : DIFF, next: null, binary: 1 }, 200, 120);
    if (method === 'POST' && v && m![2] === '/rebase') return json({ error: 'The patch did not apply cleanly to the accepted revision.', code: 'CONFLICT', conflicts: [
      { path: 'src/timetable/parse.ts', base: { blob: oid('1'), kept: 'a'.repeat(64) }, current: { blob: oid('2'), kept: 'b'.repeat(64) }, proposed: { blob: oid('3'), kept: 'c'.repeat(64) } },
      { path: 'src/timetable/index.ts', base: null, current: { blob: oid('4'), kept: 'd'.repeat(64) }, proposed: { blob: oid('5'), kept: 'e'.repeat(64) } },
    ] }, 409, 700);
    if (method === 'POST' && v && m![2] === '/integrate') return json({ commandKey: 'k', durability: 'accepted', code: null, commit: oid('f') }, 200, 60_000);
    if (method === 'POST' && v && m![2] === '/fetch') return json({ commit: oid('c'), branch: JSON.parse(String(init?.body ?? '{}')).branch ?? null, worktree: null, notes: ['The content came from the host and matched the project’s record.'] }, 200, 1500);
    if (method === 'POST' && v && m![2] === '/comments') {
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.at) v.threadList.push({ threadId: th(v.threadList.length + 10), rev: b.at.rev, anchor: b.at.anchor, body: b.body, by: { personId: me, deviceId: me === ADA ? HOST_DEVICE : MEMBER_DEVICE, agent: null }, at: Date.now(), resolved: false, replies: [] });
      v.threads = v.threadList.length; v.updatedAt = Date.now();
      return json({ commandKey: 'k', durability: me === ADA ? 'accepted' : 'sent', code: null, threadId: th(v.threadList.length + 9) }, 200, 200);
    }
    if (method === 'POST') return json({ commandKey: 'k', durability: me === ADA ? 'accepted' : 'sent', code: null, proposalId: pid(1), stale: false, notes: [], rev: 2, threadId: th(99) }, 200, 300);
    return json({ error: 'Not staged.', code: 'NOT_FOUND' }, 404);
  };
  Object.defineProperty(globalThis, 'fetch', { value: staged, configurable: true, writable: true });
  return { projectId: PROJECT };
}
