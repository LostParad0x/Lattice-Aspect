import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call as httpCall, ownerAct, waitFor } from './helpers.js';
import { QUESTION_ASK, componentsApp as app, fingerprint, questionRecord } from './components-fixture.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { askQuestionShown } from '../agents/managed/components.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { COMPONENT_KEY, COMPONENT_LIMITS, componentPointerOf, type ComponentRecord, type QuestionBody } from '../../shared/components.js';
import type { HostTools } from '../agents/managed/contract.js';
import { TURN_TOOLS_TOKEN_ENV } from '../agents/managed/tools-bridge.js';
import { ASK_QUESTION_ENV, askQuestionBesideOnly } from '../agents/managed/turn-tools.js';
import { VAULT_TOOLS } from '../vault/agent-tools.js';
import type { Backend, ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';

// Interactive components in the service (2026-11-25, docs/COMPONENTS.md): show_question as the app hands it to a turn
// (app.ts turnTools), the record, its pointer event, the snapshot, restart and the journal's trim. The runtime is a stand-in
// whose turn stays open until the test ends it; nothing real is started, no network, every folder the test's own.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
const componentsApp = (opts?: { vault?: boolean }) => app(cleanup, opts);

describe('show_question makes a component, and only through the calling turn', () => {
  it('(1) the tool records one for the calling session and turn; no argument can name another conversation', async () => {
    const f = componentsApp(), s = f.agent(), other = f.agent();
    const call = await f.start(s.id);
    expect(call.spec.hostTools!.specs.map((t) => t.name).at(-1)).toBe('show_question');
    const shown = await f.ask(call, QUESTION_ASK);
    expect(shown.success, shown.text).toBe(true);
    const [c] = f.managed.snapshot(s.id).components!;
    expect(shown.text).toBe(askQuestionShown(c!.id));
    expect(c).toMatchObject({ drawable: true, sessionId: s.id, type: 'question', v: 1, rev: 1, state: 'open', sources: { question: 'agent', options: 'agent', answer: 'person' }, refs: [], interactions: [] });
    expect(c!.drawable && c!.origin).toEqual({ kind: 'agent', sessionId: s.id, actionId: call.spec.actionId, callId: expect.stringMatching(new RegExp(`^${call.spec.actionId}:`)), tool: 'show_question', provider: 'claude', nativeTurnId: call.spec.actionId });
    expect(c!.delivery).toBeUndefined();
    // a session named in the arguments is refused by the tool's strict input, and the service refuses a turn of another
    expect(await f.ask(call, { ...QUESTION_ASK, sessionId: other.id })).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments/) });
    expect(() => f.managed.createComponent({ sessionId: other.id, actionId: call.spec.actionId, callId: 'x', tool: 'show_question', type: 'question', request: QUESTION_ASK })).toThrow(/not one of this conversation's/);
    expect(f.managed.snapshot(other.id).components).toEqual([]);
    expect(f.managed.snapshot(s.id).componentsTotal).toBe(1);
    // an action that is not one of the conversation's is refused the same way
    expect(() => f.managed.createComponent({ sessionId: s.id, actionId: randomUUID(), callId: 'x', tool: 'show_question', type: 'question', request: QUESTION_ASK })).toThrow(/not one of this conversation's/);
    await f.finish(s.id, call);
  }, 60_000);

  it('the pointer event places it in the conversation: one state event, its sourceId carrying the rev, in the turn that asked', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    let changes = 0; const off = f.managed.onChange(() => { changes++; });
    const revision = f.managed.liveRevision(s.id);
    await f.ask(call, QUESTION_ASK);
    expect(changes).toBeGreaterThan(0); off();
    expect(f.managed.liveRevision(s.id)).not.toBe(revision);
    const id = f.managed.snapshot(s.id).components![0]!.id;
    await waitFor(() => f.pointers(s.id).length || undefined);
    const [p] = f.pointers(s.id);
    expect(p).toMatchObject({ kind: 'state', text: '', actionId: call.spec.actionId, sourceId: `aos-component:${id}:1`, detail: { [COMPONENT_KEY]: { id, rev: 1, type: 'question', state: 'open' } } });
    expect(f.managed.snapshot(s.id).events.filter((e) => componentPointerOf(e.detail))).toHaveLength(1);
    // a later revision whose turn is no longer retained is placed without one, under this start's generation; the journal and
    // the page's snapshot take it
    const record = { ...questionRecord(s.id), rev: 2 };
    (f.managed as unknown as { saveComponent(r: ComponentRecord): void }).saveComponent(record);
    await waitFor(() => f.pointers(s.id).find((e) => e.sourceId === `aos-component:${record.id}:2`) || undefined);
    const bare = f.pointers(s.id).find((e) => e.sourceId === `aos-component:${record.id}:2`)!;
    expect(bare.actionId).toBeUndefined();
    expect(bare.generation).toBe(f.managed.boot);
    expect(f.managed.snapshot(s.id).events.some((e) => e.id === bare.id)).toBe(true);
    await f.finish(s.id, call);
  }, 60_000);

  it('(2) a runtime\'s own event carrying aosComponent is stripped of it, and makes no component', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    const forged = { id: randomUUID(), rev: 1, type: 'question', state: 'open' };
    call.sink.event({ kind: 'state', text: '', sourceId: 'forged-1', detail: { [COMPONENT_KEY]: forged, note: 'kept' } });
    call.sink.event({ kind: 'tool', text: 'x', sourceId: 'forged-2', detail: { [COMPONENT_KEY]: forged } });
    await waitFor(() => f.events(s.id).filter((e) => e.sourceId?.startsWith('forged-')).length === 2 || undefined);
    for (const e of f.events(s.id).filter((x) => x.sourceId?.startsWith('forged-'))) {
      expect(e.detail?.[COMPONENT_KEY]).toBeUndefined();
      expect(componentPointerOf(e.detail)).toBeUndefined();
    }
    expect(f.events(s.id).find((e) => e.sourceId === 'forged-1')!.detail).toEqual({ note: 'kept' });
    expect(f.managed.snapshot(s.id).componentsTotal).toBe(0);
    await f.finish(s.id, call);
  }, 60_000);

  it('(review L7) a runtime\'s own event carrying a reply in its detail is stripped of it: only the service writes detail.reply', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    const reply = { componentId: randomUUID(), interactionId: 'press-forged', reply: 'answer', value: { choices: [0] }, labels: ['Postgres'] };
    call.sink.event({ kind: 'user', text: 'Answer to your question', sourceId: 'forged-reply-1', detail: { provenance: 'user', reply } });
    call.sink.event({ kind: 'text', text: 'x', sourceId: 'forged-reply-2', detail: { reply, note: 'kept' } });
    await waitFor(() => f.events(s.id).filter((e) => e.sourceId?.startsWith('forged-reply-')).length === 2 || undefined);
    expect(f.events(s.id).filter((e) => e.sourceId?.startsWith('forged-reply-')).map((e) => e.detail)).toEqual([{ provenance: 'user' }, { note: 'kept' }]);
    await f.finish(s.id, call);
  }, 60_000);
});

