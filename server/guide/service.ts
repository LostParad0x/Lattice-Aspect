import { diagnosticPrivacy } from '../../shared/diagnostic-privacy.js';
import { redactSecrets } from '../agents/redact.js';
import { GUIDE_SETUP_TARGETS, guideSetupChoice, type GuideSetupTarget } from '../../shared/guide-setup.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AppContext } from '../app.js';
import { managedDraft } from '../drafts/managed.js';
import { coded } from '../lib/http.js';
import { nowIso } from '../lib/ids.js';
import { isInside, looksLikeSecretPath, realpathLenient } from '../lib/paths.js';
import { sourceCheckoutRoot } from '../lib/source-checkout.js';
import { writeDurable } from '../orchestration/store.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import { driveTargets, localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import { configSchema } from '../agents/managed/routes.js';
import { accountRoutes } from '../agents/managed/account-routes.js';
import { takesAppTools } from '../vault/agent-tools.js';
import { appToolsAsk } from '../../shared/runtime-contract.js';
import { usableEndpoints } from '../local/routes.js';
import { readConfigFile, writeConfigValues } from '../config/file.js';
import { checkVaultFolder, saveVaultChoice, setupStatus } from '../setup/routes.js';
import { STARTER_NOTES } from '../vault/starter.js';
import { createFromShape, createStarter, driveProblem, folderState, oneAtATime, starterRoot } from '../starters/routes.js';
import { checkShare, importSkills, importWorkspace, installedRuntimes, type ShareCheck } from '../share/import.js';
import { loadShare, SHARE_LIMITS, type ShareFile } from '../../shared/share.js';
import { RUNTIME_SHORT, STARTERS, backendOf, folderNameProblem, starter as starterOf, starterSays, suggestedFolder, type FolderState, type StarterId, type StarterResult } from '../../shared/starters.js';
import { RUNTIME_KEYS } from '../../shared/runtimes.js';
import { moduleOffText } from '../../shared/modules.js';
import { OPENCODE_TRUSTED_DISCLOSURE, GUIDE_RUNTIMES, GUIDE_STEP_TITLE, guideAccount, guideBrief, guideConfig, guideConfigProblem, guideGreeting, guideTeamSchema, toolNeeds, type GuideAccount, type GuideInfo, type GuideSetupState, isGuideYes, type GuideYesInput, type GuideYesResult, type GuideReadFailure, type GuideStartInput, type GuideStep, type GuideStepKind, type GuideTeamInput, type GuideView } from '../../shared/guide.js';
import type { RuntimeKey } from '../../shared/runtimes.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';

/**
 * The setup guide's service (upgrade plan, addition B; shared/guide.ts). It keeps data/guide/state.json: the guide that is
 * running (its managed agent, runtime, mode and greeting), the guides ended before, and the steps proposed, each with what
 * confirming it wrote and how to take that back. Nothing in it is needed to run the app; a newer file is left untouched
 * and the guide is not offered (docs/UPGRADE-ROLLBACK.md).
 *
 * - start: the newcomer's own click, with the trust tick, on a setup whose beginner's view is on. One managed agent, made
 *   and not started, in the Review role and the narrowest mode its runtime offers (guideConfig), in an empty folder of its
 *   own (no project), its instructions written by the app (guideBrief). Nothing is sent: its first message is the app's own
 *   greeting, and the first turn is the newcomer's first message.
 * - propose: only from the guide's own turn (tools.ts), bound to its session, while the guide is offered. Each step is
 *   checked when it is proposed and says exactly what it will write and where. A path the guide names is judged by its
 *   spelling first (a drive path, names Windows accepts, no network, device or short name, a drive of this PC; a file
 *   neither in a protected place nor named like a credential), and only then is the disk asked about it, so no proposal
 *   opens a network path or tells the guide what is in a protected place. Nothing is written.
 * - Whose account: read from the app's account routes (shared/guide.ts guideAccount); a runtime without a usable one is not
 *   started, and the guide's settings stay its own (configureProblem refuses a wider one later).
 * - confirm and undo: only from the app's own page (routes.ts: the page key, the app's Origin and this start's approval
 *   token), through the same writes the page's own routes use: saveVaultChoice, createStarter and createFromShape (all or
 *   nothing), the shared setups' importers. What each wrote is recorded so it can be taken back: the notes folder named
 *   before, the starter notes it wrote (only while unchanged), the project, team and agents it made (only while unused),
 *   the README (only while unchanged), the folders (only while empty), the workspace and skills a file added.
 */
const FILE_VERSION = 1;
const MAX_STEPS = 60, MAX_OPEN = 4, MAX_ENDED = 20, MAX_SHOWN_BYTES = 256 * 1024, END_WAIT_MS = 5 * 60_000;
export const GUIDE_OFF = 'The setup guide is part of the beginner’s view, which is off on this setup. Turn it on in Settings › Getting started.';

interface GuideRecord extends Omit<GuideInfo, 'cannotRun' | 'ending'> { key: string; endingAt?: string }
interface UndoVault { kind: 'vault'; starter: boolean; folder: string; prior: { vaultPath?: unknown; layout?: unknown; areas?: unknown }; root?: string; rootMade?: boolean; files?: Array<{ rel: string; sha: string }> }
interface UndoTeam { kind: 'team'; from: 'starter' | 'shared'; key: string; projectId: string; projectMade: boolean; hadRoot: boolean; root: string; folder: string; foldersMade: string[]; readme?: { file: string; sha: string }; teamKey?: string; agentKeys: string[] }
interface UndoWorkspace { kind: 'workspace'; id: string; name: string }
interface UndoSkills { kind: 'skills'; ids: string[] }
type UndoRecord = UndoVault | UndoTeam | UndoWorkspace | UndoSkills;
interface StepRecord extends Omit<GuideStep, 'undo'> { sessionId: string; fileSha?: string; yesDelivery?: { key: string; message: string }; record?: UndoRecord }
interface StateFile { lastStartFailure?: GuideView['lastStartFailure']; schemaVersion: number; guide?: GuideRecord; ended: Array<GuideRecord & { endedAt: string; setAsideAt?: string }>; steps: StepRecord[] }

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const list = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0] ?? '');
const empty = (): StateFile => ({ schemaVersion: FILE_VERSION, ended: [], steps: [] });

/** What a proposal input names (setup_propose's arguments, checked again here). */
export interface GuideProposal { kind: GuideStepKind; target?: GuideSetupTarget; why: string; folder?: string; starter?: StarterId; projectName?: string; file?: string }

export class GuideService {
  private state: StateFile;
  private readonly yesRequests = new Map<string, Promise<GuideYesResult>>();
  private readonly confirming = new Set<string>();
  /** Why the file is not changed: written by a newer Agentic OS, or unreadable. */
  private readonly frozen?: string;
  private readonly file: string;

