import { useState, type MouseEvent } from 'react';
import { ArrowLeft, ArrowRight, Mic, Plus } from 'lucide-react';
import { ACCESS_LABEL, APPROVALS_LABEL, NETWORK_LABEL, ROLE_LABEL } from '@shared/access';
import type { SwarmPermissionsPreview } from '@shared/swarm-permissions';
import { roleWork, SWARM_RECIPE_LIMITS, SWARM_RUNTIMES, type SwarmRecipe, type SwarmRole, type SwarmRules, type SwarmRuntime, type SwarmTeammateSource } from '@shared/swarm-recipes';
import { Modal } from '../components/ui';
import { AccountRouteCard } from '../agents/AccountRoute';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import {
  BUILT_IN_RECIPES,
  GOAL_MAX,
  PLAN_STEP_MAX,
  PLAN_STEPS_MAX,
  grantTools,
  ownAgents,
  PRESETS,
  previewDraftPermissions,
  ROLE_WORDS,
  RUNTIME_LABEL,
  teamSize,
  whereItWorks,
  editRuleWords,
  type DraftTeammate,
  type NewAgentsWords,
  type PlanStep,
  type SwarmAvailability,
  type SwarmDraft,
  type SwarmStatus,
} from './model';
import { Bar, Hero, Mark, Notice, StatusChip, StepHeader } from './parts';

/**
 * The three setup screens (2026-12-09): the goal, the team, the ground rules. Editing a draft on any of them starts,
 * sends, grants or retargets nothing; the Start press on the last one is the only way a draft becomes a swarm.
 */

export interface SwarmListItem {
  readonly id: string;
  readonly title: string;
  readonly status: SwarmStatus;
}

export interface IssuePick { readonly key: string; readonly title: string }

type AccountProvider = 'claude' | 'codex';
const accountProviders = ['claude', 'codex'] as const;
function AccountPrompt({ provider, availability, apply, close }: {
  provider: AccountProvider; availability: SwarmAvailability; apply?: () => void; close: () => void;
}) {
  const name = RUNTIME_LABEL[provider];
  const ready = availability.runtimes[provider] === null;
  const step = availability.setup?.[provider];
  return <Modal title={`${name} account for agents`} onClose={close} footer={<>
    <button type="button" className="btn ghost" onClick={close}>{ready && !apply ? 'Done' : 'Close'}</button>
    {ready && apply ? <button type="button" className="btn primary" onClick={() => { close(); apply(); }}>Use {name} in this draft</button> : null}
  </>}>
    {ready ? <p role="status">Account saved. {name} is available for this draft. Nothing has started.</p>
      : step === 'account-choice' ? <AccountRouteCard provider={provider} showTerminal={false} showCurrent />
      : <p role="status">{availability.runtimes[provider] ?? 'Checking this account…'}</p>}
  </Modal>;
}

export interface StartScreenProps {
  readonly availability?: SwarmAvailability;
  readonly draft: Pick<SwarmDraft, 'goal' | 'projectId' | 'branch' | 'recipeId'>;
  /** `noFolder`: the project has no folder on this PC, so agents have nowhere to work: listed, not offered */
  readonly projects: readonly { readonly id: string; readonly name: string; readonly noFolder?: boolean }[];
  readonly swarms: readonly SwarmListItem[];
  readonly saved: readonly SwarmRecipe[];
  readonly modulesOn: { readonly issues: boolean; readonly localMedia: boolean; readonly voice: boolean };
  readonly noRuntime?: string;
  readonly issues?: readonly IssuePick[];
  readonly pickedIssues: readonly string[];
  readonly onGoal: (goal: string) => void;
  readonly onProject: (projectId: string) => void;
  readonly onBranch: (branch: string) => void;
  readonly onRecipe: (recipeId: string) => void;
  readonly onToggleIssue: (key: string) => void;
  readonly onDraftTeam: () => void;
  readonly onUseSaved: (recipe: SwarmRecipe) => void;
  readonly onDeleteSaved: (recipe: SwarmRecipe) => void;
  readonly onOpenSwarm: (id: string) => void;
  readonly onVoice?: () => void;
}

