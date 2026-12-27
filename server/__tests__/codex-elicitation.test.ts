import { describe, expect, it } from 'vitest';
import { ELICITATION_METHOD, elicitationAnswer, elicitationRefusal, planElicitation, type ElicitationPlan } from '../agents/managed/codex-elicitation.js';

/** The pinned 0.160.0 shape: threadId, nullable turnId, serverName, a mode, and no itemId. */
const base = { threadId: 'thread-1', turnId: null, serverName: 'tracker' };
const allowed = (name: string) => name === 'tracker';
const ask = (p: unknown): Extract<ElicitationPlan, { kind: 'ask' }> => { const plan = planElicitation(p, allowed); if (plan.kind !== 'ask') throw new Error(`refused: ${plan.reason}`); return plan; };
const form = (properties: Record<string, unknown>, required: string[] = []) => ({ ...base, mode: 'form', _meta: null, message: 'Fill this in', requestedSchema: { type: 'object', properties, required } });

describe('Codex MCP elicitation', () => {
  it('names the method the 0.160.0 schema sends', () => expect(ELICITATION_METHOD).toBe('mcpServer/elicitation/request'));

  it('declines a server not named for this agent, without showing it', () => {
    const plan = planElicitation({ ...form({ a: { type: 'string' } }), serverName: 'stranger' }, allowed);
    expect(plan).toMatchObject({ kind: 'refuse', action: 'decline' });
    expect(plan.kind === 'refuse' && plan.reason).toMatch(/stranger is not named/);
  });

  it('cancels a request with no usable server name', () => {
    expect(planElicitation({ ...base, serverName: '../evil', mode: 'form' }, () => true)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation({ ...base, serverName: undefined, mode: 'form' }, () => true)).toMatchObject({ kind: 'refuse', action: 'cancel' });
  });

  it('turns a tool-call approval into allow, deny or cancel, shows what would run, and never persists', () => {
    const plan = ask({ ...base, mode: 'form', message: 'Allow the tracker to run js?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_title: 'js', tool_params: { code: 'await sky.list_windows()' } } });
    expect(plan).toMatchObject({ shape: 'approval', decisions: ['allow-once', 'deny', 'cancel'], questions: [] });
    expect(plan.title).toContain('js');
    expect(plan.detail).toContain('sky.list_windows');
    expect(elicitationAnswer(plan, { decision: 'allow-once' })).toEqual({ action: 'accept', content: {}, _meta: null });
    expect(elicitationAnswer(plan, { decision: 'deny' })).toEqual(elicitationRefusal('decline'));
    expect(elicitationAnswer(plan, { decision: 'cancel' })).toEqual(elicitationRefusal('cancel'));
    expect(() => elicitationAnswer(plan, { decision: 'allow-agent' })).toThrow(/does not offer/);
  });

  it('truncates very long tool input in what it shows', () => {
    const plan = ask({ ...base, mode: 'form', message: 'm', requestedSchema: { type: 'object', properties: {} }, _meta: { tool_params: { code: 'x'.repeat(20000) } } });
    expect(plan.detail.length).toBeLessThan(5000);
  });

  it('maps a form to questions and coerces answers to the schema types', () => {
    const plan = ask(form({ title: { type: 'string', title: 'Title', minLength: 2 }, count: { type: 'integer', minimum: 1, maximum: 5 }, urgent: { type: 'boolean' }, level: { type: 'string', oneOf: [{ const: 'p1', title: 'High' }, { const: 'p2', title: 'Low' }] }, tags: { type: 'array', items: { enum: ['a', 'b'] }, maxItems: 2 }, note: { type: 'string' } }, ['title', 'count', 'urgent', 'level']));
    expect(plan.shape).toBe('form');
    expect(plan.decisions).toEqual(['answer', 'deny', 'cancel']);
    expect(plan.questions.find(q => q.id === 'level')?.options).toEqual(['High', 'Low']);
    expect(plan.questions.find(q => q.id === 'tags')?.multiple).toBe(true);
    expect(plan.questions.find(q => q.id === 'note')?.optional).toBe(true);
    expect(plan.questions.find(q => q.id === 'title')?.optional).toBeUndefined();
    expect(elicitationAnswer(plan, { decision: 'answer', answers: { title: ['Hello'], count: ['3'], urgent: ['Yes'], level: ['High'], tags: ['a, b'] } })).toEqual({ action: 'accept', content: { title: 'Hello', count: 3, urgent: true, level: 'p1', tags: ['a', 'b'] }, _meta: null });
  });

  it('refuses an answer that does not fit, before anything is sent', () => {
    const plan = ask(form({ count: { type: 'integer', minimum: 1, maximum: 5 }, level: { type: 'string', enum: ['x', 'y'] }, when: { type: 'string', format: 'date' } }, ['count']));
    expect(() => elicitationAnswer(plan, { decision: 'answer', answers: {} })).toThrow(/required/);
    expect(() => elicitationAnswer(plan, { decision: 'answer', answers: { count: ['9'] } })).toThrow(/out of range/);
    expect(() => elicitationAnswer(plan, { decision: 'answer', answers: { count: ['1.5'] } })).toThrow(/whole number/);
    expect(() => elicitationAnswer(plan, { decision: 'answer', answers: { count: ['2'], level: ['z'] } })).toThrow(/listed options/);
    expect(() => elicitationAnswer(plan, { decision: 'answer', answers: { count: ['2'], when: ['soon'] } })).toThrow(/YYYY-MM-DD/);
    expect(elicitationAnswer(plan, { decision: 'answer', answers: { count: ['2'] } }).content).toEqual({ count: 2 });
  });

  it('declines a form that asks for a secret, by name, title, description or format', () => {
    for (const properties of [{ password: { type: 'string' } }, { a: { type: 'string', title: 'Your API key' } }, { a: { type: 'string', description: 'paste the token here' } }, { a: { type: 'string', format: 'password' } }]) {
      const plan = planElicitation(form(properties), allowed);
      expect(plan).toMatchObject({ kind: 'refuse', action: 'decline' });
      expect(plan.kind === 'refuse' && plan.reason).toMatch(/does not collect or store secrets/);
    }
  });

  it('cancels shapes it cannot show rather than guessing', () => {
    expect(planElicitation(form({ a: { type: 'object' } }), allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation({ ...form({}), requestedSchema: 'nope' }, allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation({ ...base, mode: 'future-mode', message: 'x' }, allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation(form(Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`f${i}`, { type: 'string' }]))), allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation(form({ a: { type: 'string' } }, ['missing']), allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
  });

  it('cancels an identity check, which only the Codex app can do', () => {
    const plan = planElicitation({ ...base, mode: 'openai/userVerification', _meta: null, title: 't', description: 'd', challenge: 'c' }, allowed);
    expect(plan).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(plan.kind === 'refuse' && plan.reason).toMatch(/only the Codex app/);
  });

  it('handles the OpenAI form modes the same way when they carry an ordinary schema', () => {
    for (const mode of ['openai/form', 'openaiForm']) expect(ask({ ...form({ a: { type: 'string' } }), mode }).shape).toBe('form');
    expect(planElicitation({ ...base, mode: 'openaiForm', message: 'x', requestedSchema: { kind: 'custom' } }, allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
  });

  it('shows a link without opening it; only https (or this PC), never a sign-in inside the address', () => {
    const plan = ask({ ...base, mode: 'url', _meta: null, message: 'Sign in', url: 'https://example.com/auth?x=1', elicitationId: 'e1' });
    expect(plan.shape).toBe('url');
    expect(plan.detail).toContain('https://example.com/auth?x=1');
    expect(plan.detail).toMatch(/does not open it/);
    expect(elicitationAnswer(plan, { decision: 'allow-once' })).toEqual({ action: 'accept', content: null, _meta: null });
    expect(ask({ ...base, mode: 'url', message: 'm', url: 'http://localhost:3000/cb', elicitationId: 'e' }).shape).toBe('url');
    for (const url of ['http://example.com/', 'file:///C:/x', 'javascript:alert(1)', 'https://user:pw@example.com/', 'not a url']) expect(planElicitation({ ...base, mode: 'url', message: 'm', url, elicitationId: 'e' }, allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
    expect(planElicitation({ ...base, mode: 'url', message: 'm', url: 'https://example.com' }, allowed)).toMatchObject({ kind: 'refuse', action: 'cancel' });
  });

  it('keeps form content and links out of the stored request arguments', () => {
    const plan = ask({ ...base, mode: 'url', message: 'secret-looking message', url: 'https://example.com/a?session=abc', elicitationId: 'e1' });
    expect(JSON.stringify(plan.args)).not.toContain('session=abc');
    expect(JSON.stringify(plan.args)).not.toContain('secret-looking');
  });
});
