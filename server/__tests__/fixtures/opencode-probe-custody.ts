import type { OpenCodeProbeCustody } from '../../agents/managed/opencode-probe-runtime.js';

/** Direct adapter trials use an in-memory owner record in place of the managed session store. */
export function fixtureProbeCustody(): OpenCodeProbeCustody {
  let active: string | undefined;
  const exact = (key: string) => { if (key !== active) throw new Error('Wrong fixture probe generation'); };
  return {
    blocked: () => !!active,
    reserve(key) { if (active) throw new Error('Fixture probe already reserved'); active = key; },
    clear(key) { exact(key); active = undefined; },
    retain(key) { exact(key); },
  };
}
