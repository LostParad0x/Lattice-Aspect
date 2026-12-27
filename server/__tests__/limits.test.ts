import { describe, expect, it } from 'vitest';
import { exhaustedReading, limitEvidence, limitWords, recognizeLimit, resetTime, type RecognizeInput } from '../../shared/limits.js';
import { agySignal, claudeSignal, codexSignal, modelServerSignal, rpcSignal, signalOf, withSignal } from '../agents/managed/limit-signals.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import { claudeUsage, claudeWindow } from '../orchestration/usage.js';

/**
 * Recognising a limit (upgrade plan addition A): each runtime's own shapes, read into a signal by its adapter's helper and
 * recognised by shared/limits.ts. The shapes are the documented ones (Claude's Agent SDK 0.3.285 types, the Codex
 * app-server protocol, ACP's JSON-RPC errors, cursor-agent's and agy's result events, an OpenAI-compatible server's error
 * body); none was measured against a real exhausted account.
 */

const NOW = Date.parse('2026-11-11T12:00:00Z');
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const recognise = (input: Omit<RecognizeInput, 'now'>) => recognizeLimit({ ...input, now: NOW });

describe('Claude', () => {
  it('a usage limit: the API-error message, HTTP 429 and a rejected weekly window, with its reset', () => {
    const signal = claudeSignal({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, terminal_reason: 'api_error', result: 'Claude AI usage limit reached' }, { error: 'rate_limit', text: 'You\'ve hit your limit · resets 3pm' }, { status: 'rejected', rateLimitType: 'seven_day', resetsAt: at('2026-11-13T14:00:00Z'), utilization: 1.02 });
    expect(signal).toEqual({ code: 'rate_limit', httpStatus: 429, terminalReason: 'api_error', words: 'You\'ve hit your limit · resets 3pm', rateLimit: { status: 'rejected', type: 'seven_day', resetsAt: at('2026-11-13T14:00:00Z') } });
    const f = recognise({ runtime: 'claude', state: 'failed', signal })!;
    expect(f).toMatchObject({ kind: 'usage', basis: 'code', window: 'weekly window', resetsAt: '2026-11-13T14:00:00.000Z', outcome: 'failed', words: 'You\'ve hit your limit · resets 3pm' });
    expect(limitWords(f, { now: NOW }).title).toBe('Claude stopped at its usage limit');
    expect(limitWords(f, { now: NOW }).detail).toBe('The usage limit of the Claude account signed in on this PC is used up (weekly window).');
    expect(limitWords(f, { now: NOW }).reset).toBe(`It resets ${resetTime('2026-11-13T14:00:00.000Z')}.`);
  });
  it('a rate limit with no plan window (an API key at its requests per minute) is a rate limit, not usage', () => {
    const f = recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 429, result: 'API Error: 429 rate_limit_error' }, { error: 'rate_limit', text: 'API Error: Request rejected (429)' }, undefined) })!;
    expect(f).toMatchObject({ kind: 'rate', basis: 'code' });
    // its words are quoted, and may give a reset Agentic OS could not read: never "no reset time was given"
    expect(limitWords(f, { now: NOW }).reset).toBe('Lattice Aspect couldn’t find a reset time. The message quoted here may give one.');
    expect(limitWords({ ...f, words: undefined }, { now: NOW }).reset).toBe('No reset time was given.');
  });
  it('extra usage serving the request is not a limit: a crash or a bad request while on overage stays that failure (review of addition A)', () => {
    // Claude Code reports a used-up window that extra usage serves as status rejected with overage allowed (isUsingOverage)
    const overage = { status: 'rejected', rateLimitType: 'seven_day', resetsAt: at('2026-11-13T14:00:00Z'), overageStatus: 'allowed', isUsingOverage: true };
    const crash = claudeSignal({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Tool execution failed: spawn EPERM'] }, undefined, overage);
    expect(crash?.rateLimit).toMatchObject({ status: 'rejected', overageStatus: 'allowed' });
    expect(recognise({ runtime: 'claude', state: 'failed', signal: crash })).toBeUndefined();
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['spawn EPERM'] }, undefined, { ...overage, overageStatus: 'allowed_warning' }) })).toBeUndefined();
    const tooBig = claudeSignal({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, terminal_reason: 'api_error', result: 'API Error: 400 messages.3.content: image exceeds 5 MB maximum' }, { error: 'invalid_request', text: 'API Error: 400 messages.3.content: image exceeds 5 MB maximum' }, overage);
    expect(recognise({ runtime: 'claude', state: 'failed', signal: tooBig })).toBeUndefined();
    // a 429 while on overage is a rate limit, never the used-up window
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 429 }, { error: 'rate_limit', text: 'API Error: 429' }, overage) })).toMatchObject({ kind: 'rate', basis: 'code' });
    // without extra usage the rejected window decides when the failure names nothing of its own...
    const blocked = { ...overage, overageStatus: 'rejected', isUsingOverage: false };
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['ended'] }, undefined, blocked) })).toMatchObject({ kind: 'usage', basis: 'code', window: 'weekly window' });
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true }, { error: 'unknown', text: 'ended' }, blocked) })).toMatchObject({ kind: 'usage', basis: 'code' });
    // ...and a failure Claude names as something else (a bad request) stays that, whatever the report says
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 400 }, { error: 'invalid_request', text: 'API Error: 400 image exceeds 5 MB maximum' }, blocked) })).toBeUndefined();
  });
  it('a billing stop, a context-length stop, and codes that are not limits', () => {
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 400 }, { error: 'billing_error', text: 'Credit balance is too low' }, undefined) })).toMatchObject({ kind: 'billing', basis: 'code' });
    const context = recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 400, terminal_reason: 'prompt_too_long' }, { error: 'invalid_request', text: 'Prompt is too long' }, undefined) })!;
    expect(context).toMatchObject({ kind: 'context', basis: 'code', evidence: 'its stop reason prompt_too_long' });
    expect(limitWords(context, { now: NOW })).toEqual({ title: 'Claude stopped: this conversation is too long for its model', detail: expect.stringContaining('Waiting won\'t change that') });
    // overloaded and a sign-in failure decide by their own code, whatever the words say
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 529 }, { error: 'overloaded', text: 'Overloaded: try again; rate limit' }, undefined) })).toBeUndefined();
    expect(recognise({ runtime: 'claude', state: 'failed', signal: claudeSignal({ subtype: 'success', is_error: true, api_error_status: 401 }, { error: 'authentication_failed', text: 'usage limit' }, undefined) })).toBeUndefined();
    // a result that is not an error carries no signal
    expect(claudeSignal({ subtype: 'success', is_error: false, result: 'done' }, undefined, { status: 'rejected' })).toBeUndefined();
  });
  it('the older wording carries its reset after a bar', () => {
    const f = recognise({ runtime: 'claude', state: 'failed', signal: { words: 'Claude AI usage limit reached|1763042400' } })!;
    expect(f).toMatchObject({ kind: 'usage', basis: 'words', resetsAt: new Date(1763042400 * 1000).toISOString() });
  });
});

