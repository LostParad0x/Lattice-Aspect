import { describe, expect, it } from 'vitest';
import { findForbiddenSecretKeyPath } from '../host-policy-transport.js';

// A context manifest goes to lattice-runtime-host with each turn that has attached context, and it counts its tokens
// (estimatedTokens). The secret-key check refused every such turn on that count (the Swarm stand-in run, 2026-12-09).
describe('the runtime host secret-key check and token counts', () => {
  it('lets a number named as a token count through, and still refuses every token or secret value', () => {
    expect(findForbiddenSecretKeyPath({ id: 'm1', entries: [], characters: 4000, estimatedTokens: 1000, usage: { inputTokens: 12, outputTokens: 3 } })).toBeUndefined();
    expect(findForbiddenSecretKeyPath({ estimatedTokens: 'sk-1234' })).toBe('estimatedTokens');
    expect(findForbiddenSecretKeyPath({ token: 12 })).toBe('token');
    expect(findForbiddenSecretKeyPath({ secretTokens: 3 })).toBe('secretTokens');
    expect(findForbiddenSecretKeyPath({ context: { accessToken: 'x' } })).toBe('context.accessToken');
    expect(findForbiddenSecretKeyPath({ refreshToken: 5 })).toBe('refreshToken');
    expect(findForbiddenSecretKeyPath({ apiKey: 7 })).toBe('apiKey');
    // a token count names what it counts: a bare "tokens", or one with only separators before it, is not one (Nebula, 2026-12-10)
    expect(findForbiddenSecretKeyPath({ tokens: 12 })).toBe('tokens');
    expect(findForbiddenSecretKeyPath({ _tokens: 12 })).toBe('_tokens');
    expect(findForbiddenSecretKeyPath({ 'cache-write-tokens': 12, cacheWriteTokens: 600 })).toBeUndefined();
  });
});
