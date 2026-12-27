import type { Backend } from '../../shared/unified.js';
import { effortRank } from '../../shared/cli-defaults.js';

/**
 * What an Orchestrator may spend on a teammate it creates or reconfigures (2026-11-13; the owner: "your recommendations
 * are fine", under his rule that a turn through the app never costs more usage than the same turn in the CLI). A cap on
 * spending, not on tools: nothing here touches permissions, roles or a Trusted agent's tools.
 *
 * It may name the model it runs on itself, a model a member of that team already runs on, or the owner's own CLI default
 * for that runtime; and an effort no higher than its own, the owner's default (no effort at all) or one no higher than the
 * owner's default for that model. Efforts are compared in the order shared/cli-defaults.ts knows (none, minimal, low,
 * medium, high, xhigh, max); one outside it is not compared, so it needs the owner. What the agent already has (current)
 * stays the owner's: an unchanged model or effort is never counted.
 */
export interface SpendCap {
  /** The models it may name, by runtime: its own, the team's members' and the owner's defaults. */
  models: Array<{ provider: Backend; model: string }>;
  /** The effort it runs at itself: its own choice, else its runtime's default where the owner's CLI names one. */
  ownEffort?: string;
  /** The owner's own CLI default effort for the model being given, where his CLI names one. */
  defaultEffort?: string;
}

export interface SpendAsk { model?: string; effort?: string }

/** The rule as the owner's request says it. */
export const SPEND_RULE = 'An Orchestrator may give a teammate its own model, one a teammate already runs on or your default for that runtime, at an effort no higher than its own or your default.';
/** The rule in one line, at the end of create_agent's description (where a breach is refused; configure_agent's becomes a
 * request instead), so an Orchestrator does not spend turns on it: the only words this adds to what a model reads. */
export const SPEND_LINE = 'Model: your own, one a teammate runs on, or the owner\'s default for that runtime (leave model out for it); effort no higher than yours; anything else needs the user.';

/** What a model and effort would spend beyond the cap, each as words for the owner (empty: within it). */
export function spendBeyond(cap: SpendCap, provider: Backend, next: SpendAsk, current?: SpendAsk): string[] {
  const out: string[] = [];
  if (next.model && next.model !== current?.model && !cap.models.some((m) => m.provider === provider && m.model === next.model)) {
    const offered = [...new Set(cap.models.filter((m) => m.provider === provider).map((m) => m.model))];
    out.push(`model ${next.model} (an Orchestrator may give its own model, a teammate's or your default${offered.length ? `: here ${offered.slice(0, 6).join(', ')}` : '; none is known for this runtime'})`);
  }
  const effort = next.effort?.trim().toLowerCase();
  if (effort && effort !== (current?.effort ?? '').trim().toLowerCase() && effort !== cap.defaultEffort) {
    const want = effortRank(effort), own = effortRank(cap.ownEffort), dflt = effortRank(cap.defaultEffort);
    const ceiling = Math.max(own ?? -1, dflt ?? -1);
    const known = [own !== undefined && `the Orchestrator's own (${cap.ownEffort})`, dflt !== undefined && `your default (${cap.defaultEffort})`].filter(Boolean).join(' and ');
    if (want === undefined) out.push(`${effort} reasoning (its place beside ${known || 'the Orchestrator\'s own'} is not known)`);
    else if (want > ceiling) out.push(`${effort} reasoning (above ${known || 'any level the Orchestrator is known to run at'})`);
  }
  return out;
}