export function StartScreen(p: StartScreenProps) {
  const [account, setAccount] = useState<AccountProvider>();
  const waiting = accountProviders.filter(r => p.availability?.setup?.[r] === 'account-choice');
  const [showSaved, setShowSaved] = useState(false);
  const recipe = BUILT_IN_RECIPES.find((r) => r.id === p.draft.recipeId);
  const canDraft = p.draft.goal.trim().length > 0 && Boolean(p.draft.projectId) && !p.noRuntime;
  return (
    <div className="swm-wrap">
      <StepHeader trail={['New swarm']} step="goal" />
      <div className="swm-split">
        <section className="swm-main" aria-label="Goal">
          <Hero title="What should your swarm work on?">Describe the goal in your own words. Lattice Aspect drafts a team and a plan for you to check. Nothing starts until you click Start.</Hero>
          {waiting.length ? <div className="swm-glass swm-add">
            <span>Choose which accounts agents can use. Signing in leaves this choice to you.</span>
            {waiting.map(r => <button key={r} type="button" className="btn" onClick={() => setAccount(r)}>Choose {RUNTIME_LABEL[r]} account</button>)}
          </div> : null}
          {account && p.availability ? <AccountPrompt provider={account} availability={p.availability} close={() => setAccount(undefined)} /> : null}
          <div className="swm-glass swm-goal">
            <label htmlFor="swm-goal" className="swm-label">Goal</label>
            <textarea
              id="swm-goal"
              className="swm-goal-text"
              rows={4}
              maxLength={GOAL_MAX}
              value={p.draft.goal}
              placeholder={recipe?.goalHint ?? 'Add gamepad support to the menus, test every screen with a controller, and write up what changed.'}
              onChange={(e) => p.onGoal(e.target.value)}
            />
            {p.draft.recipeId === 'issues' && p.issues ? (
              <fieldset className="swm-issues">
                <legend className="swm-label">Open issues in this project</legend>
                {p.issues.length ? p.issues.map((i) => (
                  <label key={i.key} className="swm-issue">
                    <input type="checkbox" checked={p.pickedIssues.includes(i.key)} onChange={() => p.onToggleIssue(i.key)} />
                    <span><b>{i.key}</b> {i.title}</span>
                  </label>
                )) : <p className="sw-quiet">No open issues in this project.</p>}
              </fieldset>
            ) : null}
            <div className="swm-goal-foot">
              <label className="swm-field">Project
                <select className="select" value={p.draft.projectId ?? ''} onChange={(e) => p.onProject(e.target.value)}>
                  {!p.draft.projectId ? <option value="">Choose a project</option> : null}
                  {p.projects.map((pr) => <option key={pr.id} value={pr.id} disabled={pr.noFolder}>{pr.noFolder ? `${pr.name} (no folder on this PC)` : pr.name}</option>)}
                </select>
              </label>
              <label className="swm-field" title="The Coordinator is told to build on this branch. Each new agent’s copy is made from the project as it is checked out now.">Builds on
                <input className="input swm-branch" value={p.draft.branch} placeholder="main" maxLength={200} onChange={(e) => p.onBranch(e.target.value)} />
              </label>
              <span className="swm-grow" />
              {p.modulesOn.voice && p.onVoice ? (
                <button type="button" className="btn" onClick={p.onVoice} title="Opens Voice: tell your voice agent the goal and it can set up the swarm with you.">
                  <Mic size={14} aria-hidden /> Say it instead
                </button>
              ) : null}
              <button type="button" className="btn primary" disabled={!canDraft} onClick={p.onDraftTeam} title={canDraft ? undefined : p.noRuntime ?? (!p.draft.projectId ? 'Choose a project first.' : 'Write the goal first.')}>
                Draft my team <ArrowRight size={14} aria-hidden />
              </button>
            </div>
          </div>
          {p.noRuntime ? <Notice tone="warn">{p.noRuntime}</Notice> : null}
          <div className="swm-recipes">
            <h2>Or start from a recipe</h2>
            <div className="swm-recipe-grid" role="radiogroup" aria-label="Recipe">
              {BUILT_IN_RECIPES.map((r) => {
                const off = r.module === 'issues' ? !p.modulesOn.issues : r.module === 'local-media' ? !p.modulesOn.localMedia : false;
                return (
                  <button
                    key={r.id}
                    type="button"
                    role="radio"
                    aria-checked={p.draft.recipeId === r.id}
                    className={`swm-glass swm-card swm-recipe${p.draft.recipeId === r.id ? ' on' : ''}`}
                    disabled={off}
                    title={off ? (r.module === 'issues' ? 'Turn on Issues in Settings › Modules to use this recipe.' : 'Turn on Image and video in Settings › Modules to use this recipe.') : undefined}
                    onClick={() => p.onRecipe(r.id)}
                  >
                    <b>{r.title}</b>
                    <span className="swm-muted">{r.blurb}</span>
                    <span className="swm-faint">{off ? 'Needs its module turned on' : r.meta}</span>
                  </button>
                );
              })}
              <button type="button" className={`swm-glass swm-card swm-recipe${showSaved ? ' on' : ''}`} aria-expanded={showSaved} onClick={() => setShowSaved((v) => !v)}>
                <b>My saved recipes</b>
                <span className="swm-muted">Teams you kept from earlier swarms.</span>
                <span className="swm-faint">{p.saved.length ? `${p.saved.length} saved` : 'None yet'}</span>
              </button>
            </div>
            {showSaved ? (
              <div className="swm-glass swm-saved" aria-label="Saved recipes">
                {p.saved.length ? p.saved.map((r) => (
                  <div key={r.id} className="swm-saved-row">
                    <span><b>{r.name}</b><span className="swm-faint"> · {teamSize(r.teammates)} agents · {PRESETS.find((x) => x.id === r.rules.preset)?.name}</span></span>
                    <span className="swm-row-acts">
                      <button type="button" className="btn sm" onClick={() => p.onUseSaved(r)}>Use</button>
                      <button type="button" className="btn sm ghost" onClick={() => p.onDeleteSaved(r)}>Delete</button>
                    </span>
                  </div>
                )) : <p className="sw-quiet">Save a team on the Ground rules step, or after a swarm finishes, and it shows here.</p>}
              </div>
            ) : null}
          </div>
        </section>
        <aside className="swm-glass swm-side swm-list" aria-label="Your swarms">
          <h2>Your swarms</h2>
          {p.swarms.length ? p.swarms.map((s) => (
            <button key={s.id} type="button" className={`swm-swarm k-${s.status.kind}`} onClick={() => p.onOpenSwarm(s.id)}>
              <span className="swm-swarm-top"><b>{s.title}</b><StatusChip kind={s.status.kind} label={s.status.label} /></span>
              <span className="swm-muted">{s.status.detail}</span>
              {s.status.kind === 'running' && s.status.progress !== undefined ? <Bar ratio={s.status.progress} label={`${s.title}: tasks done`} /> : null}
            </button>
          )) : <p className="sw-quiet">No swarms yet. Each swarm you start shows here with what it needs from you.</p>}
        </aside>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the team */

export interface TeamScreenProps {
  readonly projectProblem?: string;
  readonly draft: SwarmDraft;
  readonly availability: SwarmAvailability;
  readonly models: Partial<Record<SwarmRuntime, string>>;
  readonly modelOptions?: Partial<Record<SwarmRuntime, readonly { id: string; label: string }[]>>;
  readonly modelProblem?: string;
  readonly onRefreshModels?: () => void;
  readonly plan: readonly PlanStep[];
  /** New agents start Trusted in Standard Local (model.ts newAgentsAllTools). */
  readonly allTools?: boolean;
  /** Resolved per-participant effective permission preview (shared/swarm-permissions.ts). */
  readonly preview?: SwarmPermissionsPreview;
  /** true once the person edited the plan; Reset goes back to the recipe's draft */
  readonly planEdited?: boolean;
  readonly onPlan?: (steps: PlanStep[] | undefined) => void;
  readonly onCoordinator: (source: SwarmTeammateSource) => void;
  readonly onTeammate: (key: string, patch: Partial<Pick<DraftTeammate, 'label' | 'source'>>) => void;
  readonly onRemove: (key: string) => void;
  readonly onAdd: (source: SwarmTeammateSource, role: SwarmRole) => void;
  readonly onBack: () => void;
  readonly onNext: () => void;
  readonly onHome: () => void;
}

export function runtimeEntries(av: SwarmAvailability, pick: (s: SwarmTeammateSource) => void, choose: (provider: AccountProvider, apply: () => void) => void): MenuEntry[] {
  return SWARM_RUNTIMES.map((r) => {
    const why = av.runtimes[r], step = av.setup?.[r];
    const entry = { id: `rt-${r}`, label: `New ${RUNTIME_LABEL[r]} agent` };
    const apply = () => pick({ kind: 'new', provider: r });
    if ((r === 'claude' || r === 'codex') && step === 'account-choice' && why) {
      return { ...entry, hint: 'Choose account…', onSelect: () => choose(r, apply) };
    }
    const hint = step === 'checking' ? 'Checking…' : step === 'program-missing' ? 'Tool missing' : why?.startsWith('Not set up') ? 'not set up' : 'not available';
    return { ...entry, disabled: why !== null, ...(why ? { title: why, hint } : av.accessWarning?.[r] ? { title: av.accessWarning[r], hint: 'Review access' } : {}), onSelect: apply };
  });
}

function agentEntries(av: SwarmAvailability, taken: ReadonlySet<string>, pick: (s: SwarmTeammateSource) => void): MenuEntry[] {
  const mine = ownAgents(av).filter((a) => !taken.has(a.agentId));
  if (!mine.length) return [{ id: 'none', label: 'No other agents of yours', disabled: true }];
  return mine.map((a) => ({ id: `ag-${a.agentId}`, label: a.title, hint: RUNTIME_LABEL[a.provider.toLowerCase() as SwarmRuntime] ?? a.provider, onSelect: () => pick({ kind: 'existing', agentId: a.agentId, title: a.title.slice(0, 120), provider: a.provider.toLowerCase() as SwarmRuntime }) }));
}

function sourceWords(t: DraftTeammate, models: Partial<Record<SwarmRuntime, string>>): { runtime: string; who: string } {
  const rt = RUNTIME_LABEL[t.source.provider];
  if (t.source.kind === 'existing') return { runtime: rt, who: `Your agent “${t.source.title}”` };
  if (t.source.model) return { runtime: rt, who: 'New agent' };
  const model = models[t.source.provider];
  return { runtime: model ? `${rt} · ${model}` : `${rt} · its default model`, who: 'New agent' };
}

export function TeamScreen(p: TeamScreenProps) {
  const { draft, availability: av } = p;
  const [prompt, setPrompt] = useState<{ provider: AccountProvider; apply: () => void }>();
  const choose = (provider: AccountProvider, apply: () => void) => setPrompt({ provider, apply });
  const taken = new Set([draft.coordinator, ...draft.teammates].flatMap((t) => (t.source.kind === 'existing' ? [t.source.agentId] : [])));
  const full = teamSize(draft.teammates) >= SWARM_RECIPE_LIMITS.agents;
  const swapMenu = (e: MouseEvent<HTMLElement>, apply: (s: SwarmTeammateSource) => void) => {
    openMenuAt(e.currentTarget, [{ heading: 'One of my agents' }, ...agentEntries(av, taken, apply), 'separator', { heading: 'A new agent' }, ...runtimeEntries(av, apply, choose)], 'Swap');
  };
  const addRole = (): SwarmRole => (draft.rules.edit && draft.recipeId !== 'review' && draft.recipeId !== 'research' ? 'builder' : draft.recipeId === 'research' ? 'researcher' : 'reviewer');
  const c = draft.coordinator;
  const cw = sourceWords(c, p.models);
  const picker = (t: DraftTeammate, select: (next: SwarmTeammateSource) => void) => {
    const { source } = t;
    if (source.kind !== 'new' || !p.modelOptions) return null;
    const rows = p.modelOptions[source.provider];
    const stale = source.model && !rows?.some(m => m.id === source.model);
    return <label className="swm-field swm-model">Model
      <select className="select" aria-label={`Model for ${t.label}`} value={source.model ?? ''} disabled={!rows?.length}
        onChange={e => select({ ...source, model: e.target.value })}>
        {!source.model ? <option value="" disabled>{!rows ? 'Checking models…' : rows.length ? 'Choose a model' : 'No models available'}</option> : null}
        {stale ? <option value={source.model} disabled>{source.model}{rows ? ' · unavailable' : ''}</option> : null}
        {rows?.map(m => <option key={m.id} value={m.id}>{m.label || m.id}</option>)}
      </select>
    </label>;
  };
  const resolvedPreview = p.preview ?? previewDraftPermissions(draft);
  const coordPreview = resolvedPreview.participants[0];
  return (
    <div className="swm-wrap">
      <StepHeader trail={[draft.name || 'New swarm']} step="team" onCrumb={p.onHome} />
      <Hero title="Here’s the team Lattice Aspect suggests">Picked for this goal from the agents and runtimes you have. Swap anyone, add more, or mix runtimes freely: a local model sits on the team the same as a cloud one.</Hero>
      <div className="swm-split">
        <section className="swm-main" aria-label="Team">
          {p.projectProblem ? <Notice tone="warn">{p.projectProblem}</Notice> : null}
          {p.onRefreshModels && [c, ...draft.teammates].some(t => t.source.kind === 'new') ? <div className="swm-row-acts">
            <button type="button" className="btn sm ghost" onClick={p.onRefreshModels}>Refresh models</button>
            {p.modelProblem ? <span className="swm-faint" role="status">{p.modelProblem}</span> : null}
          </div> : null}
          {prompt ? <AccountPrompt {...prompt} availability={av} close={() => setPrompt(undefined)} /> : null}
          {resolvedPreview.aggregate.anyBlocked ? <Notice tone="warn">This team needs an access change. Swap the affected agent or review its access in Ground rules.</Notice> : null}
          <div className="swm-glass swm-coord">
            <Mark slot={0} size={44} />
            <div className="swm-coord-body">
              <div className="swm-card-head"><b>Coordinator</b><span className="badge">{cw.runtime}</span><span className="badge accent">{cw.who}</span></div>
              {picker(c, p.onCoordinator)}
              <span className="swm-muted">{c.duty}</span>
              <span className="swm-faint">{whereItWorks(c, draft.rules.edit, coordPreview ?? p.allTools)}</span>
            </div>
            <button type="button" className="btn" onClick={(e) => swapMenu(e, p.onCoordinator)}>Swap</button>
          </div>
          <div className="swm-team-grid">
            {draft.teammates.map((t, i) => {
              const w = sourceWords(t, p.models);
              const matePreview = resolvedPreview.participants[i + 1];
              return (
                <div key={t.key} className="swm-glass swm-mate">
                  <div className="swm-mate-head">
                    <Mark slot={i + 1} />
                    <div className="swm-mate-name">
                      <input className="swm-label-input" aria-label="Teammate name" value={t.label} maxLength={SWARM_RECIPE_LIMITS.label} onChange={(e) => p.onTeammate(t.key, { label: e.target.value })} />
                      <span className="swm-faint">{w.who}</span>
                    </div>
                  </div>
                  <span className="badge swm-rt">{w.runtime}</span>
                  {picker(t, source => p.onTeammate(t.key, { source }))}
                  <span className="swm-muted">{t.duty}</span>
                  <span className="swm-faint">{whereItWorks(t, draft.rules.edit, matePreview ?? p.allTools)}</span>
                  <div className="swm-row-acts">
                    <button type="button" className="btn sm" onClick={(e) => swapMenu(e, (s) => p.onTeammate(t.key, { source: s }))}>Swap</button>
                    <button type="button" className="btn sm ghost" onClick={() => p.onRemove(t.key)}>Remove</button>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="swm-glass swm-add">
            <b>Add a teammate</b>
            <button type="button" className="btn" disabled={full} onClick={(e) => openMenuAt(e.currentTarget, agentEntries(av, taken, (s) => p.onAdd(s, addRole())), 'One of my agents')}><Plus size={13} aria-hidden /> One of my agents</button>
            <button type="button" className="btn" disabled={full} onClick={(e) => openMenuAt(e.currentTarget, runtimeEntries(av, (s) => p.onAdd(s, addRole()), choose), 'New agent')}><Plus size={13} aria-hidden /> New agent…</button>
            <button type="button" className="btn" disabled={full || av.runtimes.local !== null} title={av.runtimes.local ?? 'A new agent on a model running on this PC.'} onClick={() => p.onAdd({ kind: 'new', provider: 'local' }, addRole())}><Plus size={13} aria-hidden /> A local model</button>
            {full ? <span className="swm-faint">A swarm holds up to {SWARM_RECIPE_LIMITS.agents} agents.</span> : null}
          </div>
        </section>
        <PlanAside plan={p.plan} edited={p.planEdited} coordinator={c.label} {...(p.onPlan ? { onPlan: p.onPlan } : {})} />
      </div>
      <div className="swm-foot">
        <button type="button" className="btn" onClick={p.onBack}><ArrowLeft size={14} aria-hidden /> Back</button>
        <button type="button" className="btn primary" onClick={p.onNext}>Next: ground rules <ArrowRight size={14} aria-hidden /></button>
      </div>
    </div>
  );
}

/** The draft plan beside the team: read as a list, or edited step by step (Edit). Editing changes only the draft. */
function PlanAside(p: { plan: readonly PlanStep[]; edited?: boolean | undefined; coordinator: string; onPlan?: (steps: PlanStep[] | undefined) => void }) {
  const [editing, setEditing] = useState<PlanStep[] | undefined>();
  const steps = editing ?? p.plan;
  const set = (i: number, title: string) => setEditing((e) => (e ?? [...p.plan]).map((s, j) => (j === i ? { ...s, title: title.slice(0, PLAN_STEP_MAX) } : s)));
  const done = () => { if (editing) p.onPlan?.(editing.filter((s) => s.title.trim())); setEditing(undefined); };
  return (
    <aside className="swm-glass swm-side swm-plan" aria-label="Draft plan">
      <div className="swm-plan-head">
        <h2>{p.edited ? 'The plan, your edit' : 'The plan, first draft'}</h2>
        {p.onPlan ? (editing
          ? <button type="button" className="btn sm primary" onClick={done}>Done</button>
          : <button type="button" className="btn sm" onClick={() => setEditing([...p.plan])}>Edit</button>) : null}
      </div>
      <ol>
        {steps.map((s, i) => (
          <li key={i}>
            <span className="swm-plan-n" aria-hidden>{i + 1}</span>
            {editing ? (
              <span className="swm-plan-edit">
                <input className="input" aria-label={`Step ${i + 1}`} value={s.title} maxLength={PLAN_STEP_MAX} onChange={(e) => set(i, e.target.value)} />
                <button type="button" className="btn sm ghost" aria-label={`Remove step ${i + 1}`} onClick={() => setEditing((e) => (e ?? [...p.plan]).filter((_, j) => j !== i))}>Remove</button>
              </span>
            ) : <span><b>{s.title}</b><br /><span className="swm-faint">{s.who}{s.when ? ` · ${s.when}` : ''}</span></span>}
          </li>
        ))}
      </ol>
      {editing ? (
        <div className="swm-plan-tools">
          <button type="button" className="btn sm" disabled={steps.length >= PLAN_STEPS_MAX} onClick={() => setEditing((e) => [...(e ?? [...p.plan]), { title: '', who: p.coordinator }])}><Plus size={13} aria-hidden /> Add a step</button>
          {p.edited ? <button type="button" className="btn sm ghost" onClick={() => { p.onPlan?.(undefined); setEditing(undefined); }}>Back to the recipe’s draft</button> : null}
        </div>
      ) : null}
      <p className="swm-faint">{p.edited ? 'Your plan goes to the Coordinator with your goal; it refines it once it starts and tells you what it changed.' : 'A draft from the recipe, made without asking any agent. The Coordinator gets it with your goal, refines it once it starts and tells you what it changed.'}</p>
    </aside>
  );
}

/* ------------------------------------------------------------------ the ground rules */

export interface RulesScreenProps {
  readonly geminiChoice?: { checked: boolean; change: (checked: boolean) => void };
  readonly runtimeProblem?: string;
  readonly onRecheck?: () => void;
  readonly draft: SwarmDraft;
  readonly summary: string;
  readonly projectName?: string;
  readonly starting?: { readonly words: string; readonly done: number; readonly total: number };
  readonly error?: string;
  readonly saved?: string;
  /** Where new agents work, in words for this PC and the person's starting point (model.ts newAgentsWords). */
  readonly newAgents: NewAgentsWords;
  /** Resolved per-participant effective permission preview (shared/swarm-permissions.ts). */
  readonly preview?: SwarmPermissionsPreview;
  /** True while refreshing the authoritative server preview. */
  readonly previewSyncing?: boolean;
  /** New teammates on a runtime that can't be kept to its copy, with the runtime's reason, while the rules ask for it. */
  readonly cannotKeep: ReadonlyArray<{ readonly label: string; readonly runtime: string; readonly why: string }>;
  readonly onPreset: (id: SwarmRules['preset']) => void;
  readonly onRules: (patch: Partial<SwarmRules>) => void;
  readonly onBack: () => void;
  readonly onStart: () => void;
  readonly onSave: () => void;
  readonly onHome: () => void;
}

function Stepper({ label, hint, value, text, min, max, step = 1, onChange, disabled }: { label: string; hint: string; value: number; text: string; min: number; max: number; step?: number; onChange: (v: number) => void; disabled?: boolean }) {
  return (
    <div className="swm-limit">
      <span className="swm-limit-words"><b>{label}</b><span className="swm-faint">{hint}</span></span>
      <button type="button" className="btn icon" aria-label={`Less: ${label}`} disabled={disabled || value <= min} onClick={() => onChange(Math.max(min, value - step))}>−</button>
      <output className="swm-limit-value" aria-label={label}>{text}</output>
      <button type="button" className="btn icon" aria-label={`More: ${label}`} disabled={disabled || value >= max} onClick={() => onChange(Math.min(max, value + step))}>+</button>
    </div>
  );
}

export function RulesScreen(p: RulesScreenProps) {
  const { draft } = p;
  const r = draft.rules;
  const size = teamSize(draft.teammates);
  const anyEditor = draft.teammates.some((t) => roleWork(t.role) === 'edit');
  const busy = Boolean(p.starting);
  const taskStep = r.checkInAfter >= 20 ? 5 : 1;
  const where = r.newAgents ?? 'mine';
  const resolvedPreview = p.preview ?? previewDraftPermissions(draft);
  const blockedFromPreview = resolvedPreview.participants
    .filter((item) => Boolean(item.confinementProblem))
    .map((item) => ({ label: item.label, runtime: RUNTIME_LABEL[item.provider], why: item.confinementProblem! }));
  const cannotKeepList = p.cannotKeep.length > 0 ? p.cannotKeep : blockedFromPreview;
  const blocked = cannotKeepList.length > 0 || Boolean(p.runtimeProblem);
  const allConfined = resolvedPreview.aggregate.allParticipantsConfined;
  return (
    <div className="swm-wrap">
      <StepHeader trail={[draft.name || 'New swarm']} step="rules" onCrumb={p.onHome} />
      <Hero title="How much should the swarm do on its own?">Pick a starting point, then adjust. While it runs, you can always stop it with one click.</Hero>
      <div className="swm-presets" role="radiogroup" aria-label="Starting point">
        {PRESETS.map((x) => (
          <button key={x.id} type="button" role="radio" aria-checked={r.preset === x.id} className={`swm-glass swm-card swm-preset${r.preset === x.id ? ' on' : ''}`} disabled={busy} onClick={() => p.onPreset(x.id)}>
            <span className="swm-card-head"><b>{x.name}</b>{x.tag ? <span className="badge accent">{x.tag}</span> : null}</span>
            <span className="swm-muted">{x.desc}</span>
          </button>
        ))}
      </div>
      <div className="swm-split">
        <section className="swm-glass swm-main swm-perms" aria-label="What the swarm may do">
          <h2>What it may do</h2>
          <label className="swm-perm">
            <input type="checkbox" checked disabled />
            <span><b>Read the project</b><span className="swm-faint">Its files{p.projectName ? ` in ${p.projectName}` : ''}. Every agent can read the project it works on.</span></span>
          </label>
          <label className="swm-perm">
            <input type="checkbox" checked={r.edit && anyEditor} disabled={busy || !anyEditor} onChange={(e) => p.onRules({ edit: e.target.checked })} />
            <span><b>{resolvedPreview.aggregate.anyExisting ? 'Let new agents change code and run tests' : 'Change code and run tests in its own copies'}</b><span className="swm-faint">{anyEditor || resolvedPreview.aggregate.anyExisting ? editRuleWords(resolvedPreview) : allConfined ? 'Everyone on this team reads only.' : 'Everyone on this team is set up to review, not to change code.'}</span></span>
          </label>
          <label className="swm-perm">
            <input type="checkbox" checked={r.helpers} disabled={busy} onChange={(e) => p.onRules({ helpers: e.target.checked })} />
            <span><b>Add helpers when work splits</b><span className="swm-faint">{resolvedPreview.helpers.plainScope}</span></span>
          </label>
          <div className="swm-where" role="radiogroup" aria-label="Where new agents work">
            <b>Where new agents work</b>
            <label className="swm-perm">
              <input type="radio" name="swm-new-agents" checked={where === 'mine'} disabled={busy} onChange={() => p.onRules({ newAgents: 'mine' })} />
              <span><b>As your other new agents</b><span className="swm-faint">{p.newAgents.mine}</span></span>
            </label>
            <label className="swm-perm">
              <input type="radio" name="swm-new-agents" checked={where === 'copy'} disabled={busy} onChange={() => p.onRules({ newAgents: 'copy' })} />
              <span><b>Kept to their own copy</b><span className="swm-faint">{p.newAgents.copy}</span></span>
            </label>
          </div>
          {where === 'mine' && p.geminiChoice ? <label className="swm-perm">
            <input type="checkbox" checked={p.geminiChoice.checked} disabled={busy} onChange={(e) => p.geminiChoice?.change(e.target.checked)} />
            <span><b>Use Standard Local for new Gemini agents on this team only</b>
              <span className="swm-faint">Gemini runs as you with internet access. Its commands, hooks and plugins can reach outside the project. This choice leaves helpers, existing agents and your defaults unchanged.</span>
            </span>
          </label> : null}
          {p.newAgents.internet ? (
            <label className="swm-perm locked">
              <input type="checkbox" checked={p.newAgents.internet.on} disabled />
              <span><b>{resolvedPreview.aggregate.anyExisting ? 'Internet access for new agents' : 'Use the internet'}</b><span className="swm-faint">{p.newAgents.internet.words}</span></span>
            </label>
          ) : null}
          <label className="swm-perm locked">
            <input type="checkbox" checked={false} disabled />
            <span><b>Put changes into main</b><span className="swm-faint">Never without you: you decide at the end.</span></span>
          </label>
          <div className="swm-scope-section" aria-label="What each agent can do">
            <div className="swm-scope-title">
              <b>What this team can do</b>
              {p.previewSyncing ? <span className="swm-faint">Checking live settings…</span> : null}
            </div>
            <p className="swm-faint">New agents each start in their own copy of the project. Agents marked Project Restricted can’t change files outside the folders they were given. The others may be able to.</p>
            <ul className="swm-scope-list">
              {resolvedPreview.participants.map((item, idx) => {
                const tone = item.confinementProblem ? 't-bad' : item.confined ? 't-ok' : 't-warn';
                const accessTag = item.confinementProblem
                  ? 'Can\'t be limited'
                  : item.kind === 'existing' && item.access === 'restricted'
                    ? `${ACCESS_LABEL[item.access]} · existing folder`
                    : item.confined
                      ? `${ACCESS_LABEL[item.access]} · stays in its copy`
                      : item.trusted
                        ? `${ACCESS_LABEL[item.access]} · Trusted, not limited to its copy`
                        : `${ACCESS_LABEL[item.access]} · not limited to its copy`;
                const placeTag = item.confined ? 'works in its own copy' : 'starts in its own copy';
                return (
                  <li key={item.key ?? `${item.label}-${idx}`} className="swm-scope-row">
                    <div className="swm-scope-head">
                      <b>{item.label}</b>
                      <span className="badge">{RUNTIME_LABEL[item.provider]}</span>
                      {item.model ? <span className="swm-faint swm-model-name">{item.model}</span> : null}
                      <span className="badge">{item.kind === 'existing' ? 'Attached' : 'New'}</span>
                      <span className={`swm-scope-pill ${tone}`}>{accessTag}</span>
                    </div>
                    <span className="swm-faint">
                      {item.confinementProblem
                        ? item.confinementProblem
                        : item.kind === 'existing' ? item.plainScope : `${ROLE_LABEL[item.role]} · ${APPROVALS_LABEL[item.approvals]} · Network ${NETWORK_LABEL[item.network]} · ${placeTag}`}
                    </span>
                  </li>
                );
              })}
              <li className="swm-scope-row">
                <div className="swm-scope-head">
                  <b>Helpers</b>
                  <span className={`swm-scope-pill ${!resolvedPreview.helpers.enabled ? 't-muted' : resolvedPreview.helpers.confined ? 't-ok' : 't-warn'}`}>
                    {!resolvedPreview.helpers.enabled ? 'Off' : resolvedPreview.helpers.confined ? 'Stay in their own copies' : resolvedPreview.helpers.anyTrusted ? 'May run Trusted, not limited to their copies' : 'May not be limited to their copies'}
                  </span>
                </div>
                <span className="swm-faint">{resolvedPreview.helpers.plainScope}</span>
              </li>
            </ul>
          </div>
          <details className="swm-advanced">
            <summary>Advanced: the exact permissions the swarm gets</summary>
            <p className="swm-mono">{grantTools(r).join(' · ')}</p>
            <p className="swm-faint">Limits: maxAgents {r.helpers ? r.maxAgents : size} · maxParallel {r.maxParallel} · maxDispatches {r.checkInAfter} · expires after {r.hours} h · allowScopedWorkers {String(r.helpers)}. New agents: {where === 'copy' ? 'access restricted, network off' : 'access, network and approvals from Settings, “Your agents” (or how each AI tool starts, where none is set)'}, role {r.edit && anyEditor ? 'edit (builders) or review (reviewers)' : 'review'}; a Gemini, Grok or Local Coordinator leads from review.</p>
          </details>
        </section>
        <section className="swm-side swm-rules-side" aria-label="Limits and summary">
          <div className="swm-glass swm-limits">
            <h2>Limits</h2>
            <Stepper label="Agents in total" hint={r.helpers ? `Team of ${size} plus any helpers` : `Team of ${size}; helpers are off`} value={r.helpers ? r.maxAgents : size} text={String(r.helpers ? r.maxAgents : size)} min={size} max={SWARM_RECIPE_LIMITS.agents} disabled={busy || !r.helpers} onChange={(v) => p.onRules({ maxAgents: v })} />
            <Stepper label="Working at the same time" hint="Lower is gentler on your PC and usage" value={r.maxParallel} text={String(r.maxParallel)} min={1} max={Math.min(SWARM_RECIPE_LIMITS.parallel, r.helpers ? r.maxAgents : size)} disabled={busy} onChange={(v) => p.onRules({ maxParallel: v })} />
            <Stepper label="Check in after" hint="Tasks handed out, then it waits for you" value={r.checkInAfter} text={`${r.checkInAfter} tasks`} min={1} max={SWARM_RECIPE_LIMITS.checkInAfter} step={taskStep} disabled={busy} onChange={(v) => p.onRules({ checkInAfter: v })} />
            <Stepper label="Pause after" hint="Then it waits for you to give it more time" value={r.hours} text={`${r.hours} h`} min={1} max={SWARM_RECIPE_LIMITS.hours} disabled={busy} onChange={(v) => p.onRules({ hours: v })} />
          </div>
          <div className="swm-glass swm-words">
            <h2>In plain words</h2>
            <p>{p.summary}</p>
            <p className="swm-faint">{resolvedPreview.aggregate.anyExisting ? 'Attached agents follow their own approval settings. Check their access before you start.' : <><b>Always waits for you before:</b> {allConfined && !resolvedPreview.aggregate.anyNetworkOn ? 'anything reaches main, an agent uses the internet, or it runs past its limits.' : 'anything reaches main, or it runs past its limits.'}</>}</p>
          </div>
        </section>
      </div>
      {p.runtimeProblem && !p.previewSyncing ? <Notice tone="warn">{p.runtimeProblem} {p.onRecheck ? <button type="button" className="btn sm" onClick={p.onRecheck} disabled={busy}>Check again</button> : null}</Notice> : null}
      {cannotKeepList.length && where === 'mine' ? <Notice tone="warn">{cannotKeepList.map(t => `${t.label} (${t.runtime})`).join(', ')} cannot use Project Restricted. {cannotKeepList[0]!.why} {p.geminiChoice ? 'Review Standard Local above or swap the affected agents.' : 'Go back and swap the affected agents.'}</Notice>
        : cannotKeepList.length ? <Notice tone="warn">{cannotKeepList.map((t) => `${t.label} (${t.runtime})`).join(', ')} can’t be kept to {cannotKeepList.length === 1 ? 'its' : 'their'} own copy on this PC: {cannotKeepList[0]!.why.replace(/\.$/, '')}. Choose “As your other new agents”, or swap {cannotKeepList.length === 1 ? 'it' : 'them'} on the team.</Notice> : null}
      {p.error ? <Notice tone="bad">{p.error}</Notice> : null}
      {p.saved ? <Notice tone="ok">{p.saved}</Notice> : null}
      {p.starting ? (
        <div className="swm-glass swm-starting" role="status">
          <span>{p.starting.words}</span>
          <Bar ratio={p.starting.total ? p.starting.done / p.starting.total : 0} tone="accent" label="Starting the swarm" />
        </div>
      ) : null}
      <div className="swm-foot">
        <button type="button" className="btn" disabled={busy} onClick={p.onBack}><ArrowLeft size={14} aria-hidden /> Back</button>
        <span className="swm-row-acts">
          <button type="button" className="btn" disabled={busy} onClick={p.onSave}>Save as a recipe</button>
          <button type="button" className="btn primary" disabled={busy || blocked} onClick={p.onStart}>Start swarm <ArrowRight size={14} aria-hidden /></button>
        </span>
      </div>
    </div>
  );
}

export const roleName = (role: SwarmRole) => ROLE_WORDS[role].name;
