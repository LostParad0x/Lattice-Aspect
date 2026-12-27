import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as processOwnership from '../agents/managed/owned-process.js';
import { loadReadOnlySqlite } from '../agents/native-worktree.js';
import { fakeShim, call, ownerAct } from '../__tests__/helpers.js';
import { componentsApp } from '../__tests__/components-fixture.js';

const ID = '293c70b5-fc6d-4b14-a0db-1b07c4990f3c';
const TEXT = 'Exact text\nand second line.';
const standIn = fs.readFileSync(new URL('../__tests__/fixtures/fake-native-cli.cjs', import.meta.url), 'utf8');

async function fixture(provider: 'grok' | 'antigravity', opts: {
  origin?: 'desktop' | 'unknown' | 'interactive' | 'acp';
  delivery?: 'failed' | 'held' | 'warning' | 'mismatch' | 'unknown-shape' | 'wrong-id' | 'missing-result' | 'exit-failed' | 'rewritten' | 'old-receipt';
} = {}) {
  const cleanup: Array<() => unknown> = [];
  const f = componentsApp(cleanup, { vault: false });
  const cwd = path.join(f.root, 'outside');
  const root = provider === 'grok' ? path.join(f.root, 'grok', 'sessions') : path.join(f.root, opts.origin === 'desktop' ? 'antigravity' : 'antigravity-cli');
  const registry = path.join(path.dirname(root), 'active_sessions.json');
  const transcript = provider === 'grok' ? path.join(root, encodeURIComponent(cwd), ID, 'chat_history.jsonl')
    : path.join(root, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl');
  const log = path.join(f.root, 'provider-call.json');
  const old = new Date(Date.now() - 60_000);
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify(provider === 'grok' ? { type: 'user', content: 'Seed' } : { type: 'USER_INPUT', content: 'Seed' }) + '\n');
  fs.utimesSync(transcript, old, old);
  if (provider === 'grok') {
    const summary = path.join(path.dirname(transcript), 'summary.json');
    const provenance = opts.origin === 'interactive' || opts.origin === 'acp'
      ? { last_turn_summary: 'Seed answered', last_turn_summary_prompt_id: '6d09a50f-bc53-4b76-a44c-da57cebb1c6e' }
      : { session_kind: opts.origin ? 'unknown' : 'headless' };
    fs.writeFileSync(summary, JSON.stringify({ info: { id: ID, cwd }, updated_at: old.toISOString(), ...provenance }));
    fs.utimesSync(summary, old, old);
    if (opts.origin === 'interactive') fs.writeFileSync(registry, JSON.stringify([{ session_id: ID, cwd, pid: process.pid, opened_at: old.toISOString() }]));
  } else {
    const sqlite = loadReadOnlySqlite()!;
    const db = new sqlite.DatabaseSync(path.join(root, 'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries (conversation_id text, last_modified_time text, workspace_uris text, app_data_dir text, status text)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(ID, old.toISOString(),
      JSON.stringify([new URL('file:///' + cwd.replaceAll('\\', '/')).href]), opts.origin === 'unknown' ? '' : opts.origin === 'desktop' ? 'antigravity' : 'antigravity-cli',
      'CASCADE_RUN_STATUS_IDLE');
    db.close();
  }
  Object.assign(f.ctx.agents.dirs, { grokSessions: provider === 'grok' ? root : undefined, antigravity: provider === 'antigravity' ? [root] : undefined });
  const inputFixture = JSON.stringify({ log, transcript, delivery: opts.delivery });
  const bin = fakeShim(path.join(f.root, 'bin'), provider, 'const fixture = ' + inputFixture + ';\n' + standIn);
  if (provider === 'grok') f.config.providers.grokBinary = bin;
  else f.config.providers.antigravityBinary = bin;
  const agent = f.agent(), turn = await f.start(agent.id);
  if (opts.origin === 'interactive') {
    const previous = opts.delivery === 'old-receipt' ? '[Agent ' + agent.title + ' (claude), via Lattice Aspect]\n\n' + TEXT : 'Seed';
    fs.writeFileSync(transcript, [
      { type: 'system', content: 'Previous system context '.repeat(100) },
      { type: 'user', content: previous, prompt_index: 0 },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    fs.utimesSync(transcript, old, old);
  }
  const key = provider + ':' + ID, owner = ownerAct(f.ctx);
  const act = (id: string) => '/api/managed/sessions/' + agent.id + '/components/' + id + '/act';
  let serial = 0;
  const tool = (action: string, target?: string, value?: string) => turn.spec.hostTools!.call('lattice_app', { action, target, value }, { callId: 'cli-delivery-' + (++serial) });
  const ask = await tool('request_conversation_access', 'Native fixture');
  expect(ask.success, ask.text).toBe(true);
  const grant = ask.text.split(' ')[2]!;
  const selected = await call(f.app, 'POST', '/api/conversation-access/select', { sessionId: agent.id, componentId: grant, rev: 1, target: key }, owner);
  expect(selected.status).toBe(200);
  const granted = await call(f.app, 'POST', act(grant), { action: 'approve', rev: selected.json.rev, interactionId: 'native-cli-grant' }, owner);
  expect(granted.json.interactions.at(-1).status).toBe('done');
  return { ...f, agent, turn, cwd, transcript, log, key, registry,
    ownerSend: () => call(f.app, 'POST', `/api/agents/${provider}/${ID}/messages`, { mode: 'continue', permission: 'read-only', confirmed: true, text: TEXT }, owner),
    propose: (text = TEXT) => tool('send_message', key, text),
    approve: (id: string) => call(f.app, 'POST', act(id), { action: 'approve', rev: 1, interactionId: 'native-cli-approval' }, owner),
    async close() { await f.finish(agent.id, turn); for (const close of cleanup.reverse()) await close(); },
  };
}

it('delivers approved text to the bound Grok ID and verifies the record', async () => {
  const f = await fixture('grok');
  try {
    const request = await f.propose();
    expect(request.success, request.text).toBe(true);
    const id = request.text.split(' ')[2]!;
    expect(f.managed.component(f.agent.id, id).body).toMatchObject({ targetId: f.key, value: TEXT,
      detail: expect.stringMatching(/reopen the conversation before continuing.*may miss a reply that has gone quiet/) });
    expect(fs.existsSync(f.log)).toBe(false);
    const response = await f.approve(id);
    expect(response.json.interactions.at(-1)).toMatchObject({ status: 'done', outcome: { result: expect.stringContaining('Delivered') } });
    const recorded = JSON.parse(fs.readFileSync(f.log, 'utf8'));
    const exact = '[Agent ' + f.agent.title + ' (claude), via Lattice Aspect]\n\n' + TEXT;
    expect(recorded).toMatchObject({ id: ID, cwd: f.cwd, text: exact });
    expect(recorded.args.join(' ')).not.toMatch(/always.approve|skip.permissions|add.dir/);
    expect(recorded.args).not.toContain(exact);
    expect(fs.existsSync(recorded.args[recorded.args.indexOf('--prompt-file') + 1])).toBe(false);
    const finished = f.ctx.agents.getTurn(response.json.interactions.at(-1).outcome.turnId);
    expect(finished).toMatchObject({ state: 'done', targetSessionId: ID });
    expect(finished?.resultText).toBeUndefined();
    expect(await f.approve(id)).toEqual(response);
  } finally { await f.close(); }
});

it.each(['recent', 'working', 'replaced'] as const)('refuses Grok when the reviewed conversation is %s', async problem => {
  const f = await fixture('grok');
  const runner = f.ctx.providers.runner;
  const original = runner.runningFor.bind(runner);
  const running = vi.spyOn(runner, 'runningFor');
  try {
    const request = await f.propose();
    expect(request.success, request.text).toBe(true);
    if (problem === 'recent') fs.utimesSync(f.transcript, new Date(), new Date());
    if (problem === 'working') running.mockImplementation((provider, id) =>
      provider === 'grok' && id === ID ? { id: 'existing-turn', state: 'running' } as NonNullable<ReturnType<typeof original>> : original(provider, id));
    if (problem === 'replaced') {
      fs.renameSync(f.transcript, f.transcript + '.backup');
      fs.copyFileSync(f.transcript + '.backup', f.transcript);
    }
    const response = await f.approve(request.text.split(' ')[2]!);
    if (problem === 'replaced') expect(response.json.code).toBe('STALE');
    else expect(response.json.interactions.at(-1)).toMatchObject({ status: 'refused', reason: expect.stringContaining('Try again when it is idle') });
    expect(fs.existsSync(f.log)).toBe(false);
  } finally { running.mockRestore(); await f.close(); }
});

it.each(['failed', 'held'] as const)('reports a %s CLI delivery without calling it delivered', async delivery => {
  const f = await fixture('grok', { delivery });
  try {
    const proposal = await f.propose();
    expect(proposal.success, proposal.text).toBe(true);
    const response = await f.approve(proposal.text.split(' ')[2]!);
    expect(response.json.interactions.at(-1)).toMatchObject({ status: 'refused',
      reason: expect.stringContaining(delivery === 'failed' ? 'Provider rejected the turn' : 'Delivery held pending confirmation') });
  } finally { await f.close(); }
});

it.each([
  { provider: 'antigravity', origin: 'desktop' }, { provider: 'antigravity', origin: 'unknown' }, { provider: 'grok', origin: 'unknown' }, { provider: 'grok', origin: 'acp' },
] as const)('refuses a proposal for $provider with $origin origin', async ({ provider, origin }) => {
  const f = await fixture(provider, { origin });
  try {
    expect(await f.propose()).toMatchObject({ success: false, text: expect.stringContaining(origin === 'desktop' ? 'copies its history' : 'CLI origin could not be verified') });
    expect(fs.existsSync(f.log)).toBe(false);
  } finally { await f.close(); }
});

it.each(['rewritten', 'old-receipt'] as const)('checks a new indexed user record after an interactive Grok %s', async delivery => {
  const f = await fixture('grok', { origin: 'interactive', delivery });
  try {
    const before = fs.statSync(f.transcript).size;
    const proposal = await f.propose();
    expect(proposal.success, proposal.text).toBe(true);
    const id = proposal.text.split(' ')[2]!;
    const reviewed = f.managed.component(f.agent.id, id).body;
    expect(reviewed).toMatchObject({ detail: expect.stringContaining('Grok CLI conversation in Plan mode') });
    expect(reviewed).toMatchObject({ detail: expect.stringContaining('reopen the conversation before continuing') });
    const response = await f.approve(id);
    expect(fs.statSync(f.transcript).size).toBeLessThan(before);
    if (delivery === 'rewritten') expect(response.json.interactions.at(-1).outcome.result).toContain('reopen the conversation before continuing');
    expect(response.json.interactions.at(-1)).toMatchObject(delivery === 'rewritten'
      ? { status: 'done', outcome: { result: expect.stringContaining('Delivered') } }
      : { status: 'refused', reason: expect.stringContaining('Delivery held pending confirmation') });
  } finally { await f.close(); }
});

it('keeps a Grok session with a managed binding out of the native send route', async () => {
  const f = await fixture('grok', { origin: 'interactive' });
  const target = f.managed.create({ provider: 'grok', idempotencyKey: 'grok-managed-binding', config: { model: 'grok-4.6', policy: 'review', trustRuntime: true } });
  const all = f.managed.all.bind(f.managed);
  const managed = vi.spyOn(f.managed, 'all').mockImplementation(() => all().map(session => session.id === target.id
    ? { ...session, binding: { ...session.binding, nativeId: ID } } : session));
  try {
    expect(await f.propose()).toMatchObject({ success: false, text: expect.stringContaining('Use a listed conversation ID') });
    expect(fs.existsSync(f.log)).toBe(false);
  } finally { managed.mockRestore(); await f.close(); }
});

it('rechecks the open Grok terminal before executing the send card', async () => {
  const f = await fixture('grok', { origin: 'interactive' });
  try {
    const proposal = await f.propose();
    expect(proposal.success, proposal.text).toBe(true);
    fs.writeFileSync(f.registry, '[]');
    const response = await f.approve(proposal.text.split(' ')[2]!);
    expect(response.json.interactions?.at(-1)?.status ?? response.json.code).toMatch(/refused|FORBIDDEN|STALE|UNAVAILABLE/);
    expect(fs.existsSync(f.log)).toBe(false);
  } finally { await f.close(); }
});

it.each([undefined, 'warning'] as const)('delivers a matching Antigravity receipt with warning scenario %s', async delivery => {
  const f = await fixture('antigravity', { delivery });
  try {
    expect(await f.ownerSend()).toMatchObject({ status: 400, json: { error: expect.stringContaining('Use an agent’s message review card') } });
    const request = await f.propose();
    expect(request.success, request.text).toBe(true);
    const id = request.text.split(' ')[2]!;
    expect(f.managed.component(f.agent.id, id).body).toMatchObject({ targetId: f.key, value: TEXT, detail: expect.stringContaining('reopening or reloading') });
    expect(fs.existsSync(f.log)).toBe(false);
    const response = await f.approve(id);
    const result = response.json.interactions.at(-1);
    expect(result).toMatchObject({ status: 'done', outcome: { result: expect.stringContaining('Delivered') } });
    if (delivery === 'warning') expect(result.outcome.result).toContain('warning: --mode plan has no effect while slash command expansion is disabled.');
    const sent = JSON.parse(fs.readFileSync(f.log, 'utf8'));
    expect(sent).toMatchObject({ id: ID, cwd: f.cwd, text: '[Agent ' + f.agent.title + ' (claude), via Lattice Aspect]\n\n' + TEXT });
    expect(sent.args).toEqual([`--conversation=${ID}`, '--sandbox', '--settings={"toolPermission":"strict"}', '--disable-slash-commands',
      '--input-format=stream-json', '--output-format=stream-json', '--print-timeout=110s']);
  } finally { await f.close(); }
});

it.each([
  ['mismatch', 'Delivery held pending confirmation'], ['unknown-shape', 'Delivery held pending confirmation'],
  ['missing-result', 'without confirming the turn result'], ['wrong-id', 'opened a different conversation ID'],
  ['failed', 'Delivery failed. Provider rejected the turn'], ['exit-failed', 'did not confirm a successful turn (exit 7)'],
] as const)('reports %s without confirming Antigravity delivery', async (delivery, reason) => {
  const f = await fixture('antigravity', { delivery });
  try {
    const request = await f.propose(TEXT.replace('\n', '\r\n'));
    expect(request.success, request.text).toBe(true);
    const response = await f.approve(request.text.split(' ')[2]!);
    expect(response.json.interactions.at(-1)).toMatchObject({ status: 'refused', reason: expect.stringContaining(reason) });
  } finally { await f.close(); }
});

it('settles the review even when owned CLI process cleanup rejects', async () => {
  const f = await fixture('antigravity');
  const own = processOwnership.ownedProcess;
  const owner = vi.spyOn(processOwnership, 'ownedProcess');
  try {
    const request = await f.propose();
    expect(request.success, request.text).toBe(true);
    owner.mockImplementationOnce((...args) => {
      const handle = own(...args);
      return { ...handle, exited: handle.exited.then(() => { throw new Error('Stand-in cleanup error'); }) };
    });
    const response = await f.approve(request.text.split(' ')[2]!);
    expect(response.json.interactions.at(-1)).toMatchObject({ status: 'done', outcome: { result: expect.stringContaining('Delivered') } });
  } finally { owner.mockRestore(); await f.close(); }
});
