import { plannerTools, type ModulesOn } from '../../actions.js';
import type { BrainTool } from '../types.js';

/**
 * The tools a call's brain is given (2026-11-17; qa/voice-proof/BUILD-PLAN.md): the voice action catalog
 * (server/voice/actions.ts) with each action's own name, description and JSON-Schema parameters, plus confirm_pending and
 * cancel_pending, taken from the same list the GPT-Live planner is given (plannerTools) so there is one copy of each.
 * Nothing here runs anything: every call the brain makes is answered by the call's tool(), with its checks.
 */
export function brainTools(on?: ModulesOn): BrainTool[] {
  // the talk path's list: the actions offered on it only (Local models and Image and video, 2026-11-23) included
  return plannerTools(on, 'talk').map((t) => ({
    name: String(t.name),
    description: String(t.description),
    // a copy, so a brain that adjusts a schema for its runtime never changes the catalog
    parameters: structuredClone(t.parameters as Record<string, unknown>),
  }));
}
