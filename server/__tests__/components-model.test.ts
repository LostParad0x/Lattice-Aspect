import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, ownerAct, waitFor } from './helpers.js';
import { componentsApp as app, studioBody } from './components-fixture.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { ModelCards, MODEL_NO_KEPT_READING, MODEL_NO_SAVED_READ, MODEL_OUTSIDE_NO_CARD, defaultModelCardDeps, type ModelCardDeps, type ModelPin, type ModelPlaceInput, type ModelPlanPin, type ModelRunFinished, type ModelSavedRead, type ModelSetFinished } from '../local/component.js';
import { PAGE_ONLY } from '../app.js';
import { ModelLibrary } from '../local/models.js';
import { OneClick, type OneClickSteps, type StepContext, type StepOutcome } from '../local/oneclick.js';
import { hubOpened, hubSavedOpen, localHardware } from '../local/routes.js';
import type { HardwareProfiler } from '../local/hardware.js';
import { coded } from '../lib/http.js';
import { componentWaits, type ComponentRecord, type ComponentView } from '../../shared/components.js';
import { MODEL_PRESS_WORDS, type ModelChoiceBody } from '../../shared/components-model.js';
import type { AssessmentView } from '../../shared/local-assessment-view.js';
import type { HubOpen } from '../../shared/local-hub-search.js';
import { ONECLICK_STEPS, type OneClickChoice, type OneClickPlan, type OneClickStepId } from '../../shared/local-oneclick.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';

// The model comparison card, the server side (Phase 2, component 4, 2026-11-26; docs/COMPONENTS.md "Model comparison card").
// Model Intelligence's answers are recorded objects in its own shapes (HubOpen, AssessmentView, the one-press plan), and what
// the card calls of it (the saved-only read, the plan, download, set up, the end hooks) is a stand-in that records each call:
// no download, model start or network in any test.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
const REPO = 'unsloth/Qwen3.8-9B-GGUF', SHA = 'a'.repeat(40), CHOICE = 'Q4_K_M', GIB = 1024 ** 3;

/** Model Intelligence's answer for one repository, as hubOpened gives it (recorded, not read). */
function judged(o: { repo?: string; sha?: string; verdict?: string; launch?: Partial<NonNullable<AssessmentView['launch']>> | null; here?: string; hardwareAt?: string; bytes?: number; sources?: number } = {}): { rank: number; opened: HubOpen & { assessment: AssessmentView }; assessment: AssessmentView } {
  const repo = o.repo ?? REPO, sha = o.sha ?? SHA;
  const row = (tokens: number, fits: boolean, tight?: true) => ({ tokens, fits, known: 'estimate' as const, how: 'estimate', needGiB: 8, chosen: tokens === 65_536, short: false, own: false, ...(tight ? { tight } : {}) });
  const assessment = {
    repo, verdict: o.verdict ?? 'likely-compatible', says: 'Likely to work on this PC.', signal: 'ok', style: 'solid', failure: 'none', why: 'Its weights and window fit the card.',
    how: { choice: CHOICE, label: 'Q4_K_M', window: 65_536, card: 'RTX 4080 SUPER', cardId: 'nvidia-2702', engine: 'llama.cpp', backend: 'vulkan', says: '' },
    howWell: { kind: 'not-measured', says: '', figure: null, atWindow: null, source: null, url: null, date: null, differs: [] },
    memory: { lines: [], weightsGiB: 5.2, needGiB: 9.8, freeGiB: 14, basis: 'estimated', window: 65_536 },
    ladder: [row(32_768, true), row(65_536, true), row(131_072, false, true), row(262_144, false)], ladderNote: null, constraints: [],
    sources: Array.from({ length: o.sources ?? 1 }, (_, i) => ({ kind: 'estimate', title: (o.sources ?? 1) > 10 ? `The estimate ${i} ${'t'.repeat(190)}` : `The estimate ${i}`, date: '2026-11-26', lines: ['x'.repeat(200)] })),
    selectors: {} as never, changed: false,
    launch: o.launch === null ? null : { choice: CHOICE, window: 65_536, cardId: 'nvidia-2702', card: 'RTX 4080 SUPER', kv: 'f16', says: 'Runs at 65,536 tokens.', notes: [], ...o.launch },
    fresh: { status: 'saved', at: '2026-11-26T09:00:00.000Z', commit: sha, says: '' }, missing: [],
  } as unknown as AssessmentView;
  const opened = {
    repo, author: repo.split('/')[0], name: repo.split('/')[1], sha, licence: 'apache-2.0', gated: false, page: `https://huggingface.co/${repo}`, header: null, max: null,
    choices: [{ id: CHOICE, label: 'Q4_K_M · 5.6 GB', folder: '', files: [{ path: 'Qwen3.8-9B-Q4_K_M.gguf', bytes: o.bytes ?? 5_600_000_000, sha256: 'b'.repeat(64) }], parts: null, totalBytes: o.bytes ?? 5_600_000_000, offered: true, window: 65_536, how: 'estimate', short: false, weightsFit: true, says: 'Fits.', basedOn: '', ...(o.here ? { here: o.here } : {}) }],
    pick: { id: CHOICE, why: '' }, projectors: 0, target: null, notes: [], hardwareAt: o.hardwareAt ?? '2026-11-26T08:00:00.000Z', assessment,
  } as unknown as HubOpen & { assessment: AssessmentView };
  return { rank: 1, opened, assessment };
}