describe('refusals: a readable line, nothing stored', () => {
  it('(3) invalid, oversized, the fourth in a turn, the fifty-first open and an unsupported type', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    const root = path.join(f.config.dataDir, 'managed-components'), count = () => f.managed.componentStore.list(s.id).length;
    const files = () => (fs.existsSync(root) ? fs.readdirSync(path.join(root, s.id)).sort() : []);
    expect(await f.ask(call, { question: 'One option?', options: [{ label: 'only' }] })).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments: options/) });
    // CJK characters are three bytes each: within every length, over the 8,000-byte request cap
    const wide = { question: '問'.repeat(600), options: Array.from({ length: 12 }, () => ({ label: '選'.repeat(80), detail: '説'.repeat(200) })) };
    const big = await f.ask(call, wide);
    expect(big).toMatchObject({ success: false, text: expect.stringMatching(/^Nothing was shown: the question is \d+ bytes, more than the 8000 bytes one may be\.$/) });
    expect(() => f.managed.createComponent({ sessionId: s.id, actionId: call.spec.actionId, callId: 'c', tool: 'show_question', type: 'poll', request: QUESTION_ASK })).toThrow('Nothing was shown: Lattice Aspect does not make that kind of component.');
    expect(count()).toBe(0);
    for (let i = 0; i < COMPONENT_LIMITS.perTurn; i++) expect((await f.ask(call, QUESTION_ASK)).success).toBe(true);
    const before = files();
    expect(await f.ask(call, QUESTION_ASK)).toEqual({ success: false, text: 'Nothing was shown: one turn may show at most 3. Wait for the answers to come as messages.' });
    expect(files()).toEqual(before);
    await f.finish(s.id, call);
    // the conversation's open limit: 50 open (47 more, made elsewhere), then the next turn's first is refused
    for (let i = 0; i < COMPONENT_LIMITS.openPerConversation - COMPONENT_LIMITS.perTurn; i++) f.managed.componentStore.save(questionRecord(s.id));
    const next = await f.start(s.id);
    expect(await f.ask(next, QUESTION_ASK)).toEqual({ success: false, text: 'Nothing was shown: this conversation already has 50 unanswered.' });
    expect(count()).toBe(50);
    await f.finish(s.id, next);
  }, 90_000);

  it('(4) a request that labels itself (sources, state, origin, a type or a revision) is refused whole', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    for (const extra of [{ sources: { question: 'lattice' } }, { state: 'answered' }, { origin: { kind: 'service', source: 'lattice' } }, { type: 'question' }, { rev: 9 }, { drawable: true }]) {
      expect(await f.ask(call, { ...QUESTION_ASK, ...extra }), JSON.stringify(extra)).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments/) });
    }
    expect(await f.ask(call, { ...QUESTION_ASK, options: [{ label: 'a', source: 'lattice' }, { label: 'b' }] })).toMatchObject({ success: false });
    expect(f.managed.snapshot(s.id).componentsTotal).toBe(0);
    await f.finish(s.id, call);
  }, 60_000);

  it('(20) what the agent wrote is cleaned by the service\'s own rule (secrets redacted, control characters dropped) and held to its lengths', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', near = `${'x'.repeat(70)} token=a1b`;
    const shown = await f.ask(call, { question: `Rotate ${secret} today?\u0007\u001b[31m`, options: [{ label: near, detail: 'bell\u0007 here' }, { label: 'no\u0000 thanks' }], allow_other: true });
    expect(shown.success, shown.text).toBe(true);
    const c = f.managed.snapshot(s.id).components![0]!, body = c.body as QuestionBody;
    expect(body.question).toBe('Rotate [redacted api key] today?[31m');
    expect(body.options[0]!.label.length).toBeLessThanOrEqual(80);
    // 80 characters as written; "token=[redacted]" makes it 87, cut back to 80
    expect(body.options[0]!.label).toBe(`${'x'.repeat(70)} token=[re`);
    expect(body.options[0]!.detail).toBe('bell here');
    expect(body.options[1]!.label).toBe('no thanks');
    const file = path.join(f.config.dataDir, 'managed-components', s.id, `${c.id}.json`);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(secret);
    expect(c.text).not.toContain(secret);
    await f.finish(s.id, call);
  }, 60_000);
});