  constructor(private readonly ctx: AppContext) {
    this.file = path.join(ctx.config.dataDir, 'guide', 'state.json');
    let state = empty(), frozen: string | undefined;
    if (fs.existsSync(this.file)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<StateFile>;
        if (typeof raw.schemaVersion !== 'number' || raw.schemaVersion > FILE_VERSION) frozen = `data/guide/state.json was written by a newer Lattice Aspect ("schemaVersion": ${String(raw.schemaVersion)}), so this one leaves it as it is and offers no guide.`;
        else state = { schemaVersion: FILE_VERSION, ...(raw.lastStartFailure && RUNTIME_KEYS.includes(raw.lastStartFailure.runtime) && typeof raw.lastStartFailure.reason === 'string' ? { lastStartFailure: raw.lastStartFailure } : {}), ...(raw.guide ? { guide: raw.guide } : {}), ended: Array.isArray(raw.ended) ? raw.ended.slice(-MAX_ENDED) : [], steps: Array.isArray(raw.steps) ? raw.steps.slice(-MAX_STEPS) : [] };
      } catch (error) { frozen = `data/guide/state.json could not be read (${(error as Error).message.slice(0, 120)}), so it is left as it is and no guide is offered.`; }
    }
    this.state = state;
    this.frozen = frozen;
    // An End was already authorized before a restart. Resume only its safe, custody-checked conclusion; it never starts
    // another runtime, and an unresolved receipt remains visible for the person to recover in Agents.
    if (!this.frozen && this.state.guide?.endingAt) this.scheduleEndCheck(this.state.guide.sessionId);
  }

  private save(change: (s: StateFile) => void): void {
    if (this.frozen) throw coded(`${this.frozen} Nothing was changed.`, 'CONFLICT');
    const next = structuredClone(this.state);
    change(next);
    next.steps = next.steps.slice(-MAX_STEPS);
    next.ended = next.ended.slice(-MAX_ENDED);
    writeDurable(this.file, JSON.stringify(next, null, 1));
    this.state = next;
  }

  /** Offered on this setup: the beginner's view is on (every setup from before it has none, so it sees nothing of this). */
  offered(): boolean { return !this.frozen && !!this.ctx.workspaces.state.prefs.beginner?.on; }

  /** Why the running guide's two tools do nothing now: the beginner's view was turned off, or its runtime's module. */
  toolsOff(sessionId: string): string | undefined {
    if (!this.offered()) return `${this.frozen ?? GUIDE_OFF} The setup guide is off, so its tools do nothing now.`;
    const g = this.current();
    if (g?.sessionId === sessionId && backendOf(g.runtime).localRuntime && !this.ctx.modules.on('local-models')) return `${moduleOffText('local-models')} The setup guide is off, so its tools do nothing now.`;
    return undefined;
  }

  /** Whose account each runtime would guide on, from the app's account routes (read again each time: a route may be chosen
   * while the start form is open). */
  account(runtime: RuntimeKey): GuideAccount {
    const claude = runtimeDetector(this.ctx).lastKnownRuntime('claude');
    return guideAccount(runtime, accountRoutes(this.ctx.config, process.env, claude));
  }

  /**
   * Why a configuration is not the running guide's own (the managed service's configure asks before it applies one): the
   * guide keeps the mode it started in and the narrow settings guideConfig made for it (Review, its network, no locations,
   * MCP servers or tools). Its model and effort may change. End the guide to start one with another scope.
   */
  configureProblem(session: Pick<ManagedSession, 'id'>, next: ManagedConfig): string | undefined {
    const g = this.current();
    if (!g || g.sessionId !== session.id) return undefined;
    if (g.nativeTrusted && this.session(g.sessionId)?.config.model !== next.model)
      return 'End this guide and choose Trusted again to use a different OpenCode provider or model.';
    const problem = (next.access ?? g.access) !== g.access ? `The guide’s settings are fixed, and it runs in ${g.access === 'restricted' ? 'Project Restricted' : 'Standard Local'}.` : guideConfigProblem(g.runtime, next, g.nativeTrusted);
    return problem ? `This agent is the setup guide. ${problem} Nothing was changed; end the guide to start one with another scope.` : undefined;
  }

  private session(id: string): ManagedSession | undefined {
    try { return this.ctx.agents.managed?.get(id); } catch { return undefined; }
  }

  /** The guide that is running: its agent is there and not archived (archiving it in Agents ends it too). */
  private current(): GuideRecord | undefined {
    const g = this.state.guide;
    if (!g) return undefined;
    const s = this.session(g.sessionId);
    return s && !s.archivedAt ? g : undefined;
  }

  /** Completes an already-authorized End without making a GET mutate state. The deadline belongs to the persisted End,
   * not this process: a restart can never give a stuck runtime another five minutes of an indefinite-looking spinner. */
  private scheduleEndCheck(sessionId: string): void {
    const g = this.state.guide;
    if (!g?.endingAt || g.sessionId !== sessionId) return;
    const deadline = Date.parse(g.endingAt) + END_WAIT_MS;
    const timer = setTimeout(() => {
      const current = this.state.guide;
      if (!current?.endingAt || current.sessionId !== sessionId) return;
      const managed = this.ctx.agents.managed, s = this.session(sessionId);
      const stuck = () => {
        // Never archive while custody is uncertain. Keep the managed conversation and its custody evidence untouched,
        // detach it from the guide instead only when the person deliberately chooses the recovery control.
        if (Date.now() < deadline) { this.scheduleEndCheck(sessionId); return; }
        try {
          this.save((st) => {
            if (st.guide?.sessionId !== sessionId || !st.guide.endingAt) return;
            delete st.guide.endingAt;
            st.guide.endProblem = `Lattice Aspect could not confirm that ${RUNTIME_SHORT[st.guide.runtime]} stopped, so this guide stays in Agents with its conversation, and its programs stay in Unfinished programs. Start a new guide to set this one aside. That doesn’t send a message or stop the old one.`;
          });
        } catch { /* A persisted End is retried when the service reopens and the record is writable again. */ }
      };
      try {
        if (s && !s.archivedAt) {
          managed?.reconcileReleasedBeforeSubmission(sessionId);
          if (!managed || managed.unsettledReason(sessionId)) { stuck(); return; }
          managed.archive(sessionId);
        }
        this.finishEnd(current);
      } catch { stuck(); }
    }, Math.min(2500, Math.max(0, deadline - Date.now())));
    timer.unref();
  }

  private finishEnd(g: GuideRecord): void {
    // State can have moved while an owned runtime was stopping; only the same guide is concluded.
    if (this.state.guide?.sessionId !== g.sessionId) return;
    const at = nowIso();
    this.save((st) => {
      if (st.guide?.sessionId !== g.sessionId) return;
      st.ended.push({ ...st.guide, endedAt: at });
      delete st.guide;
      for (const step of st.steps) if (step.sessionId === g.sessionId && step.state === 'proposed') step.state = 'dismissed';
    });
    this.event('guide.ended', `Setup guide on ${RUNTIME_SHORT[g.runtime]} ended. Its conversation is kept with the archived agents.`);
  }

  /** Whether a managed session is the running guide: only its turns get the guide's tools. */
  isGuide(sessionId: string): boolean { return this.current()?.sessionId === sessionId; }

  /** Why the guide's runtime cannot run now (its module off, its program gone), in words. */
  private cannotRun(g: GuideRecord): string | undefined {
    const { backend, localRuntime } = backendOf(g.runtime);
    if (localRuntime && !this.ctx.modules.on('local-models')) return `${moduleOffText('local-models')} Until then this guide waits; End it to start one on another tool.`;
    const why = this.ctx.agents.managed?.activation(backend, 'view');
    return why ? `${RUNTIME_SHORT[g.runtime]} cannot run here now: ${why}` : undefined;
  }

  view(): GuideView {
    const offered = this.offered(), g = this.current();
    return {
      offered,
      ...(!g && this.state.lastStartFailure ? { lastStartFailure: this.state.lastStartFailure } : {}),
      ...(this.frozen ? { off: this.frozen } : !offered ? { off: GUIDE_OFF } : {}),
      ...(g ? { guide: { sessionId: g.sessionId, runtime: g.runtime, access: g.access, ...(g.nativeTrusted ? { nativeTrusted: true as const } : {}), reach: g.reach, startedAt: g.startedAt, greeting: g.greeting, ...(this.cannotRun(g) ? { cannotRun: this.cannotRun(g) } : {}), ...(g.endingAt ? { ending: true as const } : {}), ...(g.endProblem ? { endProblem: g.endProblem } : {}) } } : {}),
      ...(offered && !g ? { accounts: Object.fromEntries(RUNTIME_KEYS.map((k) => [k, this.account(k)])) } : {}),
      steps: g ? this.state.steps.filter((s) => s.sessionId === g.sessionId).map((s) => this.public(s)) : [],
    };
  }

  private public(s: StepRecord): GuideStep {
    const { sessionId: _session, fileSha: _sha, yesDelivery: _yes, record, ...shown } = s;
    return { ...shown, ...(s.state === 'done' && record ? { undo: this.undoable(record) } : {}) };
  }

  /** What setup_state answers (the guide's own read): detection's kept answer, the notes, the starters, the projects, its steps. */
  setupState(sessionId?: string): GuideSetupState {
    const known = runtimeDetector(this.ctx).lastKnown();
    const keys = RUNTIME_KEYS.filter((k) => !k.startsWith('local-') || this.ctx.modules.on('local-models'));
    const status = setupStatus(this.ctx);
    const projects = this.ctx.store.state.projects.filter((p) => !p.archived);
    const steps = this.state.steps.filter((s) => s.sessionId === (sessionId ?? this.current()?.sessionId));
    return {
      ...(known ? { checkedAt: known.checkedAt } : {}),
      // what a tool needs includes the account Agentic OS runs its agents on, where that is not ready (Claude, Codex)
      tools: keys.map((key) => { const r = known?.runtimes.find((x) => x.key === key), account = this.account(key); return { key, name: RUNTIME_SHORT[key], found: !!r?.installed, signedIn: r?.signedIn ?? 'unknown', needs: `${known ? toolNeeds(key, r) : 'Lattice Aspect has not looked for AI tools since it started.'}${account.ready ? '' : ` For agents in Lattice Aspect: ${account.fix}`}` }; }),
      notes: { ...(status.vault.path ? { path: status.vault.path } : {}), readable: status.vault.available, ...(status.vault.saved ? { savedForNextStart: status.vault.saved } : {}) },
      starters: STARTERS.map((s) => ({ id: s.id, name: s.name, what: s.what, folder: s.folder, suggested: suggestedFolder(starterRoot(), s) })),
      projects: projects.slice(0, 12).map((p) => ({ name: p.name, ...(p.rootPath ? { folder: p.rootPath } : {}) })),
      projectCount: projects.length,
      steps: steps.map((s) => ({ id: s.id, kind: s.kind, state: s.state, title: GUIDE_STEP_TITLE[s.kind] })),
    };
  }

  // ---------------------------------------------------------------- start and end

  recordReadFailure({ runtime, stage }: GuideReadFailure): void {
    if (this.frozen || !this.offered() || this.current()) return;
    const reason = stage === 'access' ? 'The access check did not complete. Open the guide and click Retry access check.' : 'The model list could not be confirmed. Check models again, or enter a model your tool supports.';
    if (this.state.lastStartFailure?.runtime === runtime && this.state.lastStartFailure.reason === reason) return;
    this.save(state => { state.lastStartFailure = { runtime, at: new Date().toISOString(), reason }; });
  }

  async start(input: GuideStartInput): Promise<GuideView> {
    try {
      const view = await this.startGuide(input);
      if (!this.frozen && this.state.lastStartFailure) this.save(state => { delete state.lastStartFailure; });
      return view;
    } catch (error) {
      if (!this.frozen && this.offered() && !this.current()) {
        const reason = diagnosticPrivacy(redactSecrets(error instanceof Error ? error.message : 'The guide could not start.')).slice(0, 500);
        this.save(state => { state.lastStartFailure = { runtime: input.runtime, at: new Date().toISOString(), reason }; });
      }
      throw error;
    }
  }

  private async startGuide(input: GuideStartInput): Promise<GuideView> {
    if (this.frozen) throw coded(this.frozen, 'CONFLICT');
    if (!this.offered()) throw coded(GUIDE_OFF, 'CONFLICT');
    const managed = this.ctx.agents.managed;
    if (!managed) throw coded('Managed agents are not available in this build, so no guide can start. Nothing was made.', 'UNAVAILABLE');
    const live = this.current();
    if (live) {
      if (live.key === input.key && live.runtime === input.runtime && live.nativeTrusted === input.nativeTrusted) return this.view();
      throw coded('A setup guide is already running. End it first to start one on another tool. Nothing was made.', 'CONFLICT');
    }
    const { backend, localRuntime } = backendOf(input.runtime);
    if (localRuntime && !this.ctx.modules.on('local-models')) throw coded(`${moduleOffText('local-models')} Nothing was made.`, 'MODULE_OFF');
    const known = runtimeDetector(this.ctx).lastKnown();
    if (!known) throw coded('Lattice Aspect has not looked for AI tools since it started. Click Check again on the first screen, then start the guide. Nothing was made.', 'CONFLICT');
    if (!known.runtimes.find((r) => r.key === input.runtime)?.installed) throw coded(`${RUNTIME_SHORT[input.runtime]} was not found on this PC when Lattice Aspect last looked. Choose a tool it found, or click Check again. Nothing was made.`, 'CONFLICT');
    // whose account: the app's own route for it (Claude, Codex), said in the band and the form before this click
    const account = this.account(input.runtime);
    if (!account.ready) throw coded(`${account.fix} Nothing was made.`, 'UNAVAILABLE');
    if (input.runtime === 'opencode' && !input.nativeTrusted && !input.model.startsWith('lattice-local-'))
      throw coded('Choose a running local model or select Trusted to use your native OpenCode provider. Nothing was made.', 'UNAVAILABLE');
    // the managed service's own word on whether this runtime can run here now (as New agent hears it)
    const unavailable = managed.activation(backend, 'admission');
    if (unavailable) throw coded(`${RUNTIME_SHORT[input.runtime]} cannot run here now: ${unavailable} Nothing was made.`, 'UNAVAILABLE');
    const mode = GUIDE_RUNTIMES[input.runtime].modes.find((m) => m.access === input.access);
    if (!mode) throw coded(`${RUNTIME_SHORT[input.runtime]} does not guide in that mode. Nothing was made.`, 'BAD_REQUEST');
    // The start form and creation both read the managed service's normal cached measurement.  Do not make a guide Start
    // rerun Codex's marker-file self-test (including for Standard Local); Check again remains the explicit fresh check.
    const measured = await managed.accessModes(backend), measuredMode = measured.find((m) => m.mode === mode.access);
    const modeReason = measuredMode?.reason?.replace(/[.。]+$/, '');
    if (!measuredMode?.available) throw coded(`${RUNTIME_SHORT[input.runtime]} cannot run in ${mode.access === 'restricted' ? 'Project Restricted' : 'Standard Local'} on this PC${modeReason ? `: ${modeReason}` : ''}. Choose an available mode, then start the guide. Nothing was made.`, 'UNAVAILABLE');
    // accessModes is asynchronous. Another authorized Start can have made or ended a guide while that check was running;
    // make the same state checks again immediately before the first creation side effect.
    if (this.frozen) throw coded(this.frozen, 'CONFLICT');
    if (!this.offered()) throw coded(GUIDE_OFF, 'CONFLICT');
    const current = this.current();
    if (current) {
      if (current.key === input.key && current.runtime === input.runtime && current.nativeTrusted === input.nativeTrusted) return this.view();
      throw coded('A setup guide is already running. End it first to start one on another tool. Nothing was made.', 'CONFLICT');
    }
    const activationAfterCheck = managed.activation(backend, 'admission');
    if (this.state.ended.some(guide => guide.key === input.key)) throw coded('That setup guide has ended. Start a fresh guide to continue.', 'CONFLICT');
    if (activationAfterCheck) throw coded(`${RUNTIME_SHORT[input.runtime]} cannot run here now: ${activationAfterCheck} Nothing was made.`, 'UNAVAILABLE');
    if (input.expectedSubscription) {
      const current = accountRoutes(this.ctx.config, process.env, runtimeDetector(this.ctx).lastKnownRuntime('claude'));
      const supported = input.runtime === 'codex' && input.expectedSubscription === 'chatgpt' || input.runtime === 'claude' && input.expectedSubscription === 'subscription';
      if (!supported || current[input.runtime as 'claude' | 'codex'].current?.id !== input.expectedSubscription || !this.account(input.runtime).ready)
        throw coded('The selected subscription changed. Review the account before starting. Nothing was made.', 'CONFLICT');
    }
    const config = guideConfig(input.runtime, mode, { nativeTrusted: input.nativeTrusted, model: input.model, ...(input.effort ? { effort: input.effort } : {}), ...(input.endpoint ? { endpoint: input.endpoint } : {}) });
    const parsed = configSchema.safeParse(config);
    if (!parsed.success) throw coded(`The guide’s settings are not complete: ${parsed.error.issues[0]?.message ?? 'they could not be read'}. Nothing was made.`, 'BAD_REQUEST');
    const wide = guideConfigProblem(input.runtime, config, input.nativeTrusted);
    if (wide) throw coded(`${wide} Nothing was made.`, 'BAD_REQUEST');
    const listed = managed.knownModels(backend);
    if (backend !== 'opencode' && listed && !listed.includes(config.model)) throw coded(`${RUNTIME_SHORT[input.runtime]} does not list the model “${config.model}”. Choose one from its list. Nothing was made.`, 'BAD_REQUEST');
    if (localRuntime === 'strata') {
      const servers = usableEndpoints(this.ctx);
      if (!servers.length) throw coded('No Local model server is set up on this PC, so Local · Strata cannot guide. Choose another tool, or set up a server first. Nothing was made.', 'CONFLICT');
      if (config.localEndpoint && !servers.some((e) => e.id === config.localEndpoint)) throw coded(`The Local server “${config.localEndpoint}” is not set up on this PC. Nothing was made.`, 'BAD_REQUEST');
    }
    // the managed service's own rule decides how it reaches the tools; the row says the same (server/__tests__/setup-guide.test.ts)
    const reach = takesAppTools({ provider: backend, config }) && !appToolsAsk(backend, config) ? mode.reach : 'buttons';
    const state = this.setupState('none');
    const greeting = (input.nativeTrusted ? 'Your OpenCode guide is using the Trusted route you chose. ' + OPENCODE_TRUSTED_DISCLOSURE + '\n' : '') + guideGreeting(input.runtime, reach, state);
    const session = managed.create({ idempotencyKey: `guide:${input.key}`, provider: backend, title: 'Setup guide', config });
    // what was made is the guide's own configuration and nothing wider (the managed service stamps what it stores)
    const made = guideConfigProblem(input.runtime, session.config, input.nativeTrusted);
    if (made) {
      try { managed.withdraw(session.id, new Set()); } catch { /* it was never used; the record says what is left */ }
      throw coded(`${made} The guide was not started.`, 'CONFLICT');
    }
    try {
      managed.context(session.id, [], guideBrief(input.runtime, reach, greeting, state) + (input.nativeTrusted ? "\nYou are on a Trusted native route. Use the app’s setup proposals for changes. Never use native tools to carry out a setup step ahead of the person’s approval." : ''));
    } catch (error) {
      try { managed.withdraw(session.id, new Set()); } catch { /* it was never used; the record says what is left */ }
      throw coded(`The guide could not be given its instructions (${(error as Error).message}). Nothing was started.`, 'UNAVAILABLE');
    }
    try {
      this.save((s) => { s.guide = { key: input.key, sessionId: session.id, runtime: input.runtime, access: mode.access, ...(input.nativeTrusted ? { nativeTrusted: true } : {}), reach, startedAt: nowIso(), greeting }; });
    } catch (error) {
      try { managed.withdraw(session.id, new Set()); } catch { /* never used */ }
      throw error;
    }
    const draftKey = 'conversation:' + session.key;
    if (!this.ctx.drafts.get(draftKey)) this.ctx.drafts.put(draftKey, 'conversation', 'What can we set up together?');
    this.event('guide.started', `Setup guide made on ${RUNTIME_SHORT[input.runtime]} (${mode.access === 'restricted' ? 'Project Restricted' : 'Standard Local'}, ${input.nativeTrusted ? 'Trusted native OpenCode' : 'Review'}): made, not started; nothing was sent.`);
    return this.view();
  }

  /** Ends the running guide: its agent is archived (its conversation is kept) and its open steps are set aside. */
  end(): GuideView {
    const g = this.state.guide;
    if (!g) return this.view();
    const managed = this.ctx.agents.managed, s = this.session(g.sessionId);
    managed?.reconcileReleasedBeforeSubmission(g.sessionId);
    if (s && !s.archivedAt && managed?.unsettledReason(g.sessionId)) {
      if (g.endingAt) { this.scheduleEndCheck(g.sessionId); return this.view(); } // one End request owns one interrupt and one bounded continuation
      this.save((st) => { if (st.guide?.sessionId === g.sessionId) { st.guide.endingAt = nowIso(); delete st.guide.endProblem; } });
      // This is the person's one End press. Interrupt has the managed service's bounded, ownership-checked stop path; the
      // continuation archives only after that same service releases custody; ordinary guide reads never mutate it.
      void managed.interrupt(g.sessionId, 'ending the setup guide').catch(() => undefined).finally(() => this.scheduleEndCheck(g.sessionId));
      return this.view();
    }
    if (s && !s.archivedAt) {
      try { managed!.archive(g.sessionId); } catch (error) { throw coded(`The guide could not be ended safely: ${(error as Error).message}`, (error as { code?: string }).code ?? 'CONFLICT'); }
    }
    this.finishEnd(g);
    return this.view();
  }

  /** Sets aside only the exact guide whose End is still pending or reached its bounded recovery. Its managed session is
   * deliberately neither stopped nor archived: the already-requested bounded interrupt continues, while its conversation
   * and unresolved custody record stay available in Agents. The next guide still needs the person's explicit Start click. */
  setAside(sessionId: string): GuideView {
    const g = this.state.guide;
    if (!g || g.sessionId !== sessionId || (!g.endingAt && !g.endProblem)) throw coded('That guide is no longer waiting for recovery. Nothing was changed.', 'CONFLICT');
    const at = nowIso();
    this.save((st) => {
      if (!st.guide || st.guide.sessionId !== sessionId || (!st.guide.endingAt && !st.guide.endProblem)) throw coded('That guide is no longer waiting for recovery. Nothing was changed.', 'CONFLICT');
      st.ended.push({ ...st.guide, endedAt: at, setAsideAt: at });
      delete st.guide;
    });
    this.event('guide.set-aside', `Setup guide on ${RUNTIME_SHORT[g.runtime]} was set aside because the app couldn’t confirm it stopped. Its conversation stays in Agents, and its programs stay in Unfinished programs. No message was sent.`);
    return this.view();
  }

  // ---------------------------------------------------------------- proposals (the guide's own tool)

  /** A step the guide proposes: checked now, recorded as waiting for the person. Writes nothing. Returns what the guide is told. */
  async propose(sessionId: string, input: GuideProposal): Promise<string> {
    if (!this.isGuide(sessionId)) throw coded('Only the running setup guide can propose setup steps.', 'FORBIDDEN');
    const off = this.toolsOff(sessionId);
    if (off) throw coded(off, 'CONFLICT');
    const waiting = () => this.state.steps.filter((s) => s.sessionId === sessionId && s.state === 'proposed').length;
    if (waiting() >= MAX_OPEN) throw coded(`${waiting()} steps are already waiting for the person. Wait until they confirm or set one aside before proposing another.`, 'CONFLICT');
    const step = await this.check(input);
    // checked again after the folder was looked at: another proposal may have arrived meanwhile, or the guide ended
    if (!this.isGuide(sessionId)) throw coded('Only the running setup guide can propose setup steps.', 'FORBIDDEN');
    if (waiting() >= MAX_OPEN) throw coded(`${waiting()} steps are already waiting for the person. Wait until they confirm or set one aside before proposing another.`, 'CONFLICT');
    const record: StepRecord = { ...step, id: randomUUID().replace(/-/g, '').slice(0, 16), sessionId, state: 'proposed', at: nowIso(), why: input.why.trim().slice(0, 400) };
    this.save((s) => { s.steps.push(record); });
    return `Proposed: “${GUIDE_STEP_TITLE[record.kind]}” (step ${record.id}). It waits on the person’s screen as a card that says what it will write; only they can confirm it, and you cannot. Tell them it is there; setup_state shows when it is done.`;
  }

  /**
   * Why a path the guide named is not an ordinary local path on this PC, judged before anything on the disk is asked about
   * it (the rule of the 2026-11-10 review, server/lib/paths.ts, and the starters' folderRules): a drive path, names Windows
   * accepts, no network, device or short name (supportedManagedPath), and a drive of this PC: a mapped network drive is
   * refused from this PC's own table of drives (driveTargets: subst and net use, which contact no host), then the drive's
   * root is asked as the starters ask it (driveProblem: once in a while, on a worker thread with a time limit, never the
   * path named). A network path (\\host\share, its WebDAV form \\host@SSL\..., \\?\UNC\...) or a device path
   * is refused by its spelling, so naming one never makes this process open a connection to that host or look its name up.
   */
  private async pathProblem(raw: string): Promise<string | undefined> {
    const drive = process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(raw) : path.posix.isAbsolute(raw);
    if (!drive) return `${raw} is not a full path on a drive of this PC. Give the full path, starting at a drive (such as C:\\Users\\you\\Documents). A network or device path is not used.`;
    const named = folderNameProblem(raw);
    if (named) return named;
    if (!supportedManagedPath(raw)) return `${raw} is not an ordinary path on this PC (a network path, a device or a short name). Name one on a local drive.`;
    const abs = path.resolve(raw), letter = path.parse(abs).root.slice(0, 1).toUpperCase();
    // a drive letter that stands for another host's share, from this PC's own table of drives (net use: it contacts no host)
    if (/^[\\/]{2}/.test(driveTargets().get(letter) ?? '')) return `${letter}: is a network drive, not a drive of this PC. Name a folder on a local drive.`;
    return driveProblem(abs);
  }

  /** What a step will write, checked against the disk and the stores as they are now. Throws the reason when it cannot be made. */
  private async check(input: GuideProposal): Promise<Omit<StepRecord, 'id' | 'sessionId' | 'state' | 'at'>> {
    const refuse = (text: string) => coded(`${text.replace(/ Nothing was (saved|made)\.$/, '')} No step was proposed.`, 'BAD_REQUEST');
    if (input.kind === 'review-setup') {
      if (!input.target || !GUIDE_SETUP_TARGETS.includes(input.target)) throw refuse('Choose a supported tool or setup.');
      if (input.folder || input.file || input.projectName || input.starter) throw refuse('The setup screen owns the folder and files.');
      const choice = guideSetupChoice(input.target);
      if (choice.panel && !this.ctx.modules.on(choice.panel)) throw refuse('This setup’s module is turned off. Open Settings to review it.');
      return { kind: input.kind, target: input.target, writes: [choice.label, choice.description, 'Reviewing this step downloads zero bytes. You choose whether to proceed in the setup screen.'] };
    }
    if (input.kind === 'vault-existing' || input.kind === 'vault-starter') {
      if (!input.folder?.trim()) throw refuse('Name the folder by its full path (such as C:\\Users\\you\\Documents\\Notes).');
      const folder = input.folder.trim().replace(/^"(.*)"$/, '$1');
      // its spelling first: nothing below opens a path that is not an ordinary local one
      const spelled = await this.pathProblem(folder);
      if (spelled) throw refuse(spelled);
      // a link on the way is followed only to a local target (localManagedPath looks at each link before it follows it)
      if (!localManagedPath(path.resolve(folder), true)) throw refuse(`${folder} cannot be used: it could not be read, or a link on the way leads off this PC.`);
      let abs: string;
      try { abs = checkVaultFolder({ kind: input.kind === 'vault-existing' ? 'existing' : 'starter', folder }); } catch (error) { throw refuse((error as Error).message); }
      const own = this.protectedProblem(abs);
      if (own) throw refuse(own);
      const status = setupStatus(this.ctx), before = status.vault.saved ?? status.vault.path;
      if (before && path.resolve(before).toLowerCase() === abs.toLowerCase()) throw refuse(`${abs} is already your notes folder.`);
      const replaces = before ? ` It replaces ${before} as your notes folder.` : '';
      if (input.kind === 'vault-existing') {
        return { kind: input.kind, folder: abs, writes: [`data/config.json: "vaultPath" becomes ${abs}. The file is copied beside it first.${replaces}`, `Nothing in ${abs} is changed, moved or added.`, 'Lattice Aspect reads your notes from there from its next start.'] };
      }
      let st: fs.Stats | undefined;
      try { st = fs.statSync(abs); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(`${abs} could not be read.`); }
      if (st && !st.isDirectory()) throw refuse(`${abs} is a file, not a folder.`);
      if (st && fs.readdirSync(abs).length) throw refuse(`${abs} is not empty. A starter notes folder is made in an empty or new folder.`);
      const exists = !!st;
      return { kind: input.kind, folder: abs, writes: [`${exists ? 'Writes into the empty folder' : 'Makes the folder'} ${abs} and ${STARTER_NOTES.length} starter notes in it: ${list(STARTER_NOTES.map((n) => n.path))}.`, `data/config.json: "vaultPath", "vault.layout" and "vaultLayout" are set to read it. The file is copied beside it first.${replaces}`, 'Lattice Aspect reads your notes from there from its next start.'] };
    }
    if (input.kind === 'starter-project') {
      const s = input.starter ? starterOf(input.starter) : undefined;
      if (!s) throw refuse(`Name a starter: ${STARTERS.map((x) => `${x.id} (${x.name})`).join(', ')}.`);
      const name = (input.projectName?.trim() || s.projectName).slice(0, 120);
      const folder = (input.folder?.trim() || suggestedFolder(starterRoot(), s)).replace(/^"(.*)"$/, '$1');
      if (!folder) throw refuse(`${s.name} works on a folder that already holds the code: name it by its full path.`);
      // its spelling first, then the starters' own folder rules (folderRules: the work-location rules, not a whole drive or
      // a home folder, a folder of this PC), as the starter's form checks it: a folder they refuse is not proposed
      const spelled = await this.pathProblem(folder);
      if (spelled) throw refuse(spelled);
      const state = await folderState(this.ctx, s, folder);
      if (state.state === 'refused') throw refuse(state.reason);
      return { kind: input.kind, starter: s.id, projectName: name, folder, writes: [] };
    }
    const file = input.file?.trim().replace(/^"(.*)"$/, '$1');
    if (!file) throw refuse('Name the setup file by its full path (such as C:\\Users\\you\\Downloads\\team.json).');
    const spelled = await this.pathProblem(file);
    if (spelled) throw refuse(spelled);
    const read = this.readShare(file, refuse);
    const check = read.check;
    const shown = check.shown.map((t) => ({ ...t, text: t.text }));
    if (Buffer.byteLength(JSON.stringify(shown)) > MAX_SHOWN_BYTES) throw refuse('This file carries more text than a card shows. Open it with Settings › Shared setups › Import, which shows every text it carries before anything is made.');
    const writes = [...check.says, ...(check.kind === 'team' ? ['Confirming opens the team’s form: there you choose a tool for each role from those on this PC and tick that you trust them. Nothing is sent to any agent.'] : [])];
    return { kind: 'import-file', file: read.abs, fileSha: read.sha, share: { kind: check.kind, name: check.name, says: check.says, shown }, writes };
  }

  /** The starter step's sentence is read when the page shows it (the folder may change meanwhile). */
  private async starterWrites(step: StepRecord): Promise<string[]> {
    const s = step.starter ? starterOf(step.starter) : undefined;
    if (!s || !step.folder) return [];
    const state = await folderState(this.ctx, s, step.folder);
    return this.projectWrites(step, state);
  }

  private projectWrites(step: StepRecord, state: FolderState): string[] {
    const s = starterOf(step.starter!)!;
    const place = starterSays(s, state, [], true).replace(/ No AI tool was chosen.*$/, '').replace(/\.$/, '');
    return state.state === 'refused' ? [place] : [`${place}, named “${step.projectName ?? s.projectName}”.`, 'For a folder already within your project roots, typing yes creates only the shown local project. It creates no team or agent and grants no permissions. Confirming opens the starter’s form: there you choose a team of agents for it from the tools on this PC (made, not started) and tick that you trust them. Nothing is sent to any agent.'];
  }

  /** The view, with each waiting starter step's sentence read from its folder as it is now. */
  async viewNow(by?: string): Promise<GuideView> {
    const view = this.view();
    for (const step of view.steps) {
      if (step.kind !== 'starter-project' || step.state !== 'proposed') continue;
      const record = this.state.steps.find((s) => s.id === step.id);
      if (record) step.writes = await this.starterWrites(record);
    }
    const pending = view.steps.filter(s => s.state === 'proposed');
    if (by && view.offered && view.guide && !view.guide.ending && pending.length === 1) {
      const step = this.state.steps.find(s => s.id === pending[0]!.id)!;
      const revision = await this.shownRevision(step, by, pending[0]!.writes);
      if (revision) pending[0]!.yesRevision = revision;
    }
    return view;
  }

  /** Bind the owner's displayed action to its actual local destination, including replacement at the same spelling. */
  private revision(step: StepRecord, by: string, writes: string[], project?: FolderState): string | undefined {
    const folder = step.folder;
    if (!folder || !localManagedPath(folder, true)) return;
    const resolved = realpathLenient(folder);
    if (project && (project.state === 'refused' || !this.ctx.config.roots.some(root => isInside(root, resolved)))) return;
    let ancestor = resolved;
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    const stat = fs.statSync(ancestor, { bigint: true });
    return sha(JSON.stringify([by, step.sessionId, step.id, step.at, step.kind, step.why, step.projectName, step.starter,
      writes, project ? undefined : readConfigFile(this.ctx.config.dataDir).config.vaultPath, folder, resolved, ancestor, String(stat.ino), String(stat.birthtimeNs), ancestor === resolved ? String(stat.mtimeNs) : null, project]));
  }

  private async shownRevision(step: StepRecord, by: string, writes: string[]): Promise<string | undefined> {
    try {
      if (step.kind === 'starter-project') {
        const s = starterOf(step.starter!);
        if (!s) return;
        const state = await folderState(this.ctx, s, step.folder!);
        if (JSON.stringify(this.projectWrites(step, state)) !== JSON.stringify(writes)) return;
        return this.revision(step, by, writes, state);
      }
      if (step.kind !== 'vault-existing' && step.kind !== 'vault-starter') return;
      const checked = await this.check({ kind: step.kind, folder: step.folder, why: step.why ?? '' });
      if (JSON.stringify(checked.writes) === JSON.stringify(writes)) return this.revision(step, by, writes);
    } catch { /* An unreadable or changed destination always needs a new review. */ }
    return undefined;
  }

  /** Only the authenticated owner-composer route calls this. Step tools and runtime events cannot submit a yes. */
  composerYes(input: GuideYesInput, by: string): Promise<GuideYesResult> {
    const key = sha(JSON.stringify([by, input.sessionId, input.key]));
    const active = this.yesRequests.get(key);
    if (active) return active;
    const work = this.decideYes(input, by, key).finally(() => this.yesRequests.delete(key));
    this.yesRequests.set(key, work);
    return work;
  }

  private async decideYes(input: GuideYesInput, by: string, key: string): Promise<GuideYesResult> {
    const file = path.join(path.dirname(this.file), 'composer', key + '.json');
    const choose = { confirmed: false, message: 'Choose the current proposal on its card. Nothing was confirmed by this message.' };
    const session = this.session(input.sessionId);
    const draft = () => session && managedDraft(this.ctx.drafts, session.key);
    const ownedDraft = () => {
      const d = draft();
      return d && !d.handoffDispatchId && d.version === input.draftVersion && isGuideYes(d.text) && d.text.trim() === input.text.trim();
    };
    const clear = () => { if (session && ownedDraft()) this.ctx.drafts.remove('conversation:' + session.key); };
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as GuideYesResult;
      const done = this.state.steps.find(s => s.yesDelivery?.key === key);
      clear();
      return done?.yesDelivery && !saved.confirmed ? { confirmed: true, message: done.yesDelivery.message } : saved;
    }
    // Record the delivery before any change. A crash can require review, but cannot repeat a write.
    writeDurable(file, JSON.stringify(choose));
    const pending = () => this.state.steps.filter(s => s.sessionId === input.sessionId && s.state === 'proposed');
    const step = pending()[0];
    const current = () => !!step && this.offered() && this.current()?.sessionId === input.sessionId && !this.current()?.endingAt && !this.current()?.endProblem &&
      !this.toolsOff(input.sessionId) && pending().length === 1 && pending()[0]?.id === step.id && !!ownedDraft();
    if (!step || !input.shown || !isGuideYes(input.text) || !current()) { clear(); return choose; }
    const writes = step.kind === 'starter-project' ? await this.starterWrites(step) : step.writes;
    if (await this.shownRevision(step, by, writes) !== input.shown || !current()) { clear(); return choose; }
    const guard = (state?: FolderState) => {
      if (!current() || this.revision(step, by, writes, state) !== input.shown) throw coded(choose.message, 'STALE');
    };
    const project = step.kind === 'starter-project';
    // A lost process between a filesystem write and the step's completion record leaves an uncertain outcome.
    writeDurable(file, JSON.stringify({ confirmed: false, message: 'Confirmation was interrupted. Check the folder and the current card before choosing again.' }));
    try {
      await this.confirm(step.id, project ? { name: step.projectName, folder: step.folder, members: [], trust: false, key: step.id } : {}, by, guard, key);
    } catch (e) {
      if (!['CONFLICT', 'STALE', 'BAD_REQUEST', 'FORBIDDEN'].includes((e as { code?: string }).code ?? '')) throw e;
      writeDurable(file, JSON.stringify(choose)); clear(); return choose;
    }
    const result = { confirmed: true, message: this.state.steps.find(s => s.id === step.id)!.result! };
    writeDurable(file, JSON.stringify(result));
    clear();
    return result;
  }

  /** Folders Agentic OS keeps to itself: its data, its code, its indexes. */
  private protectedProblem(abs: string, share = false): string | undefined {
    const { dataDir, appRoot, indexesDir } = this.ctx.config;
    const real = realpathLenient(abs);
    for (const own of [dataDir, indexesDir, ...(share && sourceCheckoutRoot(appRoot) ? [] : [appRoot])].map(p => realpathLenient(p))) {
      if (isInside(own, real) || isInside(real, own)) return `${abs} is or holds one of Lattice Aspect’s own folders. Choose a folder of your own, such as one in Documents.`;
    }
    return undefined;
  }

  /** A setup file the guide named, read once and checked as an import checks it. Its text is never told to the guide. */
  private readShare(file: string, refuse: (t: string) => Error): { abs: string; sha: string; share: ShareFile; check: ShareCheck } {
    if (!/^[a-z]:[\\/]/i.test(file) || !supportedManagedPath(file) || folderNameProblem(file)) throw refuse(`${file} is not an ordinary file path on this PC. Give its full path, starting at a drive.`);
    if (!/\.json$/i.test(file)) throw refuse('A shared setup file ends in .json.');
    // where it is and what it is called are checked on the path as named before its real path is asked for, so a refusal
    // says the same whether or not a file is there: the guide learns nothing of what is in a protected place
    const place = (at: string) => looksLikeSecretPath(at) || !!this.ctx.agents.managed?.workLocationProblemAhead(path.dirname(at)) || !!this.protectedProblem(at, true);
    const elsewhere = 'Lattice Aspect does not read files in that place: it is one of its own or your AI tools’ folders, holds one, or the name looks like it holds credentials. Put the file in Downloads or Documents and name it there.';
    const named = path.resolve(file);
    if (place(named)) throw refuse(elsewhere);
    // its real path, following a link on the way only to a local target (each link is looked at before it is followed)
    const real = localManagedPath(named);
    if (!real) throw refuse(`${file} was not found on this PC.`);
    // and its place again where it really is (a link on the way may lead into one of those places)
    if (real.toLowerCase() !== named.toLowerCase() && place(real)) throw refuse(elsewhere);
    const st = fs.statSync(real);
    if (!st.isFile()) throw refuse(`${file} is not a file.`);
    if (st.size > SHARE_LIMITS.bytes) throw refuse(`${file} is larger than ${SHARE_LIMITS.bytes / 1024 / 1024} MB, so it is not a shared setup.`);
    const text = fs.readFileSync(real);
    let raw: unknown;
    try { raw = JSON.parse(text.toString('utf8')); } catch { throw refuse(`${file} is not a shared Lattice Aspect setup.`); }
    const loaded = loadShare(raw, text.length);
    if (!loaded.file) throw refuse(`${file} cannot be imported: ${loaded.problems.slice(0, 3).join(' ')}`);
    return { abs: real, sha: sha(text), share: loaded.file, check: checkShare(this.ctx, loaded.file, installedRuntimes(runtimeDetector(this.ctx).lastKnown())) };
  }

  /** A waiting import step's file as it is now, for the team's form (refused when it changed since it was proposed). */
  shareOf(id: string): ShareCheck {
    const step = this.waiting(id);
    if (step.kind !== 'import-file' || !step.file) throw coded('This step does not import a file.', 'BAD_REQUEST');
    const read = this.readShare(step.file, (t) => coded(t.replace(/ No step was proposed\.$/, ''), 'CONFLICT'));
    if (read.sha !== step.fileSha) throw coded(`${step.file} changed since your guide proposed it. Set this step aside and ask the guide to propose it again, so you see what it holds now.`, 'CONFLICT');
    return read.check;
  }

  private waiting(id: string): StepRecord {
    const step = this.state.steps.find((s) => s.id === id);
    if (!step) throw coded('No such step.', 'NOT_FOUND');
    if (!this.isGuide(step.sessionId)) throw coded('This step’s guide has ended, so the step is not made. Nothing was changed.', 'CONFLICT');
    if (step.state !== 'proposed') throw coded(`This step is ${step.state === 'done' ? 'already done' : step.state === 'undone' ? 'taken back' : 'set aside'}. Nothing was changed.`, 'CONFLICT');
    return step;
  }

  /** Sets a waiting step aside: nothing is written. */
  dismiss(id: string): GuideView {
    if (this.confirming.has(id)) throw coded('This step is already being confirmed.', 'CONFLICT');
    this.waiting(id);
    this.save((s) => { const step = s.steps.find((x) => x.id === id)!; step.state = 'dismissed'; step.result = 'Set aside: nothing was written.'; });
    return this.view();
  }

  // ---------------------------------------------------------------- confirm (the person's own, from the page)

  async confirm(id: string, raw: unknown, by: string, guard?: (state?: FolderState) => void, yesKey?: string): Promise<GuideView> {
    if (this.confirming.has(id)) throw coded('This step is already being confirmed.', 'CONFLICT');
    this.confirming.add(id);
    try { return await this.applyStep(id, raw, by, guard, yesKey); }
    finally { this.confirming.delete(id); }
  }

  private async applyStep(id: string, raw: unknown, by: string, guard?: (state?: FolderState) => void, yesKey?: string): Promise<GuideView> {
    const step = this.waiting(id);
    const done = (result: string, record?: UndoRecord, made?: GuideStep['made']) => {
      this.save((s) => { const x = s.steps.find((y) => y.id === id)!; x.state = 'done'; x.doneAt = nowIso(); x.result = result; if (yesKey) x.yesDelivery = { key: yesKey, message: result }; x.record = record; if (made) x.made = made; });
      this.event('guide.step.done', `Setup guide step confirmed by you: ${GUIDE_STEP_TITLE[step.kind]}. ${result}`.slice(0, 1500));
      return this.view();
    };
    const noBody = () => { if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Object.keys(raw as object).length)) throw coded('This step takes nothing more to confirm.', 'BAD_REQUEST'); };
    if (step.kind === 'review-setup' && step.target) {
      noBody();
      const choice = guideSetupChoice(step.target);
      if (choice.panel && !this.ctx.modules.on(choice.panel)) throw coded('This setup’s module is turned off.', 'CONFLICT');
      return done('You approved reviewing ' + choice.label + '. Installation is confirmed separately by its setup screen.');
    }
    if (step.kind === 'vault-existing' || step.kind === 'vault-starter') {
      noBody();
      const starter = step.kind === 'vault-starter', folder = step.folder!;
      const before = readConfigFile(this.ctx.config.dataDir).config as { vaultPath?: unknown; vault?: { layout?: unknown }; vaultLayout?: unknown };
      const prior = { vaultPath: before.vaultPath, layout: before.vault?.layout, areas: before.vaultLayout };
      const rootMade = starter && !fs.existsSync(folder);
      guard?.();
      const r = saveVaultChoice(this.ctx, { kind: starter ? 'starter' : 'existing', folder }, { by: 'setup-guide' });
      const files = (r.created ?? []).map((rel) => { try { return { rel, sha: sha(fs.readFileSync(path.join(r.path, ...rel.split('/')))) }; } catch { return { rel, sha: '' }; } });
      return done(r.message, { kind: 'vault', starter, folder: r.path, prior, ...(starter ? { root: r.path, rootMade, files } : {}) });
    }
    const team = (): GuideTeamInput => {
      const parsed = guideTeamSchema.safeParse(raw);
      if (!parsed.success) throw coded(`The team’s form is not complete: ${parsed.error.issues[0]?.message ?? 'it could not be read'}. Nothing was made.`, 'BAD_REQUEST');
      return parsed.data;
    };
    const made = async (from: 'starter' | 'shared', input: GuideTeamInput, work: () => Promise<StarterResult>) => {
      const typed = path.resolve(input.folder.replace(/^"(.*)"$/, '$1'));
      const missing: string[] = [];
      for (let d = typed; !fs.existsSync(d) && d !== path.dirname(d); d = path.dirname(d)) missing.push(d);
      const roots = new Set(this.ctx.config.roots.map((r) => r.toLowerCase()));
      const r = await oneAtATime(this.ctx, work);
      const root = path.resolve(r.project.rootPath);
      const readmeFile = path.join(r.folder.path, 'README.md');
      const readme = r.folder.readme === 'written' ? (() => { try { return { file: readmeFile, sha: sha(fs.readFileSync(readmeFile)) }; } catch { return undefined; } })() : undefined;
      const shape = from === 'starter' ? starterOf(step.starter!)! : undefined;
      const roleKeys = input.members.map((m) => m.role);
      const record: UndoTeam = { kind: 'team', from, key: input.key, projectId: r.project.id, projectMade: r.project.made, hadRoot: roots.has(root.toLowerCase()), root, folder: r.folder.path, foldersMade: r.folder.made ? missing : [], ...(readme ? { readme } : {}), ...(r.team ? { teamKey: `${from}:${input.key}` } : {}), agentKeys: r.team ? roleKeys.filter((k) => !shape || shape.roles.some((x) => x.key === k)).map((k) => `${from}:${input.key}:${k}`) : [] };
      return done(r.message, record, { projectId: r.project.id, ...(r.team ? { team: { id: r.team.id, name: r.team.name, ...(r.team.roomId ? { roomId: r.team.roomId } : {}) } } : {}) });
    };
    if (step.kind === 'starter-project') {
      const input = team();
      const { objective: _o, firstMessage: _f, ...rest } = input;
      return made('starter', input, () => createStarter(this.ctx, { ...rest, starter: step.starter! }, guard));
    }
    // import-file: the file read again, and refused when it changed since the card showed it
    const read = this.readShare(step.file!, (t) => coded(t.replace(/ No step was proposed\.$/, ' Nothing was made.'), 'CONFLICT'));
    if (read.sha !== step.fileSha) throw coded(`${step.file} changed since your guide proposed it, so nothing was made. Set this step aside and ask the guide to propose it again.`, 'CONFLICT');
    const file = read.share;
    if (file.kind === 'team') {
      const input = team();
      const { objective, firstMessage, ...shape } = input;
      return made('shared', input, () => createFromShape(this.ctx, file.team, shape, { from: 'shared', label: file.name, ...(objective !== undefined ? { objective } : {}), ...(firstMessage !== undefined ? { firstMessage } : {}) }));
    }
    noBody();
    if (file.kind === 'workspace') {
      const r = importWorkspace(this.ctx, file);
      return done(r.message, { kind: 'workspace', id: r.workspace.id, name: r.workspace.name }, { workspaceId: r.workspace.id });
    }
    const r = importSkills(this.ctx, file, by);
    return done(r.message, { kind: 'skills', ids: r.added });
  }

  // ---------------------------------------------------------------- undo

  /** Whether a made step can be taken back now, and why not (read cheaply from the stores and the disk). */
  private undoable(r: UndoRecord): { possible: boolean; why?: string } {
    try { this.undoProblem(r); return { possible: true }; } catch (error) { return { possible: false, why: (error as Error).message.replace(/ Nothing was changed\.$/, '') }; }
  }

  private undoProblem(r: UndoRecord): void {
    if (r.kind === 'vault') {
      const now = readConfigFile(this.ctx.config.dataDir).config.vaultPath;
      if (typeof now !== 'string' || path.resolve(now).toLowerCase() !== r.folder.toLowerCase()) throw coded('Your notes folder was changed since this step, so it is not taken back from here. Change it in the notes folder settings. Nothing was changed.', 'CONFLICT');
      return;
    }
    if (r.kind === 'team') {
      const managed = this.ctx.agents.managed;
      for (const key of r.agentKeys) {
        const s = managed?.sessionForKey(key);
        if (!s) continue;
        if (s.binding.nativeId || s.execution !== 'idle' || managed!.snapshot(s.id).actions.length) throw coded('An agent this step made has been used, so the step is not taken back. Nothing was changed.', 'CONFLICT');
      }
      if (r.projectMade) {
        const ours = new Set(r.agentKeys.map((k) => managed?.sessionForKey(k)?.id).filter(Boolean));
        const others = [...(managed?.list() ?? []), ...(managed?.archived() ?? [])].filter((s) => s.projectId === r.projectId && !ours.has(s.id));
        if (others.length) throw coded('Something else was added to the project since this step (another agent or team), so it is not taken back. Nothing was changed.', 'CONFLICT');
      }
      return;
    }
    if (r.kind === 'workspace' && !this.ctx.workspaces.get(r.id)) throw coded(`The workspace “${r.name}” is no longer there. Nothing was changed.`, 'CONFLICT');
  }

  /** Takes back what a confirmed step made, as far as it is unchanged and unused, and says what is left. */
  async undo(id: string, by: string): Promise<GuideView> {
    const step = this.state.steps.find((s) => s.id === id);
    if (!step) throw coded('No such step.', 'NOT_FOUND');
    if (step.state !== 'done' || !step.record) throw coded('Only a step that was made can be taken back. Nothing was changed.', 'CONFLICT');
    const r = step.record;
    this.undoProblem(r);
    let result: string;
    if (r.kind === 'vault') result = this.undoVault(r);
    else if (r.kind === 'team') result = await oneAtATime(this.ctx, async () => this.undoTeam(r));
    else if (r.kind === 'workspace') {
      this.ctx.workspaces.remove(r.id);
      result = `The workspace “${r.name}” was removed. It is kept under Settings › Workspaces › Removed workspaces, where you can restore it.`;
    } else {
      const gone: string[] = [];
      for (const sid of r.ids) { try { this.ctx.skills.remove(sid, by); gone.push(sid.replace(/^skill:shared:/, '')); } catch { /* said below */ } }
      const left = r.ids.length - gone.length;
      result = `${gone.length ? `Removed ${list(gone)} from Connections and their copies from the app’s data folder.` : 'No skill was removed.'}${left ? ` ${left} could not be removed (already gone, or changed); Connections lists what is left.` : ''}`;
    }
    this.save((s) => { const x = s.steps.find((y) => y.id === id)!; x.state = 'undone'; x.undoneAt = nowIso(); x.result = result; });
    this.event('guide.step.undone', `Setup guide step taken back by you: ${GUIDE_STEP_TITLE[step.kind]}. ${result}`.slice(0, 1500));
    return this.view();
  }

  private undoVault(r: UndoVault): string {
    const left: string[] = [];
    if (r.starter && r.root) {
      for (const f of r.files ?? []) {
        const at = path.join(r.root, ...f.rel.split('/'));
        try {
          if (!fs.existsSync(at)) continue;
          if (f.sha && sha(fs.readFileSync(at)) === f.sha) fs.unlinkSync(at); else left.push(`${f.rel} (changed since)`);
        } catch { left.push(f.rel); }
      }
      // the folders the notes were in, deepest first, while empty; the folder itself only when this step made it
      const dirs = [...new Set((r.files ?? []).flatMap((f) => { const parts = f.rel.split('/').slice(0, -1); return parts.map((_, i) => path.join(r.root!, ...parts.slice(0, i + 1))); }))].sort((a, b) => b.length - a.length);
      for (const d of [...dirs, ...(r.rootMade ? [r.root] : [])]) { try { if (fs.existsSync(d) && !fs.readdirSync(d).length) fs.rmdirSync(d); } catch { /* left; said below when it holds something */ } }
      if (fs.existsSync(r.root) && fs.readdirSync(r.root).length && !left.length) left.push(`what else is in ${r.root}`);
    }
    const entries = [{ keys: ['vaultPath'], value: r.prior.vaultPath }, ...(r.starter ? [{ keys: ['vault', 'layout'], value: r.prior.layout }, { keys: ['vaultLayout'], value: r.prior.areas }] : [])];
    writeConfigValues(this.ctx.config.dataDir, entries);
    this.ctx.store.appendEvent({ type: 'setup.vault', entityType: 'preference', entityId: 'vault', actor: { kind: 'user', name: 'user' }, summary: `Notes folder choice taken back (setup guide): ${typeof r.prior.vaultPath === 'string' ? r.prior.vaultPath : 'no notes folder'} again` });
    const named = typeof r.prior.vaultPath === 'string' ? `names ${r.prior.vaultPath} as your notes folder again` : 'names no notes folder again';
    return `Taken back: data/config.json ${named} (it was copied beside it first).${r.starter ? left.length ? ` The starter notes were removed except ${list(left)}, which ${left.length > 1 ? 'are' : 'is'} still there.` : ' The starter notes it wrote were removed.' : ''} Lattice Aspect keeps reading what it read when it started until its next start.`;
  }

  private undoTeam(r: UndoTeam): string {
    const managed = this.ctx.agents.managed, rooms = this.ctx.rooms, left: string[] = [], gone: string[] = [];
    if (r.teamKey && rooms?.teams.keyed(r.teamKey)) {
      // refuses a team that was used, before anything else is taken back
      try { if (rooms.withdrawTeam(r.teamKey)) gone.push('the team'); } catch (error) { throw coded(`${(error as Error).message} Nothing was changed.`, 'CONFLICT'); }
    }
    const members = () => new Set(rooms?.teams.members().map((m) => m.sessionId) ?? []);
    for (const key of r.agentKeys) {
      const s = managed?.sessionForKey(key);
      if (!s) continue;
      try { if (managed!.withdraw(s.id, members())) gone.push(`the agent ${s.title.split(' · ').at(-1)}`); } catch { left.push(`the agent ${s.title}`); }
    }
    if (r.projectMade) {
      const project = this.ctx.store.state.projects.find((p) => p.id === r.projectId);
      if (project) {
        this.ctx.store.mutate((st) => { st.projects = st.projects.filter((p) => p.id !== r.projectId); });
        if (!r.hadRoot) this.ctx.config.roots = this.ctx.config.roots.filter((x) => x.toLowerCase() !== r.root.toLowerCase());
        try { this.ctx.store.appendEvent({ type: 'project.removed', entityType: 'project', entityId: r.projectId, projectId: r.projectId, actor: { kind: 'user', name: 'user' }, summary: `Project taken back by you: the setup guide's step that made ${project.name}` }); } catch { /* a log line */ }
        gone.push(`the project ${project.name}`);
      }
    }
    if (r.readme && fs.existsSync(r.readme.file)) {
      try { if (sha(fs.readFileSync(r.readme.file)) === r.readme.sha) { fs.unlinkSync(r.readme.file); gone.push('its README'); } else left.push('its README (changed since)'); } catch { left.push('its README'); }
    }
    for (const d of r.foldersMade) {
      try { if (fs.existsSync(d) && !fs.readdirSync(d).length) { fs.rmdirSync(d); if (d === r.foldersMade[0]) gone.push(`the folder ${d}`); } } catch { /* said below */ }
    }
    const top = r.foldersMade.at(-1);
    if (top && fs.existsSync(top)) { const names = fs.readdirSync(top); left.push(`the folder ${top}${names.length ? ` (it holds ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''})` : ''}`); }
    return `Taken back: ${gone.length ? list(gone) : 'nothing needed taking back'}.${left.length ? ` Still there: ${list(left)}.` : ''}`;
  }

  private event(type: string, summary: string): void {
    try { this.ctx.store.appendEvent({ type, entityType: 'preference', entityId: 'guide', actor: { kind: 'user', name: 'user' }, summary: summary.slice(0, 1500) }); } catch { /* a log line; the state file is the record */ }
  }
}

const services = new WeakMap<object, GuideService>();
/** The service's one guide (its state file read once per start). */
export function guideService(ctx: AppContext): GuideService {
  let s = services.get(ctx);
  if (!s) services.set(ctx, (s = new GuideService(ctx)));
  return s;
}