/** The one-press setup's plan for a catalog model or its own pick (recorded, not made): windows as [tokens, fits, tight?]. */
function planned(o: { id?: string; name?: string; present?: string; missing?: number; needsChoice?: true; window?: number; windows?: Array<[number, boolean, true?]>; cardProblem?: string; state?: OneClickPlan['state']; why?: string } = {}): OneClickPlan {
  const rows = o.windows ?? [[262_144, false], [131_072, false, true], [65_536, true], [32_768, true]];
  return {
    state: o.state ?? 'offer', ...(o.why ? { why: o.why } : {}),
    model: { id: o.id ?? 'qwen3.8-9b-q4', name: o.name ?? 'Qwen3.8 9B', fullName: `${o.name ?? 'Qwen3.8 9B'} (Q4_K_M)`, phrase: '', window: o.window ?? 65_536, windowDefault: 65_536,
      windows: rows.map(([tokens, fits, tight]) => ({ tokens, needBytes: 1, fits, known: true, basis: 'estimate', short: false, own: false, ...(tight ? { tight } : {}) })), windowMax: null, windowNote: '',
      bytes: 5_600_000_000, missingBytes: o.missing ?? (o.present ? 0 : 5_600_000_000), ...(o.present ? { present: o.present } : {}), picked: 'window', ...(o.needsChoice ? { windowNeedsChoice: true } : {}) },
    card: 'NVIDIA GeForce RTX 4080 SUPER', cards: [{ id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', short: 'RTX 4080 SUPER', totalBytes: null, freeBytes: null }], ...(o.cardProblem ? {} : { cardChosen: 'nvidia-2702' }), ...(o.cardProblem ? { cardProblem: o.cardProblem } : {}),
    folders: {}, steps: [], downloadBytes: 0, space: [], suggestions: {}, choices: [],
  } as unknown as OneClickPlan;
}
const NOT_THIS_PC = '"Radeon 9999" is not one of this PC\'s graphics cards (RTX 4080 SUPER), so the card was chosen as usual.';

/** What the card calls of the local services, recorded; each answer set by the test. The end hooks only when asked for. */
class StandIn implements ModelCardDeps {
  calls: Array<[string, unknown]> = []; live = new Map<string, ReturnType<typeof judged> | null>(); plans = new Map<string, OneClickPlan>(); held?: string; busyWords?: string; free: number | null = 500 * GIB; up = true;
  hold?: Promise<void>;
  hubSavedOpen?: ModelSavedRead = async (repo, opts) => { this.calls.push(['saved', { repo, ...opts }]); const j = this.live.has(repo) ? this.live.get(repo) : judged({ repo }); return j ? { opened: j.opened, assessment: j.assessment } : null; };
  setEnds: Array<(e: ModelSetFinished) => void> = []; runEnds: Array<(e: ModelRunFinished) => void> = [];
  onSetFinished?: ModelCardDeps['onSetFinished']; onRunFinished?: ModelCardDeps['onRunFinished'];
  constructor(hooks = false) {
    if (hooks) {
      this.onSetFinished = (fn) => { this.setEnds.push(fn); return () => { this.setEnds = this.setEnds.filter((x) => x !== fn); }; };
      this.onRunFinished = (fn) => { this.runEnds.push(fn); return () => { this.runEnds = this.runEnds.filter((x) => x !== fn); }; };
    }
  }
  async plan(choice: { model?: string; card?: string }) {
    this.calls.push(['plan', choice]);
    if (choice.card === 'Radeon 9999') return planned({ id: choice.model, cardProblem: NOT_THIS_PC });
    return this.plans.get(choice.model ?? 'pick') ?? planned(choice.model ? { id: choice.model } : { id: 'qwen3.6-35b-a3b', name: 'Qwen3.6 35B A3B' });
  }
  async download(ref: { repo: string; revision: string; choice: string }) { this.calls.push(['download', ref]); if (this.hold) await this.hold; return { id: 'set-1' }; }
  async catalogDownload(id: string) { this.calls.push(['catalog', id]); return { id: 'set-c' }; }
  async setup(args: OneClickChoice) { this.calls.push(['setup', args]); return { id: 'run-1' }; }
  async freeSpace() { return { drive: 'D:', freeBytes: this.free }; }
  busy() { return this.busyWords; }
  paused() { return this.held; }
  on() { return this.up; }
  did(kind: string) { return this.calls.filter((c) => c[0] === kind); }
}

function modelApp(opts: { hooks?: boolean } = {}) {
  const f = app(cleanup), local = new StandIn(opts.hooks), cards = new ModelCards(f.ctx, local);
  f.deps.componentActions = (type: string) => (type === 'model-choice' || type === 'model-compare' ? cards.port : undefined);
  return { ...f, local, cards };
}
type Extra = Partial<Omit<ModelPlaceInput, 'sessionId' | 'action' | 'callId' | 'tool'>>;
/** A card placed from a turn of a new agent, as local_models_compare places one (B4); download and setup with madeBy. */
async function placed(f: ReturnType<typeof modelApp>, items = [judged()], extra: Extra = {}) {
  const s = f.agent(), turn = await f.start(s.id), action = f.managed.snapshot(s.id).actions.find((a) => a.id === turn.spec.actionId)!;
  const tool = extra.madeBy?.tool === 'download' ? 'local_models_download' : extra.madeBy?.tool === 'setup' ? 'local_models_setup' : 'local_models_compare';
  const out = await f.cards.place({ sessionId: s.id, action, callId: `${action.id}:call-1`, tool, hub: items, rankedBy: 'fit first', cardName: 'RTX 4080 SUPER', madeBy: { tool: 'compare' }, ...extra });
  await f.finish(s.id, turn);
  return { s, out, c: () => f.managed.component(s.id, out.view!.id), action };
}
const press = (c: ComponentView, action: string, option?: number, interactionId = `press-${randomUUID().slice(0, 8)}`, rev = c.rev) => ({ rev, interactionId, action, ...(option !== undefined ? { option } : {}) });
const lastPress = (v: ComponentView) => (v.drawable ? v.interactions.filter((i) => i.kind === 'action').at(-1) : undefined);
const HUB_SETUP = { hub: { repo: REPO, revision: SHA, choice: CHOICE }, another: true, window: 65_536, card: 'nvidia-2702' };

describe('placing a card', () => {
  it('a comparison is a model-compare card that does not wait: one to three candidates, the per-candidate pin, the line the tool returns', async () => {
    const f = modelApp(), { s, out, c, action } = await placed(f, [judged(), { ...judged({ repo: 'bartowski/Gemma-5-12B-GGUF', verdict: 'compatible-with-changes', launch: { needsChoice: true, window: null } }), rank: 2 }]);
    expect(out.line).toBe(`Shown to the person as model card ${out.view!.id.replace(/-/g, '').slice(0, 8)}. Nothing downloads or is set up until they press it there; local_models_status shows what they started.`);
    expect(c()).toMatchObject({ type: 'model-compare', state: 'open', origin: { kind: 'agent', actionId: action.id, tool: 'local_models_compare' }, refs: [{ kind: 'hf-choice', id: `${REPO}@${SHA}#${CHOICE}` }, { kind: 'hf-choice', id: `bartowski/Gemma-5-12B-GGUF@${SHA}#${CHOICE}` }] });
    expect((c().body as ModelChoiceBody).candidates).toEqual([
      { source: { kind: 'hub', repo: REPO, revision: SHA, choice: CHOICE, card: 'nvidia-2702' }, name: REPO, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'likely-compatible', launchWindow: 65_536, windows: [32_768, 65_536, 131_072], tight: [131_072], engine: 'llama.cpp · vulkan' },
      { source: { kind: 'hub', repo: 'bartowski/Gemma-5-12B-GGUF', revision: SHA, choice: CHOICE, card: 'nvidia-2702' }, name: 'bartowski/Gemma-5-12B-GGUF', label: 'Q4_K_M · 5.6 GB', rank: 2, verdict: 'compatible-with-changes', launchWindow: null, windows: [32_768, 65_536, 131_072], tight: [131_072], needsChoice: true, engine: 'llama.cpp · vulkan' },
    ]);
    const pins = (f.managed.componentEvidence(s.id, c().id, 1).value as { candidates: ModelPin[] }).candidates;
    expect(pins[0]).toMatchObject({ kind: 'hub', repo: REPO, revision: SHA, choice: CHOICE, card: 'nvidia-2702', files: [{ path: 'Qwen3.8-9B-Q4_K_M.gguf', bytes: 5_600_000_000, sha256: 'b'.repeat(64) }], hardwareAt: '2026-11-26T08:00:00.000Z', fresh: { status: 'saved', commit: SHA }, verdict: 'likely-compatible', memory: { needGiB: 9.8, basis: 'estimated' }, sources: [{ kind: 'estimate', title: 'The estimate 0', date: '2026-11-26' }] });
    expect(JSON.stringify(c())).not.toMatch(/[a-f0-9]{64}/); // the page never sees a hash
    expect(c().text.split('\n').at(-1)).toBe(MODEL_PRESS_WORDS);
    // (item 2) informational: not waiting, so not in what Needs you counts
    expect(componentWaits(c())).toBe(false);
    expect(f.managed.snapshot(s.id).components!.map((x) => x.type)).toEqual(['model-compare']);
    expect(f.local.calls).toEqual([]);
  }, 60_000);

  it('(item 2) a download or set-up proposal is a model-choice card, which waits for the person', async () => {
    const f = modelApp(), { c } = await placed(f, [judged()], { madeBy: { tool: 'download' }, choices: { [REPO]: CHOICE } });
    expect(c()).toMatchObject({ type: 'model-choice', state: 'open', origin: { tool: 'local_models_download' }, body: { madeBy: { tool: 'download' } } });
    expect(componentWaits(c())).toBe(true);
  }, 60_000);

  it('(item 3) a turn\'s three are counted by kind: comparisons, Studio results and what waits never use up each other\'s', async () => {
    const f = modelApp(), s = f.agent(), turn = await f.start(s.id), action = f.managed.snapshot(s.id).actions.find((a) => a.id === turn.spec.actionId)!;
    const put = (madeBy: ModelPlaceInput['madeBy'], n: number) => f.cards.place({ sessionId: s.id, action, callId: `c${n}`, tool: 'local_models_compare', hub: [judged()], rankedBy: 'fit first', madeBy });
    for (let i = 0; i < 3; i++) expect((await put({ tool: 'compare' }, i)).view).toBeDefined();
    expect((await put({ tool: 'compare' }, 9)).line).toBe('Not shown to the person as a card (Nothing was shown: one turn may show at most 3); nothing was downloaded.');
    // a Studio result in the same turn still goes (before: the three comparisons used up its three)
    const studio = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody(), turn: { actionId: action.id, callId: 's1', tool: 'media_create' } });
    expect(studio.type).toBe('studio-result');
    // and a proposal, which waits, counts with questions and plan reviews only
    expect((await put({ tool: 'setup' }, 10)).view?.type).toBe('model-choice');
    await f.finish(s.id, turn);
  }, 60_000);

  it('a turn woken by a Watcher outside source places none; an over-cap evidence is cut down; it goes with the conversation', async () => {
    const f = modelApp(), s = f.agent(), turn = await f.start(s.id), action = f.managed.snapshot(s.id).actions.find((a) => a.id === turn.spec.actionId)!;
    const teams = f.ctx.rooms.teams as unknown as { outsideWoken(a?: { key: string }): boolean }, real = teams.outsideWoken.bind(teams);
    teams.outsideWoken = (a) => a?.key === action.key || real(a);
    try { expect(await f.cards.place({ sessionId: s.id, action, callId: 'c', tool: 'local_models_compare', hub: [judged()], rankedBy: 'fit first', madeBy: { tool: 'compare' } })).toEqual({ line: MODEL_OUTSIDE_NO_CARD }); }
    finally { teams.outsideWoken = real; }
    expect(f.managed.components(s.id).total).toBe(0);
    const big = await f.cards.place({ sessionId: s.id, action, callId: 'c2', tool: 'local_models_compare', hub: [judged({ sources: 200 })], rankedBy: 'fit first', madeBy: { tool: 'compare' } });
    const kept = f.managed.componentEvidence(s.id, big.view!.id, 1).value as { candidates: ModelPin[] };
    expect(kept.candidates[0]!.sources.length).toBeLessThanOrEqual(3);
    await f.finish(s.id, turn);
    // a conversation never used can be withdrawn; this one was used, so its folder stays (removal: components-act.test.ts)
    expect(fs.existsSync(path.join(f.config.dataDir, 'managed-components', s.id, 'evidence'))).toBe(true);
  }, 60_000);

  it('(items 4, 6) a catalog model and the one-press pick are judged by the plan, on the graphics card asked for, which is kept', async () => {
    const f = modelApp();
    const cat = await placed(f, [], { madeBy: { tool: 'download' }, catalog: 'qwen3.8-9b-q4', card: 'nvidia-2702', cardName: undefined });
    expect(f.local.did('plan')).toEqual([['plan', { model: 'qwen3.8-9b-q4', card: 'nvidia-2702' }]]);
    expect(cat.c()).toMatchObject({ type: 'model-choice', refs: [{ kind: 'local-model', id: 'qwen3.8-9b-q4' }], body: { cardName: 'NVIDIA GeForce RTX 4080 SUPER' } });
    expect((cat.c().body as ModelChoiceBody).candidates).toEqual([{ source: { kind: 'catalog', id: 'qwen3.8-9b-q4', card: 'nvidia-2702' }, name: 'Qwen3.8 9B', label: 'Qwen3.8 9B (Q4_K_M)', rank: 1, verdict: 'fits this PC', launchWindow: 65_536, windows: [131_072, 65_536, 32_768], tight: [131_072], missing: 5_600_000_000 }]);
    expect((f.managed.componentEvidence(cat.s.id, cat.c().id, 1).value as { candidates: ModelPlanPin[] }).candidates[0]).toMatchObject({ kind: 'plan', source: 'catalog', model: 'qwen3.8-9b-q4', missingBytes: 5_600_000_000, present: null, card: 'nvidia-2702' });
    f.local.plans.set('pick', planned({ id: 'file:lib-7', name: 'My GGUF', present: 'D:\\models\\my.gguf' }));
    const pick = await placed(f, [], { madeBy: { tool: 'setup' }, pick: true });
    expect((pick.c().body as ModelChoiceBody).candidates[0]).toMatchObject({ source: { kind: 'pick', model: 'file:lib-7', present: 'D:\\models\\my.gguf', card: 'nvidia-2702' }, name: 'My GGUF', here: 'D:\\models\\my.gguf', missing: 0 });
    expect(f.local.did('plan').at(-1)).toEqual(['plan', {}]);
    // a Hugging Face candidate keeps the card it was judged for
    const h = await placed(f, [judged()], { card: 'nvidia-2702' });
    expect((h.c().body as ModelChoiceBody).candidates[0]!.source).toEqual({ kind: 'hub', repo: REPO, revision: SHA, choice: CHOICE, card: 'nvidia-2702' });
  }, 60_000);

  it('(item 6) a graphics card that is not this PC\'s refuses the placement in the tool\'s answer, for every kind', async () => {
    const f = modelApp(), s = f.agent(), turn = await f.start(s.id), action = f.managed.snapshot(s.id).actions.find((a) => a.id === turn.spec.actionId)!;
    const base = { sessionId: s.id, action, callId: 'c', tool: 'local_models_setup', rankedBy: 'fit first', card: 'Radeon 9999' } as const;
    const refused = 'Not shown to the person as a card ("Radeon 9999" is not one of this PC\'s graphics cards (RTX 4080 SUPER)); nothing was downloaded.';
    expect(await f.cards.place({ ...base, madeBy: { tool: 'setup' }, hub: [judged()] })).toEqual({ line: refused });
    expect(await f.cards.place({ ...base, madeBy: { tool: 'setup' }, catalog: 'qwen3.8-9b-q4' })).toEqual({ line: refused });
    expect(await f.cards.place({ ...base, madeBy: { tool: 'setup' }, pick: true })).toEqual({ line: refused });
    // a catalog model the plan does not offer here is refused too, never swapped
    f.local.plans.set('gemma-5-12b', planned({ id: 'qwen3.6-35b-a3b' }));
    expect((await f.cards.place({ ...base, card: undefined, madeBy: { tool: 'setup' }, catalog: 'gemma-5-12b' })).line).toBe('Not shown to the person as a card (gemma-5-12b is not one of the models offered in one click on this PC); nothing was downloaded.');
    expect(f.managed.components(s.id).total).toBe(0);
    await f.finish(s.id, turn);
  }, 60_000);

  it('(item 7) the agent\'s window is kept only when offered plainly; a plan\'s windows never list one that does not fit', async () => {
    const f = modelApp();
    expect(((await placed(f, [judged()], { madeBy: { tool: 'setup', window: 131_072 } })).c().body as ModelChoiceBody).madeBy).toEqual({ tool: 'setup' });
    expect(((await placed(f, [judged()], { madeBy: { tool: 'setup', window: 262_144 } })).c().body as ModelChoiceBody).madeBy).toEqual({ tool: 'setup' });
    expect(((await placed(f, [judged()], { madeBy: { tool: 'setup', window: 32_768 } })).c().body as ModelChoiceBody).madeBy).toEqual({ tool: 'setup', window: 32_768 });
    // a plan whose only fitting row is tight: needs a choice, nothing pre-selected, the row that does not fit left out
    f.local.plans.set('pick', planned({ windows: [[262_144, false], [131_072, false, true]], window: 131_072, needsChoice: true }));
    const t = await placed(f, [], { madeBy: { tool: 'setup', window: 131_072 }, pick: true });
    expect((t.c().body as ModelChoiceBody)).toMatchObject({ madeBy: { tool: 'setup' }, candidates: [{ launchWindow: null, windows: [131_072], tight: [131_072], needsChoice: true }] });
  }, 60_000);
});

