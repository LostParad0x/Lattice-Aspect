import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintCollector } from '../issues/collector.js';
import { ACTIONS, ACTION_BY_NAME, offeredAction, offeredActions, plannerTools, type ActionEnv, type Prepared } from '../voice/actions.js';
import { handoffGuide, interpreterGuide } from '../voice/router.js';
import { parseTarget } from '../../shared/notifications.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import type { IssueActor } from '../../shared/issues.js';
import { agent, issuesApp, key, owner } from './issues-fixture.js';

/**
 * Package D (2026-11-19; docs/issues/notes/D.md): what of Issues and Releases reaches Needs you as a Windows notification
 * (server/issues/notices.ts, NotificationCenter.issues), and the voice actions over the same toolset (server/voice/
 * actions.ts). A disposable app with the issues and notifications modules on; the desktop app is never asked; voice runs
 * its actions with a stand-in page and no call, engine or provider.
 */

const SOURCE = { commit: 'd4'.repeat(20), dirty: false, fingerprint: 'fp-notice-source-1' };
const collector = mintCollector('release-controller', 'scripts/release.mjs');
const waiting = (f: ReturnType<typeof issuesApp>) => f.h.ctx.notifications!.pending().items.filter((n) => n.kind === 'needs');
function reported(f: ReturnType<typeof issuesApp>, by: IssueActor = agent()) {
  const svc = f.h.ctx.issues!;
  const issue = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Drop-down does not open', description: '', type: 'bug', priority: 'high', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
  svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), cause: 'Mouse-down closed it.', changes: [{ kind: 'commit', sha: SOURCE.commit }], source: SOURCE, checks: [{ command: 'npx vitest run', result: '3 passed', passed: true }], taskIds: [] }, by);
  return svc.get('aos', issue.id);
}