describe('a person reviews an app action placed by a real managed-turn tool', () => {
  it('keeps a module proposal in the conversation and refuses a second decision', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    const args = { action: 'disable_module', target: 'issues' };
    const invoke = () => call.spec.hostTools!.call('lattice_app', args, { callId: 'review-module-fixture', nativeTurnId: call.spec.actionId });
    const first = await invoke();
    expect(first.success, first.text).toBe(true);
    expect(await invoke()).toEqual(first);
    const cards = f.managed.snapshot(s.id).components!;
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card).toMatchObject({ type: 'app-action', body: { operation: 'disable_module', targetId: 'issues' } });
    const yes = { rev: card.rev, interactionId: randomUUID(), action: 'approve' };
    await expect(f.managed.actComponent(s.id, card.id, yes, { door: true })).rejects.toThrow();
    const endpoint = '/api/managed/sessions/' + s.id + '/components/' + card.id + '/act';
    expect((await httpCall(f.app, 'POST', endpoint, yes)).status).toBe(403);
    const response = await httpCall(f.app, 'POST', endpoint, yes, ownerAct(f.ctx));
    expect(response.status, JSON.stringify(response.json)).toBe(200);
    const done = f.managed.component(s.id, card.id);
    expect(done.interactions).toEqual([expect.objectContaining({ action: 'approve', status: 'done' })]);
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, 'config.json'), 'utf8')).modules.issues).toBe(false);
    expect(f.ctx.modules.on('issues')).toBe(true);
    await expect(f.managed.actComponent(s.id, card.id, { rev: done.rev, interactionId: randomUUID(), action: 'decline' })).rejects.toThrow();
    await f.finish(s.id, call);
  }, 60_000);
});

