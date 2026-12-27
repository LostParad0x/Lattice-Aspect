import path from 'node:path';
import { expect } from 'vitest';
import type { RuntimeSpec } from '../agents/managed/contract.js';

/** Check the direct Hermes reminder separately so the rest of the turn still has to match exactly. */
export function expectHermesPrompt(spec: Pick<RuntimeSpec, 'cwd' | 'text'>, request: string) {
  const [guide, ...body] = spec.text.split('\n\n');
  expect(guide).toMatch(/^File tools start in .* Existing permissions still apply\.$/);
  expect(guide).toContain(`File tools start in ${JSON.stringify(spec.cwd.split(path.sep).join('/'))}. Use project-relative paths`);
  expect(body.join('\n\n')).toBe(request);
}