describe('issue notices in Needs you', () => {
  it('a fix an agent reported waits for the owner\'s review: said once; an edit, a link or the owner\'s own step says nothing', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = reported(f);
    // a click opens that issue in the app (G1): the target stays 'app', so an older desktop app still shows it
    expect(waiting(f).map((n) => [n.title, n.target])).toEqual([[`${svc.keyOf(issue)} waits for your review`, { kind: 'app', open: { kind: 'issue', projectId: 'aos', issueId: issue.id } }]]);
    expect(parseTarget(waiting(f)[0]!.target)).toEqual(waiting(f)[0]!.target);
    expect(parseTarget({ kind: 'app', open: { kind: 'issue', projectId: '../x', issueId: 'i' } })).toEqual({ kind: 'app' });
    expect(waiting(f)[0]!.body).toMatch(/@builder reported a fix for Drop-down does not open\. Agent says checks passed. Needs verifying\./);
    // the same report again is the same notice, and edits are not news
    svc.update('aos', issue.id, { expectedRevision: issue.revision, priority: 'urgent' }, agent());
    svc.update('aos', issue.id, { expectedRevision: issue.revision + 1, title: 'Drop-down stays shut' }, owner);
    expect(waiting(f)).toHaveLength(1);
    // the owner's own fix report is his own step
    reported(f, owner);
    expect(waiting(f)).toHaveLength(1);
  });

  it('a failed check on the current attempt is said once per check; a pass after it is not news', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = reported(f);
    const failed = svc.recordVerification('aos', issue.id, { expectedRevision: issue.revision, idempotencyKey: key(), kind: 'check', method: 'npm run check:isolated', result: 'failed', evidenceIds: [] }, agent('reviewer')).verification;
    const titles = waiting(f).map((n) => n.title);
    expect(titles).toContain(`${svc.keyOf(issue)}: verification failed`);
    expect(waiting(f).find((n) => n.title.endsWith('verification failed'))!.body).toMatch(/npm run check:isolated failed \(agent reported, @reviewer\)/);
    svc.recordVerification('aos', issue.id, { expectedRevision: svc.get('aos', issue.id).revision, idempotencyKey: key(), kind: 'check', method: 'npm run check:isolated', result: 'passed', evidenceIds: [] }, agent('reviewer'));
    expect(waiting(f).filter((n) => n.title.endsWith('verification failed'))).toHaveLength(1);
    expect(failed.id).toBeTruthy();
  });

  it('a build the release controller recorded that holds a fix in Testing is said; one the owner recorded himself is not', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = reported(f), k = svc.keyOf(issue);
    svc.recordBuild('aos', { idempotencyKey: key(), buildId: `bld-manual-${randomUUID().slice(0, 8)}`, builtAt: new Date().toISOString(), source: { commit: SOURCE.commit, dirty: false }, components: [], artifacts: [], ancestry: [{ sha: SOURCE.commit, issueKeys: [] }], issues: [] }, owner);
    expect(waiting(f).filter((n) => n.title.startsWith('Build'))).toEqual([]);
    svc.ingestBuild({ buildId: `bld-observed-${randomUUID().slice(0, 8)}`, builtAt: new Date().toISOString(), projectId: 'aos', source: { commit: SOURCE.commit, dirty: false, fingerprint: SOURCE.fingerprint }, components: [], artifacts: [], ancestry: [{ sha: SOURCE.commit, issueKeys: [] }] }, collector);
    const said = waiting(f).filter((n) => n.title.startsWith('Build'));
    expect(said).toHaveLength(1);
    expect(said[0]!.title).toMatch(new RegExp(`^Build B2 holds the fix for ${k}$`));
    expect(said[0]!.body).toMatch(/recorded, not installed/);
    expect(said[0]!.target).toEqual({ kind: 'app', open: { kind: 'build', projectId: 'aos', buildRef: svc.build('aos', 'B2').id } });
  });

  it('a failed install, a rollback and a wrong identity the release controller observed are each said once; a manual receipt is not', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const receipt = (stage: 'failed' | 'rolled-back' | 'identity-confirmed', observed?: string) => ({ receiptId: `rcp-${randomUUID().slice(0, 12)}`, projectId: 'aos', attemptId: 'att-install-1', stage, instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: 'bld-expected-1', ...(observed ? { observed: { buildId: observed } } : {}), at: new Date().toISOString() });
    svc.recordReceipt('aos', { ...receipt('failed'), idempotencyKey: key() } as never, owner);
    expect(waiting(f)).toEqual([]);
    const r1 = receipt('failed');
    svc.ingestReceipt(r1, collector); svc.ingestReceipt(r1, collector);
    svc.ingestReceipt(receipt('identity-confirmed', 'bld-other-9'), collector);
    svc.ingestReceipt(receipt('identity-confirmed', 'bld-expected-1'), collector);
    expect(waiting(f).map((n) => n.title).sort()).toEqual(['desktop-local: identity confirmation failed', 'desktop-local: the install failed']);
    // the expected build was never recorded here, so a click opens the project's Releases
    expect(waiting(f).map((n) => n.target)).toEqual([{ kind: 'app', open: { kind: 'releases', projectId: 'aos' } }, { kind: 'app', open: { kind: 'releases', projectId: 'aos' } }]);
  });

  it('a rollback by hand, and one the controller refused with nothing changed, are said as rollbacks, never as a failed install (package G)', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const receipt = (attemptId: string, stage: 'failed' | 'rolled-back', detail: string) => ({ receiptId: `rcp-${randomUUID().slice(0, 12)}`, projectId: 'aos', attemptId, stage, instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: 'bld-target-1', at: new Date().toISOString(), detail });
    svc.ingestReceipt(receipt('att-refused', 'failed', 'rollback; refused before anything changed: issues is at version 2 and needs a reader of 2 or later; the target build reads 1.; snapshot 20261120-080657-pre-install'), collector);
    svc.ingestReceipt(receipt('att-by-hand', 'rolled-back', 'rollback; snapshot 20261120-080657-pre-install; restore point 20261120-081409-rollback-restore-point'), collector);
    const said = waiting(f).map((n) => [n.title, n.body.split('.')[0]]).sort();
    expect(said).toEqual([['desktop-local: a rollback was refused; nothing changed', 'The build it would have put back: bld-target-1'], ['desktop-local: rolled back by hand to bld-target-1', 'The build put back: bld-target-1']]);
  });

  it('with Needs you turned off they are let go, not saved up; with the notifications module off nothing is said and issues work', () => {
    const f = issuesApp();
    f.h.ctx.notifications!.update({ needs: false });
    reported(f);
    expect(waiting(f)).toEqual([]);
    f.h.ctx.notifications!.update({ needs: true });
    expect(waiting(f)).toEqual([]);
    const off = issuesApp({ modulesOff: ['notifications'] });
    expect(off.h.ctx.notifications).toBeUndefined();
    expect(reported(off).status).toBe('testing');
  });
});