describe('persistence', () => {
  it('(6) an unanswered component survives a restart: a second service over the same data folder lists it as it was', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    await f.ask(call, QUESTION_ASK);
    const was = f.managed.snapshot(s.id).components![0]!;
    await waitFor(() => f.pointers(s.id).length || undefined);
    await f.finish(s.id, call);
    await f.managed.shutdown();
    const restarted = new ManagedSessions({ ...(f.deps as unknown as ConstructorParameters<typeof ManagedSessions>[0]), operations: new OrchestrationStore(f.config.dataDir) });
    cleanup.push(() => restarted.shutdown());
    const snap = restarted.snapshot(s.id);
    expect(snap.components).toEqual([was]);
    expect(snap.componentsTotal).toBe(1);
    expect(f.pointers(s.id, snap.events)).toHaveLength(1);
  }, 60_000);

  it('(8) trimming the journal past the pointer event loses no record: the snapshot still lists it', async () => {
    const f = componentsApp(), s = f.agent(), call = await f.start(s.id);
    await f.ask(call, QUESTION_ASK);
    await waitFor(() => f.pointers(s.id).length || undefined);
    await f.finish(s.id, call);
    await f.flushed();
    const store = f.ctx.orchestration.store, history = store.managedHistory, seq = f.pointers(s.id)[0]!.seq;
    // the store's own retain and trim (managed-history.ts retain): more than the retained window appended after it
    for (let i = 0; i < 31; i++) {
      const at = new Date().toISOString(), events = Array.from({ length: 100 }, (_, k) => ({ seq: history.nextSeq + k, id: `filler:${history.nextSeq + k}`, sessionId: s.id, generation: 'filler', kind: 'diagnostic' as const, observedAt: at, text: 'filler' }));
      store.appendManagedEvents(events);
    }
    expect(f.pointers(s.id)).toEqual([]);
    expect(history.cursors[s.id]!.trimmedThrough).toBeGreaterThanOrEqual(seq);
    const snap = f.managed.snapshot(s.id);
    expect(snap.components).toHaveLength(1);
    expect(snap.components![0]).toMatchObject({ state: 'open', drawable: true });
  }, 90_000);

  it('(5) through the service: an unknown type or a newer schema is shown as its text and its file stays as it was', async () => {
    const f = componentsApp(), s = f.agent(), folder = path.join(f.config.dataDir, 'managed-components', s.id);
    fs.mkdirSync(folder, { recursive: true });
    const poll = { ...questionRecord(s.id), type: 'poll', body: { x: 1 }, text: 'A poll of a newer build.' }, file = path.join(folder, `${poll.id}.json`);
    fs.writeFileSync(file, JSON.stringify(poll));
    const before = fingerprint(file);
    const view = f.managed.component(s.id, poll.id);
    expect(view).toMatchObject({ drawable: false, type: 'poll', text: 'A poll of a newer build.', body: null });
    expect(f.managed.snapshot(s.id).components).toEqual([view]);
    expect(fingerprint(file)).toBe(before);
  });

  it('the list pages newest first, 50 at a time, by the id of the last one shown; another conversation\'s is not found', async () => {
    const f = componentsApp(), s = f.agent(), other = f.agent();
    const made: ComponentRecord[] = [];
    for (let i = 0; i < 55; i++) { const r = questionRecord(s.id, { createdAt: new Date(Date.UTC(2026, 10, 25, 10, 0, i)).toISOString() }); f.managed.componentStore.save(r); made.push(r); }
    const first = f.managed.components(s.id);
    expect(first.total).toBe(55);
    expect(first.components.map((c) => c.id)).toEqual(made.slice(5).reverse().map((r) => r.id));
    const second = f.managed.components(s.id, first.next);
    expect(second.components.map((c) => c.id)).toEqual(made.slice(0, 5).reverse().map((r) => r.id));
    expect(second.next).toBeUndefined();
    expect(() => f.managed.components(s.id, randomUUID())).toThrow(/Unknown component cursor/);
    expect(() => f.managed.component(other.id, made[0]!.id)).toThrow('Component not found.');
    // the snapshot: every open one and the newest 20 others, oldest first (review L5)
    for (let i = 0; i < 70; i++) f.managed.componentStore.save(questionRecord(s.id, { state: 'withdrawn', createdAt: new Date(Date.UTC(2026, 10, 25, 11, 0, i)).toISOString() }));
    const snap = f.managed.snapshot(s.id);
    expect(snap.componentsTotal).toBe(125);
    expect(snap.components).toHaveLength(55 + 20);
    expect(snap.components!.map((c) => c.createdAt)).toEqual([...snap.components!.map((c) => c.createdAt)].sort());
  });

  it('(review L5) a reply\'s message is looked up once, found or not, and a send under its key replaces a miss', async () => {
    const f = componentsApp(), s = f.agent(), history = f.ctx.orchestration.store.managedHistory;
    const base = questionRecord(s.id), it_ = { id: 'press-cache1', kind: 'reply' as const, reply: 'answer', by: 'person' as const, at: base.createdAt, value: { choices: [1] }, text: 'Answer to your question "Which database should the service use?": SQLite\n[question x answered: options 2]', status: 'recorded' as const, actionKey: `component:${base.id}:press-cache1` };
    f.managed.componentStore.save({ ...base, rev: 2, state: 'answered', interactions: [it_] });
    const looked: string[] = [], read = history.action.bind(history);
    history.action = (key: string) => { looked.push(key); return read(key); };
    expect(f.managed.snapshot(s.id).components![0]!.delivery).toEqual({ state: 'recorded' });
    expect(f.managed.snapshot(s.id).components![0]!.delivery).toEqual({ state: 'recorded' });
    expect(looked.filter((k) => k === it_.actionKey)).toHaveLength(1);
    await f.managed.send(s.id, { idempotencyKey: it_.actionKey, text: it_.text }, { answer: 'recorded', reply: { componentId: base.id, interactionId: it_.id, reply: 'answer', value: it_.value, labels: ['SQLite'] } });
    expect(['queued', 'submitted', 'acknowledged']).toContain(f.managed.snapshot(s.id).components![0]!.delivery?.state);
    history.action = read;
    await waitFor(() => (f.turns.calls.length ? true : undefined));
    await f.finish(s.id, f.turns.calls.at(-1)!);
  }, 60_000);
});

