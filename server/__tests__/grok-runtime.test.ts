import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GrokManagedAdapter, grokArgs, grokVersion, parseGrokModels, GROK_CONTRACT, GROK_TRUSTED_SANDBOX } from '../agents/managed/grok.js';
import { RuntimeNotStarted, type RuntimeControl, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { declared, neededBy } from '../agents/managed/cli-checks.js';
import type { VersionReport } from '../agents/managed/runtime-versions.js';
import type { EffectivePolicy } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';

/**
 * The Grok CLI (2026-11-04, WP10b) with a stand-in `grok agent stdio` speaking ACP (fixtures/fake-grok.cjs): the session
 * before input, the stream, a permission request answered from the Requests panel, refusals by role and network, cancel
 * mid-turn and resume by session/load. Nothing here starts the real Grok CLI or reaches an account.
 */
const STAND_IN = path.join(__dirname, 'fixtures', 'fake-grok.cjs');

function setup(mode = 'ok', env: Record<string, string> = {}) {
  const root = tmpDir('aos-grok-'), work = path.join(root, 'work'); fs.mkdirSync(work);
  const adapter = new GrokManagedAdapter({ path: process.execPath, prefixArgs: [STAND_IN], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: mode, ...env }, path.join(root, 'home'));
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { root, work, adapter, calls };
}

function recorder(answer?: (r: RuntimeControl) => Parameters<RuntimeControl['respond']>[0] | undefined) {
  const order: string[] = [], events: Array<{ kind: string; text: string }> = [], requests: RuntimeControl[] = [], completed: Array<string | undefined> = [], versions: VersionReport[] = [];
  let policy: unknown;
  const sink: RuntimeSink = {
    identityPending: () => { order.push('pending'); },
    identified: (id) => { order.push(`identified:${id}`); },
    binding: (_id, p) => { policy = p; order.push('binding'); },
    stage: (s) => { order.push(s); },
    acknowledged: () => { order.push('ack'); },
    event: (e) => { events.push({ kind: e.kind, text: e.text }); },
    messageCompleted: id => { completed.push(id); },
    request: (r) => { requests.push(r); const a = answer?.(r); if (a) setTimeout(() => void r.respond(a), 20); },
    resolved: () => undefined,
    runtimeVersion: (report) => { versions.push(report); },
  };
  return { sink, order, events, requests, completed, versions, policy: () => policy as EffectivePolicy | undefined, text: () => events.filter(e => e.kind === 'text').map(e => e.text).join('') };
}

const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Please review the README.', config: { model: 'grok-4.6', effort: 'high', policy: 'review', access: 'standard', approvals: 'ask', trustRuntime: true }, protectedRoots: ['C:\\AgenticOS\\data'], ...extra });

describe('grok: what it can do, in place of a version pin (2026-11-11)', () => {
  it('reads its release from what it prints, and every option grokArgs passes is declared in GROK_CONTRACT', () => {
    expect(grokVersion('grok 1.0.70 (f50904eaee6c) [stable]\n')).toBe('1.0.70');
    expect(grokVersion('1.2.0')).toBe('1.2.0');
    expect(grokVersion('')).toBeUndefined();
    // every kind of turn's command line, on its own help page, is among what the contract declares
    const all = new Set(declared(GROK_CONTRACT).map(n => `${n.page}:${n.kind}:${n.name}${n.value ? `=${n.value}` : ''}`));
    const kinds: Array<Partial<RuntimeSpec['config']>> = [{ policy: 'review', approvals: 'ask' }, { policy: 'workspace', approvals: 'scoped', network: 'on' }, { policy: 'workspace', approvals: 'trusted', network: 'off', model: 'grok-4.6', effort: 'xhigh' }];
    for (const k of kinds) for (const bridge of [undefined, { name: 'agentic_os_tools', command: 'node', args: [], env: {}, folder: 'C:\\x' }]) {
      const args = grokArgs({ config: { model: '', policy: 'review', access: 'standard', trustRuntime: true, ...k } as RuntimeSpec['config'], protectedRoots: ['C:\\AgenticOS\\data'], ...(bridge ? { toolBridge: bridge } : {}) }, 'C:\\Users\\x');
      expect(neededBy(args, GROK_CONTRACT).map(n => `${n.page}:${n.kind}:${n.name}${n.value ? `=${n.value}` : ''}`).filter(n => !all.has(n))).toEqual([]);
    }
  });

  it('a release it has not seen runs when its help lists what the turn uses, and its policy says what was not measured on it', async () => {
    const { work, adapter } = setup('ok', { AOS_GROK_VERSION: '1.1.0', AOS_GROK_AGENT_INFO: '1' });
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const p = r.policy()!;
    expect(p.version).toBe('grok-1.1.0/acp-1');
    expect(p.runtime).toMatchObject({ reportedVersion: '1.1.0', reportedMode: 'plan', agentInfo: { name: 'grok-stand-in', version: '1.1.0' } });
    expect(p.runtime.unconfirmed).toEqual([expect.stringMatching(/^its --deny rule grammar as 1\.0\.70 accepted it/)]);
    expect(p.runtime.unmeasured).toMatchObject({ on: '1.1.0', measuredOn: ['1.0.70'] });
    expect(p.limitations[0]).toMatch(/^Not measured on grok 1\.1\.0 \(these were measured on 1\.0\.70\)/);
    expect(r.versions).toEqual([{ runtime: 'grok', binary: STAND_IN, version: '1.1.0', checks: { result: 'passed' } }]);
    // on the release it was measured on, nothing is unconfirmed
    const measured = setup();
    const r2 = recorder();
    const h2 = measured.adapter.start(spec(measured.work), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(r2.policy()!.runtime.unconfirmed).toBeUndefined();
  }, 90_000);

  it('a confined agent is refused before grok starts, naming it, when a restricting option is missing; anything else missing is said and the turn runs (review of 2026-11-11)', async () => {
    const { work, adapter, calls } = setup('ok', { AOS_GROK_VERSION: '1.1.0', AOS_GROK_HELP_DROP: '--deny' });
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toEqual({ state: 'failed', error: 'grok 1.1.0 does not list --deny (its deny rules: Lattice Aspect\'s protected folders, your vault, its sign-in file, and its web or MCP tools when they are off), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.' }); } finally { await handle.close(); }
    expect(calls().filter(c => c.args)).toEqual([]);
    expect(r.versions).toEqual([{ runtime: 'grok', binary: STAND_IN, version: '1.1.0', checks: { result: 'missing', missing: ['--deny'] }, refused: true, reason: expect.stringMatching(/^grok 1\.1\.0 does not list --deny/) }]);
    // a flag of `grok agent`'s own page that carries no restriction: said, and the turn runs
    const noLeader = setup('ok', { AOS_GROK_VERSION: '1.1.1', AOS_GROK_HELP_DROP: '--no-leader' });
    const r2 = recorder();
    const h2 = noLeader.adapter.start(spec(noLeader.work), r2.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(r2.events.some(e => e.kind === 'diagnostic' && e.text === '--no-leader: passed though grok 1.1.1\'s help does not list it; if it no longer takes it, it stops at its own start, naming it.')).toBe(true);
    expect(r2.policy()!.runtime.helpNotices).toEqual([expect.stringMatching(/^--no-leader: passed though grok 1\.1\.1's help/)]);
    // an open agent (Trusted, Edit) is never refused for its help
    const open = setup('ok', { AOS_GROK_VERSION: '1.1.2', AOS_GROK_HELP_DROP: '--deny' });
    const h3 = open.adapter.start(spec(open.work, { config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } }), recorder().sink);
    try { expect(await h3.done).toMatchObject({ state: 'finished' }); } finally { await h3.close(); }
  }, 90_000);

  it('every agent refuses a mode it does not know, Trusted too (review of 2026-11-11); no mode at all is said, not assumed', async () => {
    const unknown = setup('futuremode');
    const r = recorder();
    const h = unknown.adapter.start(spec(unknown.work), r.sink);
    try { expect(await h.done).toMatchObject({ state: 'failed', error: 'Grok reported mode "autoPilot", not one in which it asks before it acts (default or plan), so this agent\'s confinement could not be confirmed. Nothing was sent.' }); } finally { await h.close(); }
    expect(r.order).not.toContain('submission-begun');
    const scoped = setup('futuremode');
    const h2 = scoped.adapter.start(spec(scoped.work, { config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'scoped', trustRuntime: true } }), recorder().sink);
    try { expect(await h2.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/this agent's confinement could not be confirmed/) }); } finally { await h2.close(); }
    const trusted = setup('futuremode');
    const r3 = recorder();
    const h3 = trusted.adapter.start(spec(trusted.work, { config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } }), r3.sink);
    try { expect(await h3.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/reported mode "autoPilot", not one in which it asks before it acts \(default or plan\), so this agent's Trusted answers \(given by Lattice Aspect, request by request\) could not be confirmed/) }); } finally { await h3.close(); }
    expect(r3.order).not.toContain('submission-begun');
    const silent = setup('nomode');
    const r4 = recorder();
    const h4 = silent.adapter.start(spec(silent.work), r4.sink);
    try { expect(await h4.done).toMatchObject({ state: 'finished' }); } finally { await h4.close(); }
    expect(r4.policy()!.runtime).toMatchObject({ reportedMode: null, notReadBack: ['its mode: it reported none, so --permission-mode plan rests on the flag it was started with'], unconfirmed: ['its mode: it reported none, so --permission-mode plan rests on the flag it was started with'] });
    expect(r4.policy()!.runtime.unmeasured).toBeUndefined();
    expect(r4.policy()!.limitations[0]).toMatch(/^Its mode is not read back: grok reported none/);
  }, 90_000);

  it('a change to a mode that runs tools without asking, reported mid-turn, stops the turn', async () => {
    const { work, adapter, calls } = setup('switch');
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Please review.' }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'interrupted', error: expect.stringMatching(/switched to mode "bypassPermissions" during the turn, in which it does not ask before it acts; the turn was stopped/) }); } finally { await handle.close(); }
    expect(calls().some(c => c.cancel)).toBe(true);
    expect(r.events.some(e => e.kind === 'diagnostic' && /switched to mode "bypassPermissions"/.test(e.text))).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);

  it('a request to switch to a mode the turn would be stopped for is refused with the reason, never put to the person; one that names no mode is asked, saying so (F7)', async () => {
    const { root, work, adapter, calls } = setup();
    fs.writeFileSync(path.join(root, 'ask.json'), JSON.stringify([{ kind: 'switch_mode', title: 'Accept edits from now on', rawInput: { mode: 'acceptEdits' } }, { kind: 'switch_mode', title: 'Plan first', rawInput: { mode: 'plan' } }, { kind: 'switch_mode', title: 'Change mode' }]));
    const r = recorder(() => ({ decision: 'deny' }));
    const edit = { model: 'grok-4.6', policy: 'workspace' as const, access: 'standard' as const, approvals: 'ask' as const, trustRuntime: true as const };
    const handle = adapter.start(spec(work, { text: 'go [calls]', config: edit }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const answers = calls().filter(c => c.permission === 'switch_mode').map(c => [c.title, c.answer?.outcome?.optionId]);
    expect(answers).toEqual([['Accept edits from now on', 'reject-once'], ['Plan first', 'reject-once'], ['Change mode', 'reject-once']]);
    expect(r.events.some(e => e.text === 'Refused without asking: Accept edits from now on. It would switch to mode "acceptEdits", in which it does not ask before it acts; this turn runs only in default or plan, and would be stopped the moment it switched.')).toBe(true);
    // the two it may switch to, or that do not say, went to the person, with what a yes to another mode does
    expect(r.requests.map(q => q.title)).toEqual(['Grok: Plan first', 'Grok: Change mode']);
    for (const q of r.requests) expect(q.detail).toMatch(/A switch to any mode but default or plan stops this turn\.$/);
  }, 90_000);
});

describe('Grok with a stand-in grok agent stdio (ACP)', () => {
  it('opens the session and checks its mode before the prompt, streams the reply, then resumes it with session/load', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const id = r.order.find(o => o.startsWith('identified:'))!.slice(11);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    // the identity and the checked policy come before the prompt; the acknowledgement after it
    expect(r.order.slice(0, 6)).toEqual(['preflight', 'pending', `identified:${id}`, 'binding', 'ready', 'submission-begun']);
    expect(r.order).toContain('ack');
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', permissionMode: 'plan', reportedMode: 'plan', network: 'off' }, verified: 'fixture-tested' });
    expect(r.text()).toBe('Grok stand-in: turn 1 heard 25 characters.');
    expect(r.events.some(e => e.kind === 'tool' && e.text === 'Read README.md')).toBe(true);
    expect(r.events.some(e => e.kind === 'usage')).toBe(true);
    expect(r.completed.length).toBeGreaterThan(0);
    const launch = calls()[0];
    // global flags before `agent`: plan mode, web search off, web/MCP and protected folders denied; never always-approve
    expect(launch.args.slice(0, 2)).toEqual(['--permission-mode', 'plan']);
    expect(launch.args).toEqual(expect.arrayContaining(['--disable-web-search', '--deny', 'WebFetch', 'WebSearch', 'MCPTool(*)', 'Read(C:/AgenticOS/data/**)', '--sandbox', 'read-only', 'agent', '--no-leader', '--model', 'grok-4.6', '--reasoning-effort', 'high', 'stdio']));
    expect(launch.args.indexOf('--disable-web-search')).toBeLessThan(launch.args.indexOf('agent'));
    expect(launch.args.some((a: string) => /always-approve|yolo|bypass/i.test(a))).toBe(false);
    expect(calls().find(c => c.initialize).initialize.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(calls().find(c => c.new).new).toEqual({ cwd: work, mcpServers: [] });

    // the next turn loads the same session; its replayed history is not shown as the reply
    const r2 = recorder();
    const again = adapter.start(spec(work, { nativeId: id, config: { model: '', policy: 'workspace', access: 'standard', approvals: 'ask', trustRuntime: true } }), r2.sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(r2.order).not.toContain('pending');
    expect(calls().find(c => c.load).load).toMatchObject({ sessionId: id, cwd: work, mcpServers: [] });
    expect(r2.text()).toBe('Grok stand-in: turn 2 heard 25 characters.');
    expect(calls().filter(c => c.args).pop().args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--sandbox', 'workspace']));
  }, 90_000);

  it('puts a command it wants to run in front of the person and passes the one-time answer back', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [ask] to run the tests.', config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'ask', trustRuntime: true } }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]).toMatchObject({ kind: 'approval', title: 'Grok: Run npm test', itemId: 'call-execute', decisions: ['allow-once', 'deny', 'cancel'], scope: work });
    // never an "always" option: that would keep a grant in Grok's own config
    expect(calls().find(c => c.permission)).toMatchObject({ permission: 'execute', answer: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
    expect(r.text()).toContain('Run npm test was approved.');

    const denied = recorder(() => ({ decision: 'deny' }));
    const h2 = adapter.start(spec(work, { text: 'Please [ask] again.', config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'ask', trustRuntime: true } }), denied.sink);
    try { await h2.done; } finally { await h2.close(); }
    expect(calls().filter(c => c.permission).pop().answer).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    expect(denied.text()).toContain('was not approved');
  }, 90_000);

  it('refuses an edit or a command for a reviewer without asking anyone', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.' }), r.sink);
    try { await handle.done; } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().filter(c => c.permission).map(c => [c.permission, c.answer])).toEqual([['execute', { outcome: { outcome: 'selected', optionId: 'reject-once' } }], ['edit', { outcome: { outcome: 'selected', optionId: 'reject-once' } }]]);
    expect(r.events.some(e => e.kind === 'diagnostic' && /Review role/.test(e.text))).toBe(true);
  }, 90_000);

  it('cancels a running turn with session/cancel and reports it interrupted', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Talk for a while [slow].' }), r.sink);
    try {
      for (let i = 0; i < 200 && !r.text().includes('2 '); i++) await new Promise(res => setTimeout(res, 50));
      expect(await handle.interrupt()).toMatch(/stopped the turn/);
      expect(await handle.done).toMatchObject({ state: 'interrupted' });
    } finally { await handle.close(); }
    expect(calls().some(c => c.cancel)).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);

  it('a cooperative interrupt (Pause everything\'s cancel level, upgrade plan 1.2) sends session/cancel and answers at once, without the wait that ends its process', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Talk for a while [slow].' }), r.sink);
    try {
      for (let i = 0; i < 200 && !r.text().includes('2 '); i++) await new Promise(res => setTimeout(res, 50));
      expect(handle.cooperativeStop).not.toBe(false);
      expect(await handle.interrupt({ cooperative: true })).toMatch(/was asked to stop the turn/);
      expect(await handle.done).toMatchObject({ state: 'interrupted' });
    } finally { await handle.close(); }
    expect(calls().some(c => c.cancel)).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);

  it('sends nothing when Grok reports always-approve or another protocol', async () => {
    for (const mode of ['unsafe', 'badproto']) {
      const { work, adapter, calls } = setup(mode);
      const r = recorder();
      const handle = adapter.start(spec(work), r.sink);
      const result = await handle.done; await handle.close();
      expect(result.state).toBe('failed');
      expect(result.error).toMatch(mode === 'unsafe' ? /bypassPermissions/ : /protocol 2/);
      expect(r.order).not.toContain('submission-begun');
      expect(calls().filter(c => 'prompt' in c)).toEqual([]);
    }
    // a Trusted agent runs only in a mode in which grok asks too (review of 2026-11-11: acceptEdits slipped past the old list)
    const trusted = setup('unsafe');
    const h = trusted.adapter.start(spec(trusted.work, { config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true } }), recorder().sink);
    try { expect(await h.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/reported mode "bypassPermissions", not one in which it asks before it acts/) }); } finally { await h.close(); }
  }, 90_000);

  it('with the network On its web tools are on: no --disable-web-search, no web denies, and a fetch is answered yes (2026-11-10)', async () => {
    const { work, adapter, calls } = setup();
    const on = { model: 'grok-4.6', policy: 'workspace' as const, access: 'standard' as const, approvals: 'ask' as const, network: 'on' as const, trustRuntime: true };
    const args = grokArgs({ config: on, protectedRoots: ['C:\\AgenticOS\\data'] }, 'C:\\Users\\x');
    expect(args).not.toContain('--disable-web-search');
    expect(args).not.toContain('WebFetch');
    expect(args).not.toContain('WebSearch');
    // everything else as before: plan or default mode, MCP and protected folders denied, never always-approve
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--deny', 'MCPTool(*)', 'Read(C:/AgenticOS/data/**)', 'Edit(C:/AgenticOS/data/**)', 'Read(C:/Users/x/.grok/auth.json)']));
    // an agent that did not choose it keeps both (off is absent or stated)
    const { network: _on, ...plain } = on; void _on;
    for (const config of [plain, { ...on, network: 'off' as const }]) expect(grokArgs({ config }, 'C:\\Users\\x')).toEqual(expect.arrayContaining(['--disable-web-search', 'WebFetch', 'WebSearch']));
    const r = recorder(() => ({ decision: 'deny' }));
    const handle = adapter.start(spec(work, { text: 'Please [fetch] the page.', config: on }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().find(c => c.permission === 'fetch').answer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(r.events.some(e => e.kind === 'diagnostic' && /Approved by Lattice Aspect without asking: Fetch .*network is On/.test(e.text))).toBe(true);
    expect(r.policy()).toMatchObject({ runtime: { network: 'on', webTools: 'on', approvals: 'ask' } });
    // network off: the same request is refused without asking anyone, as before
    const off = recorder(() => ({ decision: 'allow-once' }));
    const h2 = adapter.start(spec(work, { text: 'Please [fetch] the page.', config: { ...on, network: 'off' } }), off.sink);
    try { await h2.done; } finally { await h2.close(); }
    expect(off.requests).toEqual([]);
    expect(calls().filter(c => c.permission === 'fetch').pop().answer).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    expect(off.policy()).toMatchObject({ runtime: { network: 'off', webTools: 'switched off and denied' } });
  }, 90_000);

  it('Within scope: Lattice Aspect approves an edit inside its folder itself; a command and an edit outside still reach the person', async () => {
    const { work, adapter, calls } = setup();
    const scoped = { model: 'grok-4.6', policy: 'workspace' as const, access: 'standard' as const, approvals: 'scoped' as const, trustRuntime: true };
    const r = recorder(() => ({ decision: 'deny' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README.', config: scoped }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().find(c => c.permission === 'edit').answer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(r.text()).toContain('Edit README.md was approved.');
    expect(r.policy()).toMatchObject({ runtime: { approvals: 'scoped' } });
    for (const text of ['Please [edit-outside] that file.', 'Please [ask] to run the tests.']) {
      const asked = recorder(() => ({ decision: 'deny' }));
      const h = adapter.start(spec(work, { text, config: scoped }), asked.sink);
      try { await h.done; } finally { await h.close(); }
      expect(asked.requests).toHaveLength(1);
      expect(calls().filter(c => c.permission).pop().answer).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    }
    // Ask, the start: the same edit inside its folder waits for the person
    const ask = recorder(() => ({ decision: 'deny' }));
    const h3 = adapter.start(spec(work, { text: 'Please [edit] the README.', config: { ...scoped, approvals: 'ask' } }), ask.sink);
    try { await h3.done; } finally { await h3.close(); }
    expect(ask.requests).toHaveLength(1);
  }, 90_000);

  it('Trusted: every edit and command it asks about is answered yes by Lattice Aspect, never with an always option', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'deny' }));
    const handle = adapter.start(spec(work, { text: 'Please [ask] to run the tests and [edit-outside] that file.', config: { model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals: 'trusted', trustRuntime: true } }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().filter(c => c.permission).map(c => c.answer.outcome.optionId)).toEqual(['allow-once', 'allow-once']);
    // network Off under Trusted is not recorded as no network: its web tools are off, its commands are not confined
    // (review of 2026-11-10), and the vault and protected folders stay refused
    expect(r.policy()).toMatchObject({ runtime: { approvals: 'trusted', network: 'web tools off; a command it runs is not network-confined', webTools: 'switched off and denied' } });
    const said = r.policy() as { enforcement: string[]; limitations: string[] };
    expect(said.limitations.join(' ')).toMatch(/not confined, network included \(network Off switches off only its web tools\); only the paths its requests name are checked/);
    expect(said.enforcement.join(' ')).toMatch(/notes vault, Lattice Aspect's protected folders or its own sign-in file is refused by Lattice Aspect whatever its approvals/);
    expect(calls()[0].args.some((a: string) => /always-approve|yolo|bypass/i.test(a))).toBe(false);
  }, 90_000);

  // Trusted in every role (2026-11-10, the owner: "Why do we keep limiting Codex?! Why?"), with every tool since 2026-11-12 (the owner:
  // "I want them to have access to ALL OF THERE TOOLS"): a Trusted Review Grok runs as its Edit role does, in its default
  // mode, its edit and command answered yes by Agentic OS; below Trusted a reviewer's are still refused without asking
  it('Trusted in the Review role: it runs in its default mode, and an edit or a command is answered yes as its Edit role\'s is', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { model: 'grok-4.6', policy: 'review', access: 'standard', approvals: 'trusted', trustRuntime: true } }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().filter(c => c.permission).map(c => c.answer.outcome.optionId)).toEqual(['allow-once', 'allow-once']);
    // and no sandbox profile Agentic OS chose (review of the every-tool package, 2026-11-12: it had workspace's)
    expect(r.policy()).toMatchObject({ runtime: { approvals: 'trusted', permissionMode: 'default', sandbox: GROK_TRUSTED_SANDBOX } });
    expect(calls().filter(c => c.args).pop().args).not.toContain('--sandbox');
    expect((r.policy() as { enforcement: string[] }).enforcement.join(' ')).toMatch(/Review, set to Trusted: it runs as its Edit role does/);
  }, 90_000);

  it('below Trusted a Review Grok keeps its plan mode, and an edit or a command is refused without asking anyone', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { model: 'grok-4.6', policy: 'review', access: 'standard', approvals: 'scoped', trustRuntime: true } }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().filter(c => c.permission).map(c => c.answer.outcome.optionId)).toEqual(['reject-once', 'reject-once']);
    expect(r.policy()).toMatchObject({ runtime: { approvals: 'scoped', permissionMode: 'plan' } });
  }, 90_000);

  it('refuses configurations it cannot enforce before anything starts', () => {
    const { work, adapter } = setup();
    expect(() => adapter.start(spec(work, { config: { model: 'x', policy: 'review', access: 'restricted', trustRuntime: true } }), recorder().sink)).toThrow(RuntimeNotStarted);
    // named servers are handed since 2026-11-20 (read and act); a server held to reading is refused, with the reason
    expect(() => adapter.start(spec(work, { config: { model: 'x', policy: 'review', access: 'standard', trustRuntime: true, mcpRead: ['github'] } }), recorder().sink)).toThrow(/can't limit Grok to reading/);
    expect(() => adapter.start(spec(work, { images: ['a.png'] }), recorder().sink)).toThrow(/images/);
    expect(() => adapter.start(spec(work, { config: { model: 'x', policy: 'review', access: 'standard', network: 'ask', trustRuntime: true } }), recorder().sink)).toThrow(/isn't known whether Grok asks/);
  });

  it('lists its models from the CLI and keeps its sign-in file out of reach', async () => {
    const { work, adapter } = setup();
    expect(await adapter.models(work)).toEqual([
      // the row its list marks "(default)" is the one it uses when none is named (2026-11-13: a new agent starts on it)
      { id: 'grok-4.6', label: 'Grok 4.6', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], images: false, cliDefault: true },
      { id: 'grok-code-fast-1', label: 'Grok Code Fast', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], images: false },
    ]);
    expect(parseGrokModels('Available models\n')).toEqual([]);
    expect(grokArgs({ config: { model: '', policy: 'review', trustRuntime: true } }, 'C:\\Users\\x')).toEqual(expect.arrayContaining(['Read(C:/Users/x/.grok/auth.json)']));
  }, 30_000);
});
