import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ManagedAction, ManagedSession } from '@shared/unified';
import { resetTime, type LimitFinding } from '@shared/limits';
import { LimitNotice, currentLimit, sessionRuntimeName } from '../CarryOn';

/** The conversation's notice when a turn stopped at a limit (upgrade plan addition A): which limit, whose, when it resets. */
const session = { id: 'a'.repeat(32), key: `codex:${'a'.repeat(32)}`, provider: 'codex', title: 'Dark mode', config: { model: 'gpt', policy: 'review', trustRuntime: true } } as unknown as ManagedSession;
const finding: LimitFinding = { version: 1, kind: 'usage', runtime: 'codex', basis: 'code', evidence: 'its error code usageLimitExceeded', words: 'You\'ve hit your usage limit.', window: '5-hour window', resetsAt: '2099-11-20T14:00:00.000Z', outcome: 'failed', observedAt: '2026-11-11T12:00:00.000Z' };
const send = (id: string, limit?: LimitFinding) => ({ id, kind: 'send', sessionId: session.id, delivery: 'acknowledged', createdAt: '2026-11-11T12:00:00.000Z', ...(limit ? { limit } : {}) }) as unknown as ManagedAction;
const render = (actions: ManagedAction[], s = session) => renderToStaticMarkup(createElement(LimitNotice, { session: s, actions }));

describe('the limit notice', () => {
  it('says which limit, whose and when it resets, as a time; quotes the provider; offers the dialog only', () => {
    const html = render([send('one', finding)]);
    expect(html).toContain('Codex stopped at its usage limit.');
    expect(html).toContain('The usage limit of the Codex account signed in on this PC is used up (5-hour window).');
    expect(html).toContain(`It resets ${resetTime('2099-11-20T14:00:00.000Z')}.`);
    expect(html).toContain('You&#x27;ve hit your usage limit.');
    expect(html).toContain('Carry on elsewhere…');
    expect(html).toContain('Nothing is sent until you confirm');
    expect(html).not.toMatch(/\b(in|left:)\s+\d+\s*(h|min|m|s)\b/);
  });
  it('shows nothing once a newer send was made, or for a turn that stopped for another reason', () => {
    expect(render([send('one', finding), send('two')])).toBe('');
    expect(render([send('one')])).toBe('');
    expect(currentLimit([send('one', finding), send('two')])).toBeUndefined();
    expect(currentLimit([send('one', finding)])?.action.id).toBe('one');
  });
  it('names Local by its sub-runtime, and a context limit with no reset line', () => {
    expect(sessionRuntimeName({ provider: 'local', config: { model: 'hermes:default', policy: 'review', trustRuntime: true, localRuntime: 'hermes' } })).toBe('Local · Hermes');
    const html = render([send('one', { ...finding, kind: 'context', runtime: 'local-strata', window: undefined, resetsAt: undefined })], { ...session, provider: 'local', config: { model: 'strata:q', policy: 'review', trustRuntime: true } } as ManagedSession);
    expect(html).toContain('Local · Strata stopped: this conversation is too long for its model.');
    expect(html).not.toContain('No reset time was given.');
  });
  it('with no reset read, points to the provider\'s quoted words instead of saying none was given', () => {
    const html = render([send('one', { ...finding, resetsAt: undefined, words: 'You\'ve hit your usage limit. Try again at 3:05 PM.' })]);
    expect(html).toContain('Lattice Aspect couldn’t find a reset time. The message quoted here may give one.');
    expect(html).toContain('Try again at 3:05 PM.');
    expect(html).not.toContain('No reset time was given.');
    expect(render([send('one', { ...finding, resetsAt: undefined, words: undefined })])).toContain('No reset time was given.');
  });
});