describe('who is handed show_question (every ordinary turn since 2026-11-25; review M3: never a resumed Codex thread\'s bridge by itself)', () => {
  it('an agent without a vault receives the workspace catalog and question on both native and bridged turns', async () => {
    const f = componentsApp({ vault: false });
    const c = f.agent('claude'), native = await f.start(c.id);
    expect(native.spec.hostTools!.specs.map((t) => t.name)).toEqual(['lattice_app', 'show_question']);
    expect(native.spec.toolBridge).toBeUndefined();
    await f.finish(c.id, native);
    const g = f.agent('grok'), bridged = await f.start(g.id);
    expect(bridged.spec.toolBridge).toBeDefined();
    expect(f.ctx.turnTools.resolve(bridged.spec.toolBridge!.env[TURN_TOOLS_TOKEN_ENV])!.turn!.tools.specs.map((t) => t.name)).toEqual(['lattice_app', 'show_question']);
    await f.finish(g.id, bridged);
  }, 60_000);

  it('beside one other tool it comes last, on the turn\'s own list and through a bridge runtime\'s bridge', async () => {
    const f = componentsApp();
    const s = f.agent(), turn = await f.start(s.id);
    expect(turn.spec.hostTools!.specs.map((t) => t.name)).toEqual([...VAULT_TOOLS, 'lattice_app', 'show_question']);
    await f.finish(s.id, turn);
    const g = f.agent('grok'), bridged = await f.start(g.id);
    expect(bridged.spec.toolBridge).toBeDefined();
    expect(f.ctx.turnTools.resolve(bridged.spec.toolBridge!.env[TURN_TOOLS_TOKEN_ENV])!.turn!.tools.specs.map((t) => t.name).at(-1)).toBe('show_question');
    await f.finish(g.id, bridged);
  }, 60_000);

  it('a Codex thread started without it starts no bridge for it alone; it rides the bridge when another missing tool starts it', async () => {
    const f = componentsApp(), s = f.agent('codex');
    await f.finish(s.id, await f.start(s.id));
    // as a thread started before this build: its recorded dynamic tools are the vault's, without show_question
    const live = f.managed.get(s.id); live.binding.hostTools = ['vault_list', 'vault_read', 'vault_search', 'lattice_app'];
    const resumed = await f.start(s.id);
    expect(resumed.spec.hostTools!.specs.map((t) => t.name)).toContain('show_question');
    expect(resumed.spec.toolBridge).toBeUndefined();
    await f.finish(s.id, resumed);
    // a thread that lacks another of the app's tools too: the bridge starts for that one, and show_question goes with it
    live.binding.hostTools = ['vault_list', 'vault_read', 'lattice_app'];
    const lacking = await f.start(s.id);
    expect(lacking.spec.toolBridge).toBeDefined();
    expect(f.ctx.turnTools.resolve(lacking.spec.toolBridge!.env[TURN_TOOLS_TOKEN_ENV])!.turn!.tools.specs.map((t) => t.name)).toEqual(['vault_search', 'show_question']);
    await f.finish(s.id, lacking);
  }, 60_000);

  it('(2026-11-26) a turn woken by a Watcher outside source is not handed show_question: no question or plan review leaves the room from it', () => {
    const f = componentsApp(), s = f.agent();
    const teams = f.ctx.rooms.teams as unknown as { outsideWoken(a?: { key: string }): boolean };
    const real = teams.outsideWoken.bind(teams);
    teams.outsideWoken = (a) => a?.key === 'room:r1:outside-delivery' || real(a);
    try {
      const turnTools = f.deps.hostTools as (s: ManagedSession, a: Pick<ManagedAction, 'id' | 'key'>) => HostTools | undefined;
      const names = (key: string) => turnTools(s, { id: randomUUID(), key })?.specs.map((t) => t.name) ?? [];
      expect(names('room:r1:ordinary-delivery')).toEqual([...VAULT_TOOLS, 'lattice_app', 'show_question']);
      expect(names('room:r1:outside-delivery')).toEqual([...VAULT_TOOLS]);
    } finally { teams.outsideWoken = real; }
    // with no other tool of the app's, an outside-woken turn is handed none at all
    const bare = componentsApp({ vault: false }), t = bare.agent(), bareTeams = bare.ctx.rooms.teams as unknown as { outsideWoken(a?: { key: string }): boolean };
    bareTeams.outsideWoken = (a) => a?.key === 'room:r1:outside-delivery';
    expect((bare.deps.hostTools as (s: ManagedSession, a: Pick<ManagedAction, 'id' | 'key'>) => HostTools | undefined)(t, { id: randomUUID(), key: 'room:r1:outside-delivery' })).toBeUndefined();
  });

  it('the way back: AGENTIC_OS_ASK_QUESTION=beside hands it only beside another of the app\'s tools; any other value is the default', async () => {
    const before = process.env[ASK_QUESTION_ENV];
    cleanup.push(() => { if (before === undefined) delete process.env[ASK_QUESTION_ENV]; else process.env[ASK_QUESTION_ENV] = before; });
    const f = componentsApp({ vault: false });
    for (const value of ['', 'always', 'BESIDE']) {
      process.env[ASK_QUESTION_ENV] = value;
      const s = f.agent('claude'), turn = await f.start(s.id);
      expect(turn.spec.hostTools?.specs.map((t) => t.name), value).toEqual(['lattice_app', 'show_question']);
      await f.finish(s.id, turn);
    }
    process.env[ASK_QUESTION_ENV] = 'beside';
    // The workspace catalog is an ordinary tool, so the question now travels beside it even without a vault.
    for (const provider of ['claude', 'grok'] as const) {
      const s = f.agent(provider), turn = await f.start(s.id);
      const specs = provider === 'grok'
        ? f.ctx.turnTools.resolve(turn.spec.toolBridge!.env[TURN_TOOLS_TOKEN_ENV])!.turn!.tools.specs
        : turn.spec.hostTools!.specs;
      expect(specs.map(t => t.name), provider).toEqual(['lattice_app', 'show_question']);
      expect(!!turn.spec.toolBridge, provider).toBe(provider === 'grok');
      await f.finish(s.id, turn);
    }
    // beside another tool it still comes last
    const v = componentsApp(), withVault = v.agent(), turn = await v.start(withVault.id);
    expect(turn.spec.hostTools!.specs.map((t) => t.name)).toEqual([...VAULT_TOOLS, 'lattice_app', 'show_question']);
    await v.finish(withVault.id, turn);
    expect(askQuestionBesideOnly({ [ASK_QUESTION_ENV]: 'beside' })).toBe(true);
    expect(askQuestionBesideOnly({ [ASK_QUESTION_ENV]: 'always' })).toBe(false);
    expect(askQuestionBesideOnly({})).toBe(false);
  }, 60_000);

  it('a resumed Codex thread that lacks only show_question starts no bridge for it, with the switch or without it; a new thread has it as a dynamic tool', async () => {
    const before = process.env[ASK_QUESTION_ENV];
    cleanup.push(() => { if (before === undefined) delete process.env[ASK_QUESTION_ENV]; else process.env[ASK_QUESTION_ENV] = before; });
    delete process.env[ASK_QUESTION_ENV];
    const f = componentsApp({ vault: false }), x = f.agent('codex');
    const fresh = await f.start(x.id);
    expect(fresh.spec.hostTools!.specs.map((t) => t.name)).toEqual(['lattice_app', 'show_question']);
    expect(fresh.spec.toolBridge).toBeUndefined();
    await f.finish(x.id, fresh);
    // a native thread with the workspace catalog but without show_question
    f.managed.get(x.id).binding.hostTools = ['lattice_app'];
    for (const value of [undefined, 'always', 'beside']) {
      if (value === undefined) delete process.env[ASK_QUESTION_ENV]; else process.env[ASK_QUESTION_ENV] = value;
      const resumed = await f.start(x.id);
      expect(resumed.spec.toolBridge, String(value)).toBeUndefined();
      expect(fs.existsSync(path.join(f.config.dataDir, 'managed-bridge', x.id)), String(value)).toBe(false);
      await f.finish(x.id, resumed);
    }
  }, 60_000);

  it('every runtime, in every role and at every permission level, last in its list; asking changes nothing on the PC', () => {
    const f = componentsApp(), base = f.agent();
    const turnTools = (f.deps as { hostTools: (s: ManagedSession, a: ManagedAction) => HostTools | undefined }).hostTools;
    const runtimes: Array<[Backend, Partial<ManagedConfig>]> = [['claude', {}], ['codex', {}], ['antigravity', { access: 'standard' }], ['antigravity', { access: 'restricted' }], ['grok', {}], ['cursor', {}], ['opencode', {}], ['local', {}], ['local', { localRuntime: 'hermes' }]];
    let checked = 0;
    for (const [provider, extra] of runtimes) for (const role of ['review', 'edit', 'test', 'coordinate'] as const) for (const approvals of ['ask', 'scoped', 'trusted'] as const) {
      const s: ManagedSession = { ...base, id: randomUUID().replace(/-/g, ''), provider, config: { model: 'm', trustRuntime: true, role, policy: role === 'edit' || role === 'test' ? 'workspace' : 'review', approvals, network: 'off', ...extra } };
      const names = turnTools(s, { id: randomUUID() } as ManagedAction)?.specs.map((t) => t.name) ?? [];
      expect(names.at(-1), `${provider} ${JSON.stringify(extra)} ${role} ${approvals}`).toBe('show_question');
      checked++;
    }
    expect(checked).toBe(runtimes.length * 12);
  });
});