describe('Codex', () => {
  it('usageLimitExceeded, contextWindowExceeded, a 429 named in an object, and the reached type', () => {
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'You\'ve hit your usage limit. Try again at 3:05 PM.', codexErrorInfo: 'usageLimitExceeded' }, undefined) })).toMatchObject({ kind: 'usage', basis: 'code', evidence: 'its error code usageLimitExceeded' });
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'Codex ran out of room in the model\'s context window.', codexErrorInfo: 'contextWindowExceeded' }, undefined) })).toMatchObject({ kind: 'context', basis: 'code' });
    const http = codexSignal({ message: 'stream disconnected', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }, undefined);
    expect(http).toEqual({ code: 'httpConnectionFailed', httpStatus: 429, words: 'stream disconnected' });
    expect(recognise({ runtime: 'codex', state: 'failed', signal: http })).toMatchObject({ kind: 'rate', basis: 'code' });
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'turn failed' }, undefined, 'primary') })).toMatchObject({ kind: 'usage', evidence: 'its limit report (limit reached: primary)' });
    // the last error Codex did not retry stands in when the turn's own error names nothing
    expect(codexSignal({ message: 'failed' }, { message: 'Quota exceeded', codexErrorInfo: 'usageLimitExceeded' })).toMatchObject({ code: 'usageLimitExceeded', words: 'failed' });
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'server busy, rate limit soon', codexErrorInfo: 'serverOverloaded' }, undefined) })).toBeUndefined();
    // a failure Codex names as something else stays that, even while its limit report says a window was reached
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'sandbox refused the write', codexErrorInfo: 'sandboxError' }, undefined, 'primary') })).toBeUndefined();
  });
  it('a reached type decides only for a failure with no code of its own (or other): a named failure, known or not, stays that (review of addition A)', () => {
    // network and model failures Codex 0.167 names, none of them in a fixed list of not-a-limit codes
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'stream disconnected before completion: error sending request', codexErrorInfo: 'responseStreamDisconnected' }, undefined, 'workspace_member_credits_depleted') })).toBeUndefined();
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'service unavailable', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }, undefined, 'rate_limit_reached') })).toBeUndefined();
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'model not found', codexErrorInfo: 'modelNotFound' }, undefined, 'rate_limit_reached') })).toBeUndefined();
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'too many failed attempts', codexErrorInfo: 'responseTooManyFailedAttempts' }, undefined, 'rate_limit_reached') })).toBeUndefined();
    // a failure named "other", or naming nothing, is decided by the reached type
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'turn failed', codexErrorInfo: 'other' }, undefined, 'rate_limit_reached') })).toMatchObject({ kind: 'usage', basis: 'code', evidence: 'its limit report (limit reached: rate_limit_reached)' });
    // a named failure's own words still count when they name a limit, quoted as the provider's
    expect(recognise({ runtime: 'codex', state: 'failed', signal: codexSignal({ message: 'You\'ve hit your usage limit.', codexErrorInfo: 'responseStreamDisconnected' }, undefined, 'rate_limit_reached') })).toMatchObject({ kind: 'usage', basis: 'words' });
  });
});

