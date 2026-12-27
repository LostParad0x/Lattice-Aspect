import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GONE_WORDS } from '../../client/src/agents/components/studio-model.js';

/**
 * The Creative Studio result card tells "how it ended is not known" from a failure by the Studio side's own sentence
 * (server/local-media/component.ts GONE, written when Creative Studio no longer had the run and the card kept no record);
 * the two must stay the same words.
 */
describe('the card and the Studio side agree on "not known"', () => {
  it('the card reads exactly the sentence the Studio side writes', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'local-media', 'component.ts'), 'utf8');
    const gone = /const GONE = '([^']+)';/.exec(src)?.[1];
    expect(gone).toBe(GONE_WORDS);
  });
});
