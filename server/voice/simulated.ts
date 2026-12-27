import { ScriptedPlanner, type PlannerInput } from './planner.js';

/**
 * QA only (AGENTIC_OS_VOICE_SIMULATE=1): the scripted backend for simulated calls. The engine is SimulatedEngine
 * (engine.ts), the page uses SimulatedPeer, and utterances are injected through /api/voice/sim/:id/say with the steps
 * the backend takes for each. Each step list belongs to its own words, so an utterance the call answers without a
 * planner (small talk) never shifts the next one's steps. Nothing starts a worker or reaches the network.
 */
type Plan = { calls: Array<{ name: string; args: unknown }>; text?: string };

export class SimulatedPlanner extends ScriptedPlanner {
  private readonly plans: Map<string, Plan>;
  constructor() {
    const plans = new Map<string, Plan>();
    super((input: PlannerInput) => {
      const key = input.request.trim().toLowerCase();
      const plan = plans.get(key);
      plans.delete(key);
      return plan ?? { calls: [], text: '' };
    });
    this.plans = plans;
  }
  enqueue(request: string, plan: Plan): void {
    this.plans.set(request.trim().toLowerCase(), plan);
  }
}