describe('the ACP runtimes, Cursor, Gemini and the local model server', () => {
  it('Grok and Hermes: a refused prompt\'s code and words; a turn whose outcome is unknown says so', () => {
    const error = withSignal(new Error('The runtime refused the request (-32603): Rate limit exceeded for model grok-4'), rpcSignal({ code: -32603, message: 'Rate limit exceeded for model grok-4' }));
    expect(signalOf(error)).toEqual({ code: '-32603', words: 'Rate limit exceeded for model grok-4' });
    const grok = recognise({ runtime: 'grok', state: 'unknown', signal: signalOf(error) })!;
    expect(grok).toMatchObject({ kind: 'rate', basis: 'words', outcome: 'unknown', evidence: 'its words "Rate limit"' });
    expect(limitWords(grok, { now: NOW }).detail).toContain('It isn\'t known whether it changed anything before it stopped');
    expect(recognise({ runtime: 'local-hermes', state: 'unknown', signal: rpcSignal({ code: -32603, message: 'Error code: 402 - insufficient credits for this request' }) })).toMatchObject({ kind: 'billing', basis: 'words' });
    expect(limitWords(recognise({ runtime: 'local-hermes', state: 'failed', signal: { words: 'You have hit your usage limit' } })!, { now: NOW }).detail).toContain('the model provider Hermes is set up with');
  });
  it('Cursor and agy: their result events\' words', () => {
    expect(recognise({ runtime: 'antigravity', state: 'failed', signal: agySignal({ status: 'ERROR', error: 'Quota exceeded for quota metric \'Generate requests\' per day' }) })).toMatchObject({ kind: 'usage', basis: 'words', runtime: 'antigravity' });
  });
  it('a local model server: llama.cpp\'s context error by its type, an OpenAI-style one by its code, and its words', () => {
    const llama = modelServerSignal(400, '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error","n_prompt_tokens":9000,"n_ctx":8192}}');
    expect(llama).toMatchObject({ code: 'exceed_context_size_error', httpStatus: 400 });
    expect(recognise({ runtime: 'local-strata', state: 'failed', signal: llama })).toMatchObject({ kind: 'context', basis: 'code' });
    expect(recognise({ runtime: 'local-strata', state: 'failed', signal: modelServerSignal(400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens","type":"invalid_request_error","code":"context_length_exceeded"}}') })).toMatchObject({ kind: 'context', basis: 'code' });
    expect(recognise({ runtime: 'local-strata', state: 'failed', signal: modelServerSignal(500, 'upstream crashed') })).toBeUndefined();
  });
});

describe('what is not a limit stays what it is', () => {
  it('an unrecognised failure, a finished turn and a stopped turn carry no finding', () => {
    expect(recognise({ runtime: 'codex', state: 'failed', error: 'sandbox denied a write outside the folder' })).toBeUndefined();
    expect(recognise({ runtime: 'claude', state: 'finished', signal: { code: 'rate_limit', httpStatus: 429 } })).toBeUndefined();
    expect(recognise({ runtime: 'grok', state: 'interrupted', signal: { words: 'usage limit' } })).toBeUndefined();
  });
  it('a disk quota and a server out of memory are not a provider limit; a provider\'s quota and RESOURCE_EXHAUSTED beside one are (review of addition A)', () => {
    expect(recognise({ runtime: 'local-strata', state: 'failed', error: 'EDQUOT: disk quota exceeded, write' })).toBeUndefined();
    expect(recognise({ runtime: 'cursor', state: 'failed', signal: { words: 'Error: ENOSPC / EDQUOT: user quota exceeded on volume C:' } })).toBeUndefined();
    expect(recognise({ runtime: 'local-strata', state: 'failed', error: 'The model server answered 500: {"error":{"message":"RESOURCE_EXHAUSTED: failed to allocate KV cache"}}' })).toBeUndefined();
    expect(recognise({ runtime: 'local-hermes', state: 'failed', signal: { words: 'grpc status RESOURCE_EXHAUSTED: out of memory' } })).toBeUndefined();
    // the provider forms still match
    expect(recognise({ runtime: 'antigravity', state: 'failed', signal: { words: '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}' } })).toMatchObject({ kind: 'rate', basis: 'words' });
    expect(recognise({ runtime: 'local-hermes', state: 'failed', signal: { words: 'RESOURCE_EXHAUSTED: Quota exceeded for quota metric \'Generate requests\'' } })).toMatchObject({ basis: 'words' });
    expect(recognise({ runtime: 'grok', state: 'failed', signal: { words: 'API quota exceeded for this key' } })).toMatchObject({ kind: 'usage', basis: 'words' });
  });
  it('the provider\'s words are bounded', () => {
    expect(recognise({ runtime: 'cursor', state: 'failed', signal: { words: `usage limit ${'x'.repeat(2000)}` } })!.words!.length).toBeLessThanOrEqual(400);
  });
});

describe('the app\'s own usage reading', () => {
  const row = (windows: ProviderUsage['windows'], observedAt = '2026-11-11T11:50:00Z', state: ProviderUsage['state'] = 'observed'): ProviderUsage[] => [{ provider: 'claude', state, source: 'Claude Code status line', observedAt, scope: 'the account', windows, notes: [] }];
  it('finds a 5-hour or weekly window used up, and leaves out stale readings, passed resets and per-model windows', () => {
    expect(exhaustedReading(row([{ name: 'weekly window', kind: 'weekly', usedPercent: 100, resetsAt: '2026-11-13T14:00:00Z' }]), 'claude', NOW)).toMatchObject({ window: 'weekly window', usedPercent: 100, resetsAt: '2026-11-13T14:00:00Z' });
    expect(exhaustedReading(row([{ name: 'weekly window', kind: 'weekly', usedPercent: 100 }], '2026-11-11T05:00:00Z'), 'claude', NOW)).toBeUndefined();
    expect(exhaustedReading(row([{ name: 'weekly window', kind: 'weekly', usedPercent: 100, resetsAt: '2026-11-11T11:00:00Z' }]), 'claude', NOW)).toBeUndefined();
    expect(exhaustedReading(row([{ name: 'weekly window (Opus)', kind: 'weekly', usedPercent: 100 }]), 'claude', NOW)).toBeUndefined();
    expect(exhaustedReading(row([{ name: 'weekly window', kind: 'weekly', usedPercent: 87 }]), 'claude', NOW)).toBeUndefined();
    expect(exhaustedReading([{ provider: 'codex', state: 'observed', source: 'rollouts', observedAt: '2026-11-11T11:55:00Z', scope: '', notes: [], windows: [{ name: '5-hour window (primary)', kind: 'five-hour', usedPercent: 100, resetsAt: '2026-11-11T15:00:00Z' }] }], 'codex', NOW)).toMatchObject({ window: '5-hour window' });
  });
  it('a window extra usage serves is not used up: Claude stays offered (review of addition A)', () => {
    // as Claude Code reports it in a turn: the weekly window rejected, past 100 %, overage allowed
    const info = { status: 'rejected', rateLimitType: 'seven_day', resetsAt: at('2026-11-13T14:00:00Z'), utilization: 1.012, overageStatus: 'allowed', isUsingOverage: true };
    expect(claudeWindow(info)).toMatchObject({ name: 'weekly window', status: 'rejected', usedPercent: 101.2, overage: true });
    const report = claudeUsage({ observedAt: '2026-11-11T11:50:00Z', info }, new Map(), NOW);
    expect(report.notes).toContain('Claude reported using overage.');
    expect(exhaustedReading([report], 'claude', NOW)).toBeUndefined();
    // the same window with extra usage refused is used up
    const blocked = claudeUsage({ observedAt: '2026-11-11T11:50:00Z', info: { ...info, overageStatus: 'rejected', isUsingOverage: false } }, new Map(), NOW);
    expect(exhaustedReading([blocked], 'claude', NOW)).toMatchObject({ window: 'weekly window' });
    // so a failed Claude turn on extra usage gets no reading notice
    expect(recognise({ runtime: 'claude', state: 'failed', error: 'Claude ended without a result.', ...(exhaustedReading([report], 'claude', NOW) ? { reading: exhaustedReading([report], 'claude', NOW)! } : {}) })).toBeUndefined();
  });
  it('a failed turn while the reading shows the account used up says both, as two facts; a recognised limit takes its reset', () => {
    const reading = exhaustedReading(row([{ name: 'weekly window', kind: 'weekly', usedPercent: 100, resetsAt: '2026-11-13T14:00:00Z' }]), 'claude', NOW)!;
    const both = recognise({ runtime: 'claude', state: 'failed', error: 'Claude ended without a result.', reading })!;
    expect(both).toMatchObject({ kind: 'usage', basis: 'reading', resetsAt: '2026-11-13T14:00:00Z' });
    expect(limitWords(both, { now: NOW }).detail).toContain('The failure itself doesn\'t look like a limit');
    expect(limitEvidence(both)).toMatch(/^From Claude's usage reading/);
    const words = recognise({ runtime: 'claude', state: 'failed', signal: { words: 'You\'ve hit your usage limit' }, reading })!;
    expect(words).toMatchObject({ basis: 'words', resetsAt: '2026-11-13T14:00:00Z', resetSource: reading.source });
    // a context limit takes no reset from a reading: waiting does not end it
    expect(recognise({ runtime: 'claude', state: 'failed', signal: { code: 'context_length_exceeded' }, reading })!.resetsAt).toBeUndefined();
    // a reset that has passed says so, and that the conversation can carry on
    expect(limitWords({ ...both, resetsAt: '2026-11-11T11:00:00Z' }, { now: NOW }).reset).toContain('You can carry on in this conversation.');
  });
});
