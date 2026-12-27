import type { SwarmAddWorkerInput, SwarmCreateRunInput, SwarmGrantInput } from '../api';
import { roleWork, type SwarmRuntime } from '@shared/swarm-recipes';
import { toConsentSnapshot, type SwarmPermissionsPreview } from '@shared/swarm-permissions';
import { buildGrants, composeObjective, fitRules, nameFromGoal, plainError, teamSize, type SwarmDraft } from './model';

/**
 * The one place a draft becomes a running swarm, and only when the person presses Start (2026-12-09). The steps use the
 * engine's own routes, so every guard stays the server's: the run is created waiting with its ground rules and its
 * Coordinator, each new teammate is made (each in its own copy of the project) and each of the person's own agents
 * attached, the final rules are set when helpers are off, and only then is the run started, which wakes the Coordinator.
 * If any step is refused, the waiting run is stopped (never started) and the refusal is said in plain words.
 */

export interface StartApi {
  swarmCreateRun(input: SwarmCreateRunInput): Promise<Record<string, unknown>>;
  swarmAddWorker(id: string, input: SwarmAddWorkerInput): Promise<Record<string, unknown>>;
  swarmAuthorizeGrant(id: string, input: SwarmGrantInput): Promise<Record<string, unknown>>;
  swarmTransitionRun(id: string, status: 'running'): Promise<Record<string, unknown>>;
  swarmStopRun(id: string, reason?: string): Promise<Record<string, unknown>>;
}

export type StartStep =
  | { readonly kind: 'create'; readonly input: SwarmCreateRunInput }
  | { readonly kind: 'worker'; readonly label: string; readonly input: SwarmAddWorkerInput }
  | { readonly kind: 'rules'; readonly input: SwarmGrantInput }
  | { readonly kind: 'start' };

export interface StartConsentContext {
  readonly preview?: SwarmPermissionsPreview;
  readonly availableRuntimes?: readonly SwarmRuntime[];
  readonly geminiStandard?: true;
  readonly restrictedUnavailable?: Partial<Record<SwarmRuntime, string>>;
}

/** What Start will ask the engine for, in order. Pure, so the order and the grant can be checked without starting anything. */
export function planStart(draft: SwarmDraft, nowMs: number, consent?: StartConsentContext): StartStep[] {
  const rules = fitRules(draft.rules, teamSize(draft.teammates));
  const grants = buildGrants({ ...draft, rules }, nowMs);
  const c = draft.coordinator.source;
  const consentPayload = consent?.preview
    ? {
        expectedConsentFingerprint: consent.preview.aggregate.consentFingerprint,
        expectedPreview: toConsentSnapshot(consent.preview),
        plannedTeam: {
          ...(consent.geminiStandard ? { geminiStandard: true as const } : {}),
          coordinator: { role: draft.coordinator.role, label: draft.coordinator.label, source: draft.coordinator.source },
          teammates: draft.teammates.map((t) => ({ role: t.role, label: t.label, source: t.source })),
          rules: {
            edit: rules.edit,
            helpers: rules.helpers,
            maxAgents: rules.maxAgents,
            ...(rules.newAgents ? { newAgents: rules.newAgents } : {}),
          },
          ...(consent.availableRuntimes ? { availableRuntimes: [...consent.availableRuntimes] } : {}),
          ...(consent.restrictedUnavailable ? { restrictedUnavailable: consent.restrictedUnavailable } : {}),
        },
      }
    : {};
  const create: SwarmCreateRunInput = {
    title: (draft.name.trim() || nameFromGoal(draft.goal)).slice(0, 200),
    ...(draft.projectId ? { projectId: draft.projectId } : {}),
    objective: composeObjective({ ...draft, rules }),
    ...(draft.branch.trim() ? { baseBranch: draft.branch.trim().slice(0, 200) } : {}),
    origin: 'user',
    initialStatus: 'pending',
    grant: grants.setup,
    ...(rules.newAgents === 'copy' ? { newAgentAccess: 'restricted' as const } : {}),
    ...(c.kind === 'existing' ? { coordinatorAgentId: c.agentId } : { leadMode: 'scoped' as const, leadSpec: { label: 'Coordinator', provider: c.provider } }),
    ...consentPayload,
  };
  const steps: StartStep[] = [{ kind: 'create', input: create }];
  for (const t of draft.teammates) {
    if (t.source.kind !== 'new') continue;
    const work = roleWork(t.role);
    const role = work === 'review' || !rules.edit ? 'review' : 'edit';
    steps.push({ kind: 'worker', label: t.label, input: { label: t.label, provider: t.source.provider, role } });
  }
  if (grants.needsFinal) steps.push({ kind: 'rules', input: grants.final });
  steps.push({ kind: 'start' });
  return steps;
}

export interface StartProgress { readonly done: number; readonly total: number; readonly words: string }

export async function startSwarm(
  api: StartApi,
  draft: SwarmDraft,
  onProgress: (p: StartProgress) => void,
  nowMs = Date.now(),
  consent?: StartConsentContext,
): Promise<{ ok: true; runId: string } | { ok: false; error: string; code?: string; runId?: string }> {
  const steps = planStart(draft, nowMs, consent);
  let runId: string | undefined;
  try {
    let done = 0;
    for (const step of steps) {
      if (step.kind === 'create') {
        onProgress({ done, total: steps.length, words: 'Setting up the swarm and its Coordinator…' });
        const res = await api.swarmCreateRun(step.input);
        runId = (res.run as { id?: string } | undefined)?.id;
        if (!runId) throw new Error('The swarm could not be created.');
      } else if (step.kind === 'worker') {
        onProgress({ done, total: steps.length, words: `Making ${step.label}…` });
        await api.swarmAddWorker(runId!, step.input);
      } else if (step.kind === 'rules') {
        onProgress({ done, total: steps.length, words: 'Setting the ground rules…' });
        await api.swarmAuthorizeGrant(runId!, step.input);
      } else {
        onProgress({ done, total: steps.length, words: 'Starting…' });
        await api.swarmTransitionRun(runId!, 'running');
      }
      done += 1;
    }
    onProgress({ done: steps.length, total: steps.length, words: 'Started.' });
    return { ok: true, runId: runId! };
  } catch (err) {
    const error = plainError(err);
    const code = (err as { code?: string } | undefined)?.code;
    if (runId) {
      // the run never started; stop it so nothing made for it is left waiting (its agents are kept, not deleted)
      try { await api.swarmStopRun(runId, 'Start did not finish'); } catch { /* the error above is what the person needs */ }
      return { ok: false, error: `${error} Nothing was started; anything made for it is stopped and kept.`, ...(code ? { code } : {}), runId };
    }
    return { ok: false, error, ...(code ? { code } : {}) };
  }
}
