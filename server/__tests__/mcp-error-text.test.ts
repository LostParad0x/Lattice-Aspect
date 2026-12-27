import { expect, it } from 'vitest';
import { errorBody, GATEWAY_ERROR_TEXT } from '../mcp-gateway/security.js';

// 2026-11-08: a night of Aura reading "internal error" while the app was closed. A tool failure keeps its code (what
// every client and test reads) and adds the cause in plain words where one exists; nothing in it names a path or a key.
it('a tool failure says in words what the code means, and keeps the code first', () => {
  const unavailable = JSON.parse(errorBody('BACKEND_UNAVAILABLE')) as { error: string; message?: string };
  expect(unavailable.error).toBe('BACKEND_UNAVAILABLE');
  expect(unavailable.message).toContain('Lattice Aspect is not running');
  expect(unavailable.message).toContain('Your access is not the problem');
  expect(JSON.parse(errorBody('STATUS_MISMATCH'))).toEqual({ error: 'STATUS_MISMATCH' });
  for (const text of Object.values(GATEWAY_ERROR_TEXT)) { expect(text).not.toMatch(/[A-Za-z]:\\|\.key|token|4875|4879/); expect(text!.length).toBeLessThan(200); }
});