describe('presses, every argument from the record', () => {
  it('Download: the record\'s repository, revision and choice; done, the card acted, saying the download was started; a catalog model through the catalog\'s download', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    const v = await f.managed.actComponent(s.id, c().id, press(c(), 'download-1'));
    expect(f.local.did('download')).toEqual([['download', { repo: REPO, revision: SHA, choice: CHOICE }]]);
    expect(lastPress(v)).toMatchObject({ action: 'download-1', status: 'done', outcome: { set: 'set-1' } });
    expect(v.state).toBe('acted');
    // (item 8) with no end hooks, the card says the job was started and where to see it, never that it finished
    expect(v.text.split('\n').at(-2)).toBe('Last press: download-1. The download was started; Local models shows how it goes.');
    expect(f.managed.snapshot(s.id).components!.find((x) => x.id === v.id)?.state).toBe('acted');
    const g = await placed(f, [], { catalog: 'qwen3.8-9b-q4' });
    await f.managed.actComponent(g.s.id, g.c().id, press(g.c(), 'download-1'));
    expect(f.local.did('catalog')).toEqual([['catalog', 'qwen3.8-9b-q4']]);
  }, 60_000);

  it('Download and set up: the window only as the press\'s option, and only one the record offers; a tight one is the person\'s own pick', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    await f.managed.actComponent(s.id, c().id, press(c(), 'setup-1'));
    expect(f.local.did('setup')).toEqual([['setup', HUB_SETUP]]);
    const t = await placed(f);
    await f.managed.actComponent(t.s.id, t.c().id, press(t.c(), 'setup-1', 131_072));
    expect(f.local.did('setup').at(-1)).toEqual(['setup', { ...HUB_SETUP, window: 131_072 }]);
    expect(lastPress(t.c())).toMatchObject({ option: 131_072, status: 'done' });
    // refused, nothing called: a window not on the card, an option on Download, a candidate past the record
    const u = await placed(f), before = f.local.calls.length;
    await expect(f.managed.actComponent(u.s.id, u.c().id, press(u.c(), 'setup-1', 262_144))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'That window is not one this card offers for that model.' });
    await expect(f.managed.actComponent(u.s.id, u.c().id, press(u.c(), 'download-1', 65_536))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Download 1 takes no choice.' });
    await expect(f.managed.actComponent(u.s.id, u.c().id, press(u.c(), 'setup-2'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.managed.actComponent(u.s.id, u.c().id, press(u.c(), 'download-3'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.local.calls.length).toBe(before);
    expect(u.c()).toMatchObject({ rev: 1, interactions: [] });
    // only a tight window fits: Download and set up waits for the person's pick
    const n = await placed(f, [judged({ launch: { needsChoice: true, window: null } })]);
    f.local.live.set(REPO, judged({ launch: { needsChoice: true, window: null } }));
    await expect(f.managed.actComponent(n.s.id, n.c().id, press(n.c(), 'setup-1'))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Only a tight window fits this model here: pick the window first.' });
  }, 60_000);

  it('(items 5, 6) set-up calls what is right for each kind, with the graphics card asked for: never launchChoice for a catalog model or the pick', async () => {
    const f = modelApp();
    const h = await placed(f, [judged()], { card: 'RTX 4080' });
    await f.managed.actComponent(h.s.id, h.c().id, press(h.c(), 'setup-1'));
    expect(f.local.did('saved').at(-1)).toEqual(['saved', { repo: REPO, options: { card: 'RTX 4080', choice: CHOICE } }]);
    expect(f.local.did('setup').at(-1)).toEqual(['setup', { ...HUB_SETUP, card: 'RTX 4080' }]);
    const cat = await placed(f, [], { madeBy: { tool: 'setup' }, catalog: 'qwen3.8-9b-q4', card: 'nvidia-2702' });
    await f.managed.actComponent(cat.s.id, cat.c().id, press(cat.c(), 'setup-1'));
    expect(f.local.did('setup').at(-1)).toEqual(['setup', { model: 'qwen3.8-9b-q4', another: true, card: 'nvidia-2702' }]);
    const pick = await placed(f, [], { madeBy: { tool: 'setup' }, pick: true });
    await f.managed.actComponent(pick.s.id, pick.c().id, press(pick.c(), 'setup-1', 131_072));
    expect(f.local.did('setup').at(-1)).toEqual(['setup', { another: true, card: 'nvidia-2702', window: 131_072 }]);
    // the one-press pick has no Download
    await expect(f.managed.actComponent(pick.s.id, pick.c().id, press(pick.c(), 'download-1'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.local.did('download')).toEqual([]);
    expect(f.local.did('catalog')).toEqual([]);
  }, 60_000);

  it('another type\'s press with an option is refused, and its records carry none', async () => {
    const f = modelApp(), s = f.agent();
    const studio = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody() });
    await expect(f.managed.actComponent(s.id, studio.id, { rev: 1, interactionId: 'press-st001', action: 'make-again', option: 65_536 })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Make again takes no choice.' });
    expect(JSON.stringify(f.managed.componentStore.get(s.id, studio.id)!.record)).not.toContain('option');
  });
});

describe('stale and refused, nothing recorded', () => {
  it('(seam 1) with no strict saved-only read a Hugging Face press is refused as out of date, and nothing goes online; no kept reading is STALE too', async () => {
    // the default deps give Model Intelligence's read since the seams were connected (2026-11-28); a deps without one refuses
    expect(typeof defaultModelCardDeps(modelApp().ctx).hubSavedOpen).toBe('function');
    const f = modelApp(), { s, c } = await placed(f);
    const read = f.local.hubSavedOpen;
    delete f.local.hubSavedOpen;
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: MODEL_NO_SAVED_READ(REPO, 'downloaded') });
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE', message: MODEL_NO_SAVED_READ(REPO, 'set up') });
    expect(MODEL_NO_SAVED_READ(REPO, 'downloaded')).toBe(`This press cannot be checked against a kept reading of ${REPO} without going online, so it is treated as out of date and nothing was downloaded. Ask the agent to compare again.`);
    f.local.hubSavedOpen = read;
    f.local.live.set(REPO, null);
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: MODEL_NO_KEPT_READING(REPO) });
    expect(c()).toMatchObject({ rev: 1, interactions: [] });
    expect([...f.local.did('download'), ...f.local.did('setup')]).toEqual([]);
  }, 60_000);

  it('the commit moved on Hugging Face, judged differently now, the file on this PC already: STALE with what is true now on the card', async () => {
    const f = modelApp();
    const a = await placed(f);
    f.local.live.set(REPO, judged({ sha: 'c'.repeat(40) }));
    await expect(f.managed.actComponent(a.s.id, a.c().id, press(a.c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: `${REPO} changed on Hugging Face since this card was made. Ask the agent to compare again.` });
    expect(a.c()).toMatchObject({ rev: 2, interactions: [], body: { notice: `${REPO} changed on Hugging Face since; ask the agent to compare again.` } });
    const b = await placed(f);
    f.local.live.set(REPO, judged({ verdict: 'insufficient-resources', launch: { blocked: true, says: 'Too large for this PC.', window: null }, hardwareAt: '2026-11-26T11:00:00.000Z' }));
    await expect(f.managed.actComponent(b.s.id, b.c().id, press(b.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE' });
    expect((b.c().body as ModelChoiceBody)).toMatchObject({ notice: 'Now: insufficient-resources, Too large for this PC. This PC was judged again since the card was made.', candidates: [{ verdict: 'insufficient-resources', blocked: 'Too large for this PC.' }] });
    const h = await placed(f);
    f.local.live.set(REPO, judged({ here: 'C:\\models\\Qwen3.8-9B-Q4_K_M.gguf' }));
    await expect(f.managed.actComponent(h.s.id, h.c().id, press(h.c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: 'Already on this PC: C:\\models\\Qwen3.8-9B-Q4_K_M.gguf. Set it up instead.' });
    expect((h.c().body as ModelChoiceBody).candidates[0]!.here).toBe('C:\\models\\Qwen3.8-9B-Q4_K_M.gguf');
    // Set it up still goes
    await f.managed.actComponent(h.s.id, h.c().id, press(h.c(), 'setup-1'));
    expect(f.local.did('download')).toEqual([]);
    expect(f.local.did('setup')).toHaveLength(1);
  }, 60_000);

  it('(item 4) a catalog model or the pick, judged again by the plan: another pick, a changed window, files now here', async () => {
    const f = modelApp();
    const p = await placed(f, [], { madeBy: { tool: 'setup' }, pick: true });
    f.local.plans.set('pick', planned({ id: 'gemma-5-12b', name: 'Gemma 5 12B' }));
    await expect(f.managed.actComponent(p.s.id, p.c().id, press(p.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE', message: 'The one-press pick for this PC is now Gemma 5 12B, not Qwen3.6 35B A3B. Ask the agent again.' });
    expect((p.c().body as ModelChoiceBody).notice).toBe('The one-press pick for this PC is now Gemma 5 12B; ask the agent again.');
    const w = await placed(f, [], { catalog: 'qwen3.8-9b-q4' });
    f.local.plans.set('qwen3.8-9b-q4', planned({ windows: [[65_536, false, true], [32_768, true]], window: 32_768 }));
    await expect(f.managed.actComponent(w.s.id, w.c().id, press(w.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE' });
    expect((w.c().body as ModelChoiceBody)).toMatchObject({ notice: 'Now: fits this PC, at 32,768 tokens. This PC was judged again since the card was made.', candidates: [{ launchWindow: 32_768, windows: [65_536, 32_768], tight: [65_536] }] });
    f.local.plans.delete('qwen3.8-9b-q4');
    const here = await placed(f, [], { catalog: 'qwen3.8-9b-q4', card: 'nvidia-2702' });
    f.local.plans.set('qwen3.8-9b-q4', planned({ present: 'D:\\models\\Qwen3.8-9B-Q4_K_M.gguf' }));
    await expect(f.managed.actComponent(here.s.id, here.c().id, press(here.c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: 'Already on this PC: D:\\models\\Qwen3.8-9B-Q4_K_M.gguf. Set it up instead.' });
    expect(f.local.did('catalog')).toEqual([]);
  }, 60_000);

  it('(item 9) free space counts a catalog model\'s or the pick\'s files still to fetch', async () => {
    const f = modelApp(), cat = await placed(f, [], { catalog: 'qwen3.8-9b-q4' });
    f.local.free = 5 * GIB; // the catalog model still needs 5.6 GB (5.2 GiB) with 1 GiB spare
    await expect(f.managed.actComponent(cat.s.id, cat.c().id, press(cat.c(), 'download-1'))).rejects.toMatchObject({ code: 'CONFLICT', message: 'There is not enough free space on D: for Qwen3.8 9B: it needs 6.2 GiB with 1 GiB kept spare. Nothing was downloaded.' });
    await expect(f.managed.actComponent(cat.s.id, cat.c().id, press(cat.c(), 'setup-1'))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^There is not enough free space on D: for Qwen3\.8 9B/) });
    expect([...f.local.did('catalog'), ...f.local.did('setup')]).toEqual([]);
    f.local.free = 7 * GIB;
    await f.managed.actComponent(cat.s.id, cat.c().id, press(cat.c(), 'download-1'));
    expect(f.local.did('catalog')).toEqual([['catalog', 'qwen3.8-9b-q4']]);
  }, 60_000);

  it('paused, a download or setup running, not enough space, Local models off: refused in their own words', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    f.local.held = 'Lattice Aspect is paused.';
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'PAUSED', message: 'Lattice Aspect is paused. Nothing was downloaded.' });
    f.local.held = undefined; f.local.busyWords = 'A model download is running. One at a time: press again once it ends.';
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'setup-1'))).rejects.toMatchObject({ code: 'CONFLICT', message: 'A model download is running. One at a time: press again once it ends.' });
    f.local.busyWords = undefined; f.local.free = 2 * GIB;
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^There is not enough free space on D: for unsloth/) });
    f.local.free = 500 * GIB; f.local.up = false;
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'MODULE_OFF' });
    expect(c()).toMatchObject({ rev: 1, interactions: [] });
    expect(f.local.did('download')).toEqual([]);
  }, 60_000);

  it('(review F1) in an archived conversation a press is refused as a reply is, and the port is never called', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    f.managed.archive(s.id);
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'CONFLICT', message: 'This record is archived. Nothing was done.' });
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'setup-1', 131_072))).rejects.toMatchObject({ code: 'CONFLICT', message: 'This record is archived. Nothing was done.' });
    expect(f.local.calls).toEqual([]);
    expect(c()).toMatchObject({ rev: 1, interactions: [] });
  }, 60_000);

  it('through the remote door it goes, as the panel\'s own Download does', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    expect(lastPress(await f.managed.actComponent(s.id, c().id, press(c(), 'download-1'), { door: true }))).toMatchObject({ status: 'done' });
  }, 60_000);

  it('(Fix 2) pins GPU and deployment settings (engine, flash attention) at placement, refuses drift with STALE revision, and fails closed on unpinned records', async () => {
    const f = modelApp();
    // 1. Dual-GPU Hugging Face scenario: agent named no card; card judged on R9700 (amd-7551) with flash attention 'on'
    const r9700Item = judged({ launch: { cardId: 'amd-7551', card: 'AMD Radeon AI PRO R9700', flashAttention: 'on' } });
    r9700Item.assessment.how!.cardId = 'amd-7551';
    r9700Item.assessment.how!.card = 'AMD Radeon AI PRO R9700';
    const a = await placed(f, [r9700Item], { madeBy: { tool: 'setup' }, cardName: undefined });
    const candA = (a.c().body as ModelChoiceBody).candidates[0]!;
    expect(candA.source).toMatchObject({ kind: 'hub', card: 'amd-7551' });
    expect(candA.engine).toBe('llama.cpp · vulkan');
    expect(candA.flashAttention).toBe('on');
    expect((a.c().body as ModelChoiceBody).cardName).toBe('AMD Radeon AI PRO R9700');

    // Before the press, something takes R9700 memory and live reading falls back to 4080 SUPER with same verdict & window:
    // press MUST be refused STALE and card revised, never silently setting up on 4080 SUPER
    const fallback4080 = judged({ launch: { cardId: 'nvidia-2702', card: 'RTX 4080 SUPER', flashAttention: 'on' } });
    f.local.live.set(REPO, fallback4080);
    await expect(f.managed.actComponent(a.s.id, a.c().id, press(a.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE' });
    expect(f.local.did('saved').at(-1)).toEqual(['saved', { repo: REPO, options: { card: 'amd-7551', choice: CHOICE } }]);
    expect(f.local.did('setup')).toEqual([]);
    expect((a.c().body as ModelChoiceBody)).toMatchObject({
      cardName: 'RTX 4080 SUPER',
      notice: expect.stringMatching(/runs on RTX 4080 SUPER instead of the card shown before/),
      candidates: [{ source: { card: 'nvidia-2702' } }],
    });

    // Engine or flash-attention drift on the same GPU is also refused STALE and revised
    const faOff = judged({ launch: { cardId: 'nvidia-2702', card: 'RTX 4080 SUPER', flashAttention: 'off' } });
    f.local.live.set(REPO, faOff);
    await expect(f.managed.actComponent(a.s.id, a.c().id, press(a.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE' });
    expect((a.c().body as ModelChoiceBody).candidates[0]!.flashAttention).toBe('off');
    expect((a.c().body as ModelChoiceBody).notice).toContain('deployment settings changed');
    expect(f.local.did('setup')).toEqual([]);

    // With nothing changed, the press runs on the stored card
    await f.managed.actComponent(a.s.id, a.c().id, press(a.c(), 'setup-1'));
    expect(f.local.did('setup')).toEqual([['setup', { ...HUB_SETUP, card: 'nvidia-2702' }]]);

    // 2. Dual-GPU catalog / one-press scenario: placed on R9700 (cardChosen absent, resolved from plan.card + plan.cards)
    const dualCards = [
      { id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', short: 'R9700', totalBytes: null, freeBytes: null },
      { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', short: 'RTX 4080 SUPER', totalBytes: null, freeBytes: null },
    ];
    const r9700Plan: OneClickPlan = {
      ...planned({ id: 'qwen3.5-4b-q4' }),
      card: 'AMD Radeon AI PRO R9700',
      cards: dualCards,
      cardChosen: undefined,
      engine: { have: true, label: 'llama.cpp (Vulkan)', program: 'C:\\llama-server.exe', short: 'llama-server.exe' },
    };
    r9700Plan.model!.flashAttention = { value: 'on', emit: true };
    f.local.plans.set('qwen3.5-4b-q4', r9700Plan);
    const cat = await placed(f, [], { madeBy: { tool: 'setup' }, catalog: 'qwen3.5-4b-q4', cardName: undefined });
    expect((cat.c().body as ModelChoiceBody).candidates[0]).toMatchObject({
      source: { kind: 'catalog', id: 'qwen3.5-4b-q4', card: 'amd-7551' },
      engine: 'llama.cpp (Vulkan)',
      flashAttention: 'on',
    });
    // R9700 loses memory so model no longer fits on R9700 (plan.state === 'none' when judged on amd-7551)
    f.local.plans.set('qwen3.5-4b-q4', { ...r9700Plan, state: 'none', model: undefined, why: 'Qwen3.5 4B does not fit your AMD Radeon AI PRO R9700.' });
    await expect(f.managed.actComponent(cat.s.id, cat.c().id, press(cat.c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE' });
    expect(f.local.did('plan').at(-1)).toEqual(['plan', { model: 'qwen3.5-4b-q4', card: 'amd-7551' }]);
    expect((cat.c().body as ModelChoiceBody).candidates[0]!.blocked).toContain('does not fit your AMD Radeon AI PRO R9700');
    expect(f.local.did('setup')).toHaveLength(1);

    // 3. Pre-change record with NO stored card fails closed: refuses STALE and revises with pinned card, never starts
    const legacy = f.managed.placeComponent({
      sessionId: a.s.id, type: 'model-choice',
      body: {
        candidates: [{
          source: { kind: 'hub', repo: REPO, revision: SHA, choice: CHOICE },
          name: REPO, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'likely-compatible',
          launchWindow: 65_536, windows: [32_768, 65_536], tight: [],
        }],
        rankedBy: 'fit', madeBy: { tool: 'setup' },
      },
    });
    f.local.live.set(REPO, judged());
    await expect(f.managed.actComponent(a.s.id, legacy.id, press(legacy, 'setup-1'))).rejects.toMatchObject({ code: 'STALE', message: expect.stringMatching(/did not pin a graphics card/) });
    expect((f.managed.component(a.s.id, legacy.id).body as ModelChoiceBody).candidates[0]!.source).toMatchObject({ card: 'nvidia-2702' });
    expect(f.local.did('setup')).toHaveLength(1);

    // Pre-change catalog record with NO stored card also fails closed
    f.local.plans.set('qwen3.8-9b-q4', planned({ id: 'qwen3.8-9b-q4' }));
    const legacyCat = f.managed.placeComponent({
      sessionId: a.s.id, type: 'model-choice',
      body: {
        candidates: [{
          source: { kind: 'catalog', id: 'qwen3.8-9b-q4' },
          name: 'Qwen3.8 9B', label: 'Qwen3.8 9B (Q4_K_M)', rank: 1, verdict: 'fits this PC',
          launchWindow: 65_536, windows: [32_768, 65_536], tight: [],
        }],
        rankedBy: 'fit', madeBy: { tool: 'setup' },
      },
    });
    await expect(f.managed.actComponent(a.s.id, legacyCat.id, press(legacyCat, 'setup-1'))).rejects.toMatchObject({ code: 'STALE', message: expect.stringMatching(/did not pin a graphics card/) });
    expect((f.managed.component(a.s.id, legacyCat.id).body as ModelChoiceBody).candidates[0]!.source).toMatchObject({ card: 'nvidia-2702' });
    expect(f.local.did('setup')).toHaveLength(1);
  }, 60_000);
});

describe('one click, recorded first, never repeated', () => {
  it('the same press twice is one download; another window\'s press meets the lock; a refused run is recorded refused', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    let release!: () => void; f.local.hold = new Promise((r) => { release = r; });
    const a = f.managed.actComponent(s.id, c().id, press(c(), 'download-1', undefined, 'press-dbl01'));
    const b = f.managed.actComponent(s.id, c().id, press(c(), 'download-1', undefined, 'press-dbl01'));
    await new Promise((r) => setTimeout(r, 50));
    await expect(f.managed.actComponent(s.id, c().id, press(f.managed.component(s.id, c().id), 'setup-1', undefined, 'press-win02'))).rejects.toMatchObject({ code: 'CONFLICT' });
    // the same press id with another choice is another press: refused
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'download-1', 65_536, 'press-dbl01'))).rejects.toMatchObject({ code: 'CONFLICT' });
    release();
    await Promise.all([a, b]);
    expect(f.local.did('download')).toHaveLength(1);
    const r = await placed(f);
    f.local.setup = async () => { throw coded('The window 131,072 does not fit this card.', 'CONFLICT'); };
    const v = await f.managed.actComponent(r.s.id, r.c().id, press(r.c(), 'setup-1'));
    expect(lastPress(v)).toMatchObject({ status: 'refused', reason: 'The window 131,072 does not fit this card.' });
    expect(v.state).toBe('open');
  }, 60_000);

  it('a crash after the press was recorded: after the restart it reads recorded, and the same press downloads nothing', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    f.deps.componentSeam = (point: string) => { if (point === 'pressed') throw new Error('process died here'); };
    await expect(f.managed.actComponent(s.id, c().id, press(c(), 'setup-1', undefined, 'press-crash1'))).rejects.toThrow('process died here');
    f.managed.detachForQuit(false);
    const again = new ManagedSessions({ ...(f.deps as unknown as ConstructorParameters<typeof ManagedSessions>[0]), componentSeam: undefined, operations: new OrchestrationStore(f.config.dataDir) });
    cleanup.push(() => again.shutdown());
    const after = again.component(s.id, c().id);
    expect(lastPress(after)).toMatchObject({ id: 'press-crash1', status: 'recorded' });
    await again.actComponent(s.id, after.id, press(after, 'setup-1', undefined, 'press-crash1'));
    expect(f.local.did('setup')).toEqual([]);
  }, 60_000);

  it('the second snapshot: a press on a newer hardware reading with the same verdict keeps what it was made on', async () => {
    const f = modelApp(), { s, c } = await placed(f);
    f.local.live.set(REPO, judged({ hardwareAt: '2026-11-26T12:00:00.000Z' }));
    const v = await f.managed.actComponent(s.id, c().id, press(c(), 'download-1'));
    expect(v.evidence!.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect((f.managed.componentEvidence(s.id, c().id, 2).value as { candidates: ModelPin[] }).candidates[0]!.hardwareAt).toBe('2026-11-26T12:00:00.000Z');
  }, 60_000);
});

describe('(seam 2) the end hooks', () => {
  it('given, the card says how the job its press started ended, only for that job; an end heard before the press returned is kept', async () => {
    const f = modelApp({ hooks: true }), { s, c } = await placed(f);
    expect([f.local.setEnds.length, f.local.runEnds.length]).toEqual([1, 1]);
    await f.managed.actComponent(s.id, c().id, press(c(), 'download-1'));
    expect(c().text).toContain('The download was started; Local models shows how it goes.');
    f.local.setEnds[0]!({ id: 'set-other', state: 'done', repo: 'x/y', revision: SHA });
    f.local.setEnds[0]!({ id: 'set-1', state: 'running', repo: REPO, revision: SHA });
    expect(c().text).toContain('The download was started');
    f.local.setEnds[0]!({ id: 'set-1', state: 'failed', repo: REPO, revision: SHA, detail: 'Hugging Face stopped answering.' });
    expect((c().body as ModelChoiceBody).ended).toEqual([{ job: 'set-1', state: 'failed', detail: 'Hugging Face stopped answering.' }]);
    expect(c().text.split('\n').at(-2)).toBe('Last press: download-1. The download it started failed: Hugging Face stopped answering.');
    // a set-up whose end is heard while its press is still being run
    const g = await placed(f);
    f.local.setup = async (args) => { f.local.calls.push(['setup', args]); f.local.runEnds[0]!({ id: 'run-9', state: 'done', model: { id: 'm', name: 'M' } }); return { id: 'run-9' }; };
    const v = await f.managed.actComponent(g.s.id, g.c().id, press(g.c(), 'setup-1'));
    expect(v.text.split('\n').at(-2)).toBe('Last press: setup-1. The set-up it started finished.');
    f.cards.close();
    expect([f.local.setEnds.length, f.local.runEnds.length]).toEqual([0, 0]);
  }, 60_000);

  it('a set and a run that each end failed with a 2,000-character detail are fitted and shown as failed on the card', async () => {
    const f = modelApp({ hooks: true });
    const longSetDetail = `download failed:\n${'x'.repeat(2_000)}`;
    const longRunDetail = `llama-server exited:\n${'y'.repeat(2_000)}`;
    expect(longSetDetail.length).toBeGreaterThan(2_000);
    expect(longRunDetail.length).toBeGreaterThan(2_000);

    const a = await placed(f);
    const vSet = await f.managed.actComponent(a.s.id, a.c().id, press(a.c(), 'download-1'));
    f.local.setEnds[0]!({ id: 'set-1', state: 'failed', repo: REPO, revision: SHA, detail: longSetDetail });
    const setEnd = (a.c().body as ModelChoiceBody).ended;
    expect(a.c().rev).toBe(vSet.rev + 1);
    expect(setEnd).toHaveLength(1);
    expect(setEnd![0]).toMatchObject({ job: 'set-1', state: 'failed' });
    expect(setEnd![0]!.detail!.length).toBe(300);
    expect(setEnd![0]!.detail!.endsWith('…')).toBe(true);
    expect(a.c().text).toContain('Last press: download-1. The download it started failed: download failed: ');
    expect(a.c().text).not.toContain('The download was started');

    const b = await placed(f);
    const vRun = await f.managed.actComponent(b.s.id, b.c().id, press(b.c(), 'setup-1'));
    f.local.runEnds[0]!({ id: 'run-1', state: 'failed', model: { id: 'm', name: 'M' }, detail: longRunDetail });
    const runEnd = (b.c().body as ModelChoiceBody).ended;
    expect(b.c().rev).toBe(vRun.rev + 1);
    expect(runEnd).toHaveLength(1);
    expect(runEnd![0]).toMatchObject({ job: 'run-1', state: 'failed' });
    expect(runEnd![0]!.detail!.length).toBe(300);
    expect(runEnd![0]!.detail!.endsWith('…')).toBe(true);
    expect(b.c().text).toContain('Last press: setup-1. The set-up it started failed: llama-server exited: ');
    expect(b.c().text).not.toContain('The set-up was started');

    f.cards.close();
  }, 60_000);
});

describe('the act route with the option', () => {
  it('takes the option in its strict body; a forged field is refused; the bridge\'s secret and a missing token reach nothing', async () => {
    const f = modelApp(), { s, c } = await placed(f), url = `/api/managed/sessions/${s.id}/components/${c().id}/act`, act = ownerAct(f.ctx);
    const body = press(c(), 'setup-1', 131_072, 'press-route1');
    for (const extra of [{ repo: 'evil/model' }, { revision: 'b'.repeat(40) }, { choice: 'Q8_0' }, { window: 131_072 }, { card: 'nvidia-2702' }]) {
      expect(await call(f.app, 'POST', url, { ...body, ...extra }, act), JSON.stringify(extra)).toMatchObject({ status: 400 });
    }
    expect(await call(f.app, 'POST', url, { ...body, option: 'big' }, act)).toMatchObject({ status: 400 });
    const secret = f.ctx.turnTools.open(s.id);
    expect(await call(f.app, 'POST', url, body, { ...NO_PAGE_KEY, 'x-agentic-os-turn-tools': secret })).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    expect((await call(f.app, 'POST', url, body, { origin: act.origin! })).status).toBe(403);
    expect(f.local.calls).toEqual([]);
    expect(await call(f.app, 'POST', url, body, act)).toMatchObject({ status: 200, json: { state: 'acted' } });
    expect(f.local.did('setup')).toEqual([['setup', { ...HUB_SETUP, window: 131_072 }]]);
  }, 60_000);

  it('Tell the agent goes as the person\'s message and starts nothing', async () => {
    const f = modelApp(), { s, c } = await placed(f), before = f.turns.calls.length;
    const v = await f.managed.replyComponent(s.id, c().id, { rev: c().rev, interactionId: 'press-tell01', reply: 'chosen', value: { candidate: 1, window: 65_536 } });
    expect(v).toMatchObject({ state: 'open', interactions: [{ kind: 'reply', reply: 'chosen', status: 'sent' }] });
    await new Promise((r) => setTimeout(r, 200));
    expect(f.turns.calls.length).toBe(before + 1);
    expect(f.turns.calls[before]!.spec.text).toContain(`I'd use "${REPO}" (Q4_K_M) at 65,536 tokens. Nothing was downloaded or set up.`);
    expect(f.local.calls).toEqual([]);
    await f.finish(s.id, f.turns.calls[before]!);
  }, 60_000);
});

// The three seams as defaultModelCardDeps connects them (2026-11-28): Model Intelligence's own hubSavedOpen,
// ModelLibrary.onSetFinished and OneClick.onRunFinished, on a loopback stand-in for Hugging Face, a temp models folder and
// stand-in set-up steps. Only what starts a job (download, setup) and the free space are stand-ins, so a press starts a real
// set or one-press run of the stand-ins; nothing reaches the network and no model server starts.
describe('(seams connected) the default deps with Model Intelligence\'s real interfaces', () => {
  const RREPO = 'someone/Tiny-8B-GGUF', RREV = 'd'.repeat(40);
  const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  function gguf(fill: number, seed: number): Buffer {
    const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
    const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
    const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
    const kv: Array<[string, Buffer]> = [['general.architecture', Buffer.concat([u32(8), str('llama')])], ['llama.block_count', Buffer.concat([u32(4), u32(32)])], ['llama.context_length', Buffer.concat([u32(4), u32(131072)])],
      ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])], ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])], ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])], ['tokenizer.ggml.tokens', Buffer.concat([u32(9), u32(8), u64(500_000)])]];
    const parts: Buffer[] = [Buffer.from('GGUF'), u32(3), u64(291), u64(kv.length)];
    for (const [k, v] of kv) parts.push(str(k), v);
    return Buffer.concat([...parts, Buffer.from(Array.from({ length: fill }, (_, i) => (i * seed + seed) & 0xff))]);
  }
  const FILES: Record<string, Buffer> = { 'Tiny-8B-Q4_K_M.gguf': gguf(40_000, 3), 'Tiny-8B-Q8_0.gguf': gguf(70_000, 5), 'set-part.gguf': Buffer.alloc(65_536, 0x42) };
  const LISTING = { id: RREPO, sha: RREV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation', gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072 },
    siblings: Object.entries(FILES).filter(([p]) => p.startsWith('Tiny')).map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: digest(b), size: b.length } })) };
  const gpu = (id: string, name: string, totalGiB: number, freeGiB: number): GpuFact => ({ id, name, vendor: 'nvidia', vendorId: null, deviceId: id, driver: null, integrated: { value: false, source: 'vulkaninfo' },
    dedicatedTotalBytes: { value: totalGiB * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: (totalGiB - freeGiB) * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: freeGiB * GIB, source: 'gpu-counters' } });
  const HW: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu('nvidia-2702', 'NVIDIA GeForce RTX 4080 SUPER', 16, 14)], left: [],
    memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
  const START = { model: { id: 'tiny-8b', name: 'Tiny 8B' }, folders: { models: 'C:\\L\\models', engines: 'C:\\L\\engines' }, window: 32768 };
  type Step = (c: StepContext) => Promise<StepOutcome>;
  const waits: Step = (c) => new Promise((_res, rej) => c.signal.addEventListener('abort', () => rej(new Error('stopped')), { once: true }));
  function steps(over: Partial<Record<OneClickStepId, Step>> = {}): OneClickSteps {
    const facts: Partial<Record<OneClickStepId, StepOutcome['facts']>> = { engine: { program: 'C:\\E\\llama-server.exe' }, model: { modelPath: 'C:\\M\\m.gguf' }, profile: { profileId: 'abc12345', alias: 'm' }, connect: { endpoint: 'profile-abc12345' } };
    const run = Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async (c: StepContext) => (over[id] ? over[id]!(c) : { detail: `${id} done.`, ...(facts[id] ? { facts: facts[id] } : {}) })])) as OneClickSteps['run'];
    return { run, cancel: async () => undefined };
  }

  /** The components app with a real ModelLibrary on a loopback Hugging Face and a real OneClick on stand-in steps, and a
   * ModelCards on defaultModelCardDeps: download, setup and freeSpace alone stood in. */
  async function realApp(o: { steps?: Partial<Record<OneClickStepId, Step>>; fail?: string; hold?: boolean } = {}) {
    const f = app(cleanup), seen: string[] = [];
    let release!: () => void, sent!: () => void;
    const held = new Promise<void>((r) => { release = r; }), started = new Promise<void>((r) => { sent = r; });
    const server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      seen.push(p);
      if (p === `/api/models/${RREPO}`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(LISTING));
      const prefix = `/${RREPO}/resolve/${RREV}/`, name = p.startsWith(prefix) ? p.slice(prefix.length) : '', b = FILES[name];
      if (!b || name === o.fail) return void res.writeHead(404).end();
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), b.length - 1) : b.length - 1, part = b.subarray(start, end + 1);
      if (o.hold && name === 'set-part.gguf') { res.writeHead(200, { 'content-length': b.length }); res.write(b.subarray(0, 1024), () => sent()); void held.then(() => { if (!res.destroyed) res.end(b.subarray(1024)); }); return; }
      res.writeHead(m ? 206 : 200, { 'content-length': part.length, ...(m ? { 'content-range': `bytes ${start}-${end}/${b.length}` } : {}) }).end(part);
    });
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    cleanup.push(() => { release(); server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); });
    const folder = path.join(f.root, 'models');
    fs.mkdirSync(folder, { recursive: true });
    const lib = new ModelLibrary({ dataDir: f.config.dataDir, pause: f.ctx.pause, drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }), allowLoopbackHttp: true, hubBase: `http://127.0.0.1:${port}` });
    lib.addFolder(folder);
    const oc = new OneClick({ dataDir: f.config.dataDir, pause: f.ctx.pause, steps: steps(o.steps), deps: () => ({ home: f.root, hardware: () => null, catalog: () => { throw new Error('not read'); }, detection: () => null, engines: () => undefined, models: () => undefined, profiles: () => undefined, endpoints: () => [], paused: () => undefined }) });
    cleanup.push(() => lib.shutdown(), () => oc.shutdown());
    f.ctx.localModels = lib; f.ctx.localOneClick = oc;
    localHardware(f.ctx, { latest: () => HW, read: async () => HW } as unknown as HardwareProfiler);
    const jobs: Array<[string, unknown]> = [];
    const set = { repo: RREPO, revision: RREV, folder, files: [{ path: 'set-part.gguf', bytes: FILES['set-part.gguf']!.length, sha256: digest(FILES['set-part.gguf']!) }] };
    const deps: ModelCardDeps = { ...defaultModelCardDeps(f.ctx),
      download: async (ref) => { jobs.push(['download', ref]); return lib.startSet(set); },
      setup: async (args) => { jobs.push(['setup', args]); return oc.start(START); },
      freeSpace: async () => ({ drive: 'D:', freeBytes: 500 * GIB }) };
    const cards = new ModelCards(f.ctx, deps);
    cleanup.push(() => cards.close());
    f.deps.componentActions = (type: string) => (type === 'model-choice' || type === 'model-compare' ? cards.port : undefined);
    const e = { ...f, local: new StandIn(), cards } as unknown as ReturnType<typeof modelApp>;
    return { f, e, lib, oc, cards, seen, jobs, release, started };
  }
  /** A card placed from what the strict saved-only read answers now (a kept copy made by one hubOpened first). */
  async function savedCard(r: Awaited<ReturnType<typeof realApp>>) {
    await hubOpened(r.f.ctx, RREPO, { ownerPage: false });
    const saved = await hubSavedOpen(r.f.ctx, RREPO);
    expect(saved).not.toBeNull();
    return placed(r.e, [{ rank: 1, opened: saved!.opened as HubOpen & { assessment: AssessmentView }, assessment: saved!.assessment }]);
  }
  const portPress = (c: ComponentView, action: string) => ({ record: c as unknown as ComponentRecord, action, place: { door: false }, kept: () => undefined });
  const endedOf = (c: ComponentView) => (c.drawable ? (c.body as ModelChoiceBody).ended ?? [] : []);

  it('wires all three: the saved-only read is Model Intelligence\'s, and both end hooks are subscribed on the real services', async () => {
    const r = await realApp(), d = defaultModelCardDeps(r.f.ctx);
    expect([typeof d.hubSavedOpen, typeof d.onSetFinished, typeof d.onRunFinished]).toEqual(['function', 'function', 'function']);
    // with neither service present the hooks hear nothing and answer an unsubscribe; the read answers null
    const g = app(cleanup), bare = defaultModelCardDeps(g.ctx);
    g.ctx.localModels = undefined; g.ctx.localOneClick = undefined;
    expect(typeof bare.onSetFinished!(() => undefined)).toBe('function');
    expect(typeof bare.onRunFinished!(() => undefined)).toBe('function');
    expect(await bare.hubSavedOpen!(RREPO, {})).toBeNull();
  }, 60_000);

  it('a press on a Hugging Face candidate with a kept copy passes the precheck with no request to Hugging Face and no open', async () => {
    const r = await realApp(), { c } = await savedCard(r), before = r.seen.length;
    const open = vi.spyOn(r.lib, 'hubOpen').mockImplementation(() => { throw new Error('the press must not open online'); });
    const inspect = vi.spyOn(r.lib, 'hubInspect').mockImplementation(() => { throw new Error('the press must not inspect online'); });
    expect(await r.cards.port.precheck(portPress(c(), 'download-1'))).toEqual({ ok: true });
    expect(await r.cards.port.precheck(portPress(c(), 'setup-1'))).toEqual({ ok: true });
    expect([open.mock.calls.length, inspect.mock.calls.length, r.seen.length - before]).toEqual([0, 0, 0]);
    open.mockRestore(); inspect.mockRestore();
  }, 60_000);

  it('with no kept copy the press is refused STALE, nothing recorded, nothing started, nothing sent', async () => {
    const r = await realApp(), never = 'someone/Never-Opened-GGUF', { s, c } = await placed(r.e, [judged({ repo: never })]);
    await expect(r.f.managed.actComponent(s.id, c().id, press(c(), 'download-1'))).rejects.toMatchObject({ code: 'STALE', message: MODEL_NO_KEPT_READING(never) });
    await expect(r.f.managed.actComponent(s.id, c().id, press(c(), 'setup-1'))).rejects.toMatchObject({ code: 'STALE', message: MODEL_NO_KEPT_READING(never) });
    expect(c()).toMatchObject({ rev: 1, interactions: [] });
    expect([r.jobs, r.seen]).toEqual([[], []]);
  }, 60_000);

  for (const state of ['done', 'failed', 'cancelled'] as const) {
    it(`a download set that ends ${state} is written on the card once, through ModelLibrary.onSetFinished`, async () => {
      const r = await realApp(state === 'failed' ? { fail: 'set-part.gguf' } : state === 'cancelled' ? { hold: true } : {}), { s, c } = await savedCard(r);
      const v = await r.f.managed.actComponent(s.id, c().id, press(c(), 'download-1'));
      const id = r.lib.setView()!.id;
      if (state === 'cancelled') { await r.started; await r.lib.cancelSet(); }
      await waitFor(() => (endedOf(c()).length ? true : undefined));
      const [end] = endedOf(c());
      expect(endedOf(c())).toEqual([{ job: id, state, ...(end!.detail ? { detail: end!.detail } : {}) }]);
      expect(c().rev).toBe(v.rev + 1);
      await new Promise((res) => setTimeout(res, 200));
      expect([endedOf(c()).length, c().rev]).toEqual([1, v.rev + 1]);
      expect(r.jobs).toEqual([['download', expect.objectContaining({ repo: RREPO, revision: RREV })]]);
    }, 60_000);
  }

  for (const state of ['done', 'failed', 'cancelled'] as const) {
    it(`a one-press set-up that ends ${state} is written on the card once, through OneClick.onRunFinished`, async () => {
      const r = await realApp({ steps: state === 'failed' ? { model: async () => { throw new Error('connection cut'); } } : state === 'cancelled' ? { model: waits } : {} }), { s, c } = await savedCard(r);
      const v = await r.f.managed.actComponent(s.id, c().id, press(c(), 'setup-1'));
      const id = r.oc.view()!.id;
      if (state === 'cancelled') { await waitFor(() => (r.oc.view()?.step === 'model' ? true : undefined)); await r.oc.cancel(); }
      await r.oc.settled();
      await waitFor(() => (endedOf(c()).length ? true : undefined));
      const [end] = endedOf(c());
      expect(endedOf(c())).toEqual([{ job: id, state, ...(end!.detail ? { detail: end!.detail } : {}) }]);
      expect(c().rev).toBe(v.rev + 1);
      await new Promise((res) => setTimeout(res, 200));
      expect([endedOf(c()).length, c().rev]).toEqual([1, v.rev + 1]);
      expect(r.jobs).toEqual([['setup', expect.objectContaining({ hub: { repo: RREPO, revision: RREV, choice: expect.any(String) } })]]);
    }, 60_000);
  }

  it('round-2 regression: long WinGet engine path (>120 chars) on catalog model-choice card succeeds on press; real drift revises cleanly and returns current on 409', async () => {
    const f = modelApp();
    const longEngine = 'llama.cpp server found at C:\\Users\\you\\AppData\\Local\\Microsoft\\WinGet\\Packages\\ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe\\llama-server.exe';
    expect(longEngine.length).toBeGreaterThan(120);
    const planA: OneClickPlan = {
      ...planned({ id: 'gemma4-26b-a4b-ud-q5km', name: 'Gemma 4 26B A4B', window: 262_144, windows: [[262_144, true], [131_072, true], [65_536, true], [32_768, true]] }),
      card: 'AMD Radeon AI PRO R9700',
      cards: [{ id: '1002-7551-0', name: 'AMD Radeon AI PRO R9700', short: 'R9700', totalBytes: null, freeBytes: null }],
      cardChosen: '1002-7551-0',
      engine: { have: true, label: longEngine, program: 'C:\\llama-server.exe', short: 'llama-server.exe' },
    };
    f.local.plans.set('gemma4-26b-a4b-ud-q5km', planA);
    const cat = await placed(f, [], { madeBy: { tool: 'setup' }, catalog: 'gemma4-26b-a4b-ud-q5km', cardName: undefined });
    const storedEngine = (cat.c().body as ModelChoiceBody).candidates[0]!.engine!;
    expect(storedEngine.length).toBe(120);
    expect(storedEngine.endsWith('…')).toBe(true);

    // Pressing Download and set up via HTTP act route must succeed (previously hit false STALE loop with swallowed Zod revision)
    const url = `/api/managed/sessions/${cat.s.id}/components/${cat.c().id}/act`;
    const ok = await call(f.app, 'POST', url, press(cat.c(), 'setup-1', 262_144, 'press-winget1'), ownerAct(f.ctx));
    expect(ok).toMatchObject({ status: 200, json: { state: 'acted' } });
    expect(f.local.did('setup').at(-1)).toEqual(['setup', { model: 'gemma4-26b-a4b-ud-q5km', another: true, card: '1002-7551-0', window: 262_144 }]);

    // When engine genuinely changes to a different >120-char path, STALE revision is fitted cleanly (not swallowed) and HTTP 409 carries `current` without `acting`
    const cat2 = await placed(f, [], { madeBy: { tool: 'setup' }, catalog: 'gemma4-26b-a4b-ud-q5km', cardName: undefined });
    const otherLongEngine = 'llama.cpp server found at D:\\Custom\\Tools\\Builds\\llama-cpp-vulkan-b9999-win-x64-very-long-directory-name-exceeding-limit\\llama-server.exe';
    expect(otherLongEngine.length).toBeGreaterThan(120);
    f.local.plans.set('gemma4-26b-a4b-ud-q5km', { ...planA, engine: { have: true, label: otherLongEngine, program: 'D:\\llama-server.exe', short: 'llama-server.exe' } });
    const stale = await call(f.app, 'POST', `/api/managed/sessions/${cat2.s.id}/components/${cat2.c().id}/act`, press(cat2.c(), 'setup-1', 262_144, 'press-winget2'), ownerAct(f.ctx));
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: 'STALE', current: { id: cat2.c().id, rev: 2, state: 'open' } });
    expect((stale.json as { current?: { acting?: string } }).current?.acting).toBeUndefined();
    expect(cat2.c().rev).toBe(2);
    expect((cat2.c().body as ModelChoiceBody).notice).toContain('deployment settings changed');
  }, 60_000);

  it('round-2 regression: precheckHub refuses unread hardware with CONFLICT without wiping the card, and returns current on real STALE revision', async () => {
    const f = modelApp();
    const a = await placed(f, [judged()]);
    const act = ownerAct(f.ctx);
    const url = `/api/managed/sessions/${a.s.id}/components/${a.c().id}/act`;

    // Unread hardware after restart: must refuse CONFLICT and keep rev 1 + candidates intact
    const unread = judged({ verdict: 'unknown-missing-evidence', launch: { cardId: null, card: null, window: null } });
    unread.assessment.how = { choice: CHOICE, label: 'Q4_K_M', window: null, card: null, cardId: null, engine: 'llama.cpp', backend: 'cpu', says: '' };
    f.local.live.set(REPO, unread);
    const noHw = await call(f.app, 'POST', url, press(a.c(), 'setup-1', 65_536, 'press-nohw1'), act);
    expect(noHw).toMatchObject({ status: 409, json: { code: 'CONFLICT', error: expect.stringMatching(/graphics card has not been read yet/) } });
    expect(a.c()).toMatchObject({ rev: 1, state: 'open', interactions: [] });

    // Real verdict/window change: STALE revision returned in `current` so the page updates immediately
    f.local.live.set(REPO, judged({ launch: { window: 32_768 } }));
    const stale = await call(f.app, 'POST', url, press(a.c(), 'setup-1', 65_536, 'press-stale1'), act);
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: 'STALE', current: { id: a.c().id, rev: 2, state: 'open' } });
    expect((stale.json as { current?: { acting?: string } }).current?.acting).toBeUndefined();
    expect(f.local.did('setup')).toEqual([]);
  }, 60_000);
});