describe('voice: filing and reading issues through the same toolset', () => {
  const env = (f: ReturnType<typeof issuesApp>, ui: ActionEnv['ui'] = {}): ActionEnv => ({ ctx: f.h.ctx, ui, navigate: async () => ({ ok: true }), callUsage: () => ({}) });
  it('file_issue waits for the owner\'s yes, files once as the owner by voice, and list_issues and get_issue read it back', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const prepared = await ACTION_BY_NAME.get('file_issue')!.run(env(f, { selectedProjectId: 'aos' }), { title: 'The bell does not ring', type: 'bug' } as never) as Prepared;
    expect(prepared).toMatchObject({ kind: 'prepared', risk: 'standard', summary: 'File issue "The bell does not ring" in Agentic OS' });
    expect(svc.list({ projectId: 'aos' }).total).toBe(0);
    const key1 = `vk-${randomUUID()}`;
    const done = await prepared.execute(key1), again = await prepared.execute(key1);
    expect(done).toMatchObject({ status: 'done', say: expect.stringMatching(/^Filed AOS-1, "The bell does not ring", in Agentic OS\.$/) });
    expect(again.status).toBe('done');
    expect(svc.list({ projectId: 'aos' }).total).toBe(1);
    const issue = svc.resolveKey('AOS-1');
    expect(issue.createdBy).toMatchObject({ kind: 'owner', id: 'owner', via: 'voice' });
    expect(issue.source.channel).toBe('voice');
    const listed = await ACTION_BY_NAME.get('list_issues')!.run(env(f, { selectedProjectId: 'aos' }), {} as never);
    expect(listed).toMatchObject({ status: 'answer', say: '1 open in Agentic OS.', data: { issues: [{ key: 'AOS-1', title: 'The bell does not ring', status: 'inbox' }] } });
    const got = await ACTION_BY_NAME.get('get_issue')!.run(env(f), { issue: 'aos 1'.replace(' ', '-') } as never);
    expect(got).toMatchObject({ status: 'answer', say: 'AOS-1 is inbox: Unverified.' });
    expect(await ACTION_BY_NAME.get('get_issue')!.run(env(f), { issue: 'the bell one' } as never)).toMatchObject({ status: 'clarify' });
  });

  it('with the issues module off each says so and prepares nothing', async () => {
    const f = issuesApp({ modulesOff: ['issues'] });
    for (const [name, args] of [['file_issue', { title: 'x' }], ['list_issues', {}], ['get_issue', { issue: 'AOS-1' }]] as const) {
      const r = await ACTION_BY_NAME.get(name)!.run(env(f, { selectedProjectId: 'aos' }), args as never);
      expect(r, name).toMatchObject({ status: 'refused', say: expect.stringMatching(/Issues and Releases/) });
    }
  });

  it('with the issues module off they are not offered at all: no planner or brain tool, no guide line, no Hermes help entry, no lookup (G1)', async () => {
    const names = ['list_issues', 'get_issue', 'file_issue'];
    const toolNames = (tools: Array<{ name?: unknown }>) => tools.map((t) => String(t.name));
    for (const [modulesOff, offered] of [[['issues'], false], [[], true]] as const) {
      const f = issuesApp({ modulesOff: [...modulesOff] }), on = f.h.ctx.voice!.offered;
      expect(on('issues')).toBe(offered);
      for (const name of names) {
        expect(toolNames(plannerTools(on)).includes(name), `${name} planner`).toBe(offered);
        expect(toolNames(brainTools(on)).includes(name), `${name} brain`).toBe(offered);
        expect(handoffGuide(on).includes(`- ${name}`), `${name} handoff`).toBe(offered);
        expect(interpreterGuide(on).includes(`- ${name}`), `${name} interpreter`).toBe(offered);
        expect(offeredActions(on).some((a) => a.name === name), `${name} help`).toBe(offered);
        expect(!!offeredAction(name, on), `${name} lookup`).toBe(offered);
      }
      // everything else stays offered either way (feature-gated native Swarm actions stay off here)
      const baseCount = ACTIONS.filter((a) => !a.feature).length;
      expect(offeredActions(on).length).toBe(baseCount - (offered ? 0 : names.length));
    }
  });

  it('linking issues is not offered by voice (2026-11-21): its issue actions read and file only, none links, and filing takes no other issue', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, on = f.h.ctx.voice!.offered;
    expect(ACTIONS.filter((a) => a.module === 'issues').map((a) => a.name)).toEqual(['list_issues', 'get_issue', 'file_issue']);
    const offered = [...plannerTools(on).map((t) => String(t.name)), ...brainTools(on).map((t) => String((t as { name?: unknown }).name)), ...offeredActions(on).map((a) => a.name)];
    expect(offered.filter((n) => /link/i.test(n))).toEqual([]);
    expect([handoffGuide(on), interpreterGuide(on)].some((g) => g.includes('link_issue'))).toBe(false);
    expect(ACTION_BY_NAME.get('file_issue')!.args.safeParse({ title: 'x', other_issue: 'AOS-1', relation: 'blocks' }).success).toBe(false);
    // reading by voice still works on an issue that has links
    const a = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Ship the dialog', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
    const b = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Fix the API', description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
    svc.link('aos', a.id, { kind: 'issue', expectedRevision: 1, issueId: b.id, relation: 'blocked-by' }, owner);
    const got = await ACTION_BY_NAME.get('get_issue')!.run({ ctx: f.h.ctx, ui: {}, navigate: async () => ({ ok: true }), callUsage: () => ({}) }, { issue: svc.keyOf(a) } as never);
    expect(got).toMatchObject({ status: 'answer' });
    expect([svc.get('aos', a.id).revision, svc.get('aos', a.id).links.length]).toEqual([2, 1]);
  });
});
