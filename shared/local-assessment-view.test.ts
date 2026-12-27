import { describe, expect, it } from 'vitest';
import { TIGHT_LABEL, TIGHT_WORDS, type GpuFact, type HardwareProfile } from './local-hardware.js';
import type { GgufFacts } from './local-models.js';
import type { HubListing } from './local-hub.js';
import { openView, type HubHeader } from './local-hub-search.js';
import { buildUnavailableAssessment, buildUserModelAssessment, type FailureCategory, type UserModelAssessment, type UserVerdict } from './local-assessment.js';
import {
  ESTIMATE_LINE, NOT_FOUND_WHY, PROCESSOR_BY_HAND, VERDICT_WORDS, agentAnswer, analyzeOptionsOf, buildAssessmentView, clipWhy, failureWhy, freshWords, launchChoice, notFoundAnswer, looksLikeTarget, plain, runPlan, spokenAnswer, targetOf,
  type AssessmentView, type FreshView, type RunPlan,
} from './local-assessment-view.js';

/**
 * "Can it run here?" (Model Intelligence slice 1, 2026-11-24): the one word table the panel, the agents and the voice read,
 * and the view of an opened repository. Pure: recorded shapes only, no network, no file.
 */

const GIB = 1024 ** 3;
const SHA = 'a'.repeat(64), REV = 'c'.repeat(40);
const gpu: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const HW: HardwareProfile = { at: '2026-11-24T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus: [gpu], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
/** 32 layers, 8 KV heads of 128: 128 KiB of context a token at f16, so 65,536 tokens need 8 GiB and 131,072 need 16. */
const FACTS: GgufFacts = { version: 3, architecture: 'llama', name: 'Tiny 8B', sizeLabel: '8B', parameters: null, quantization: null, quantSource: null, contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] };
const LISTING: HubListing = {
  repo: 'someone/Tiny-8B-GGUF', revision: 'main', sha: REV, gated: false, licence: 'mit', truncated: false, skipped: 0, stated: { contextTokens: 131072, architecture: 'llama' },
  files: [{ path: 'Tiny-8B-Q4_K_M.gguf', bytes: 3 * GIB, sha256: SHA }, { path: 'Tiny-8B-Q8_0.gguf', bytes: Math.round(4.5 * GIB), sha256: SHA }],
  extra: { pipelineTag: 'text-generation', libraryName: null, tags: ['gguf'], baseModel: null, safetensors: null },
};
const HEADER: HubHeader = { file: 'Tiny-8B-Q4_K_M.gguf', facts: FACTS, readBytes: 1024 * 1024 };
const INSPECTION = { repo: LISTING.repo, sha: REV, gated: false as const, licence: 'mit', pipelineTag: 'text-generation', libraryName: null, tags: ['gguf'], baseModel: null, siblings: LISTING.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })), safetensors: null, hfGguf: { contextLength: 131072, architecture: 'llama' }, ggufHeader: FACTS, transformersConfig: null, adapterConfig: null, modelIndex: null };
const FRESH: FreshView = { status: 'live', at: '2026-11-24T10:00:00.000Z', commit: REV, says: freshWords('live', '2026-11-24T10:00:00.000Z', REV) };
const OPEN = openView({ listing: LISTING, header: HEADER, hardware: HW });
const NO_PLAN: RunPlan = { choice: null, card: null, ladder: null, window: null, projectorBytes: null, launchWindow: null, needsChoice: false, slots: 4 };

/** An assessment with the verdict and failure given (the rest of an unavailable one's shape). */
function fake(verdict: UserVerdict, failure: FailureCategory, more: Partial<UserModelAssessment['canRun']> = {}): UserModelAssessment {
  const a = buildUnavailableAssessment({ repo: LISTING.repo, failureCategory: 'unavailable-or-offline', headline: 'x', explanation: 'An explanation that says it is GPU-resident at 40 tok/s (Level 4 — Analytical compatibility).' });
  return { ...a, canRun: { ...a.canRun, verdict, failureCategory: failure, label: verdict, ...more } };
}
const viewOf = (a: UserModelAssessment, plan: RunPlan = NO_PLAN, owner = true): AssessmentView => buildAssessmentView({ assessment: a, open: OPEN, plan, hardware: HW, options: {}, fresh: FRESH, owner });

const VERDICTS: UserVerdict[] = ['verified-working', 'measured-same-card', 'likely-compatible', 'compatible-with-changes', 'unsupported-runtime', 'insufficient-resources', 'unknown-missing-evidence'];
const FAILURES: FailureCategory[] = ['none', 'unknown-architecture', 'missing-metadata', 'unsupported-runtime', 'insufficient-memory', 'non-standalone', 'gated-access', 'unavailable-or-offline'];

describe('the word table', () => {
  it('the seven verdicts each read differently, in the plan\'s words, and the voice says each differently', () => {
    const says = VERDICTS.map((v) => VERDICT_WORDS[v].says);
    expect(new Set(says).size).toBe(7);
    expect(says).toEqual(['Verified on this PC', 'Measured on your card, on another PC', 'Should run here (estimate)', 'Runs here with a change', 'Lattice Aspect\'s engine can\'t run this', 'Too large for this PC', 'Can\'t tell yet']);
    expect(VERDICTS.map((v) => [VERDICT_WORDS[v].signal, VERDICT_WORDS[v].style])).toEqual([['ok', 'filled'], ['ok', 'outline'], ['info', 'dashed'], ['warn', 'plain'], ['danger', 'plain'], ['danger', 'plain'], ['none', 'plain']]);
    // through the view (verified-working stays only for a record the app wrote: a fake one here carries none, so it reads as
    // measured on another PC, which is the next test's point)
    const spoken = VERDICTS.map((v) => spokenAnswer(viewOf(fake(v, 'none'))));
    expect(new Set(spoken.slice(1)).size).toBe(6);
  });

  it('the eight failure categories each read differently, and "unavailable" has its two forms', () => {
    const facts = { architecture: 'mamba9', missing: ['No layer count.'], needGiB: 22.4, freeGiB: 14, base: 'Qwen3-8B', savedAt: '2026-11-20T08:00:00.000Z', commit: REV };
    const lines = FAILURES.map((f) => failureWhy(f, facts));
    expect(new Set(lines).size).toBe(8);
    expect(lines[1]).toBe('Lattice Aspect doesn\'t know this model\'s design (mamba9) yet. The memory figure is rough, and whether llama.cpp runs it is unknown.');
    expect(lines[2]).toBe('The repository doesn\'t list what\'s needed to judge it: No layer count.');
    expect(lines[3]).toBe('This is a Safetensors model. Lattice Aspect runs GGUF files.');
    expect(lines[4]).toBe('Needs about 22 GiB; your card has 14 GiB free.');
    expect(lines[5]).toBe('This is an add-on for Qwen3-8B, not a model on its own.');
    expect(lines[6]).toBe('Hugging Face hides its files until you accept its terms.');
    expect(lines[7]).toBe('Couldn\'t reach Hugging Face; showing what was read on 2026-11-20 at commit ccccccc.');
    expect(failureWhy('unavailable-or-offline', { notFound: true })).toBe('Not found on Hugging Face.');
  });

  it('plain words: no "GPU-resident", "tok/s" or "Level 4" in what a person or an agent reads', () => {
    expect(plain('Fits GPU-resident at 40 tok/s (Level 4 — Analytical compatibility).')).toBe('Fits with every layer on the card at 40 tokens a second.');
    for (const v of VERDICTS) {
      const view = viewOf(fake(v, 'none'));
      const read = JSON.stringify([view.says, view.detail, view.why, view.how, view.howWell, agentAnswer(view), spokenAnswer(view)]);
      expect(read, v).not.toMatch(/GPU-resident|tok\/s|Level [1-5]/);
    }
  });
});

describe('an estimate never reads as measured', () => {
  it('the likely verdict is worded and drawn as an estimate; its sheet is dashed with the fixed line; no speed is made up', () => {
    const plan = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: {} });
    const a = buildUserModelAssessment(INSPECTION, HW, [], { requestedOptions: analyzeOptionsOf(plan, {}) });
    const v = viewOf(a, plan);
    expect(v.verdict).toBe('likely-compatible');
    expect([v.says, v.signal, v.style]).toEqual(['Should run here (estimate)', 'info', 'dashed']);
    expect(v.howWell).toMatchObject({ kind: 'not-measured', figure: null, says: 'Not measured on this card.' });
    const est = v.sources.find((s) => s.kind === 'estimate')!;
    expect(est.lines.at(-1)).toBe(ESTIMATE_LINE);
    expect(v.sources.some((s) => s.kind === 'measured')).toBe(false);
    // every window worked out is "estimate", never "measured"
    expect(v.ladder.every((r) => r.known !== 'measured')).toBe(true);
    expect(v.ladder.find((r) => r.chosen)).toMatchObject({ tokens: 65536, fits: true, known: 'estimate', how: 'estimate' });
    expect(spokenAnswer(v)).toBe('It should run on your RTX 4080 SUPER at 65,536 tokens. That\'s an estimate: nobody has measured it on this card.');
    expect(agentAnswer(v)).toMatchObject({ can_run: { verdict: 'likely-compatible', says: 'Should run here (estimate)' }, how: { label: 'Q8_0', window: 65536, card: 'NVIDIA GeForce RTX 4080 SUPER', engine: 'llama.cpp', backend: 'vulkan' }, how_well: { kind: 'not-measured', figure: null }, fresh: { status: 'live', commit: REV } });
    expect(Buffer.byteLength(JSON.stringify(agentAnswer(v)))).toBeLessThan(1_536);
  });

  it('a verified verdict without a record the app wrote reads as measured on your card, on another PC', () => {
    const a = fake('verified-working', 'none');
    const withRun: UserModelAssessment = { ...a, howWell: { ...a.howWell, tier: 'published-exact', exactMeasured: { recordId: 'r1', decodeTokPerSec: 61.4, prefillTokPerSec: null, ttftSeconds: null, peakVramGiB: null, servedContextTokens: 131072, runtimeSummary: 'llama-cpp / vulkan (native)', sourceName: 'a user file', recordedAt: '2026-11-01T00:00:00Z', evidenceTier: 'published-benchmark' } } };
    const v = viewOf(withRun);
    expect(v.verdict).toBe('measured-same-card');
    expect(v.says).toBe('Measured on your card, on another PC');
    expect(v.howWell).toMatchObject({ kind: 'measured-your-card', figure: 'about 61 tokens a second', atWindow: 131072 });
    expect(v.sources[0]).toMatchObject({ kind: 'measured', title: 'Measured on your card, on another PC', date: '2026-11-01' });
  });

  it('the ladder wins where the analyser\'s own figure differs: Set it up saves the ladder\'s window', () => {
    const plan = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: {} });
    const a = fake('insufficient-resources', 'insufficient-memory');
    const v = viewOf({ ...a, provenance: { ...a.provenance, rawAssessment: buildUserModelAssessment(INSPECTION, HW, [], {}).provenance.rawAssessment } }, plan);
    expect(v.verdict).toBe('likely-compatible');
    expect(v.constraints.some((c) => /Two estimates differ/.test(c))).toBe(true);
    // a window asked for that does not fit, with a shorter one that does: a change, naming the shorter window
    const longer = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: { window: 131072 } });
    const changed = viewOf({ ...a, provenance: { ...a.provenance, rawAssessment: buildUserModelAssessment(INSPECTION, HW, [], {}).provenance.rawAssessment } }, longer);
    expect([changed.verdict, changed.detail, changed.failure]).toEqual(['compatible-with-changes', 'a shorter window', 'insufficient-memory']);
    // the Q8_0 file (4.5 GiB) and 16 GiB of context at 131,072 tokens
    // (W1: said as the ladder judged it, the margin taken off the room, so it never reads as fitting)
    expect(changed.why).toMatch(/^At 131,072 tokens it needs about 20\.5 GiB, more than the 13\.0 GiB your card has room for \(14 GiB free, less 1 GiB kept spare\)\. 65,536 tokens fit with every layer on the card\.$/);
  });
});

describe('the page and Download and set up give one answer (MG1, the 2026-11-25 merge with the estimator)', () => {
  /** The 16 GiB card with this much free; driving a display (the estimator's reserve and its "tight, may spill" band). */
  const freeHw = (gib: number, display: boolean): HardwareProfile => ({ ...HW, gpus: [{ ...gpu, ...(display ? { drivesDisplay: { value: true, source: 'display-config' as const } } : {}), dedicatedUsedBytes: { value: 16 * GIB - Math.round(gib * GIB), source: 'gpu-counters' }, dedicatedFreeBytes: { value: Math.round(gib * GIB), source: 'gpu-counters' } }] });
  /** The Q4_K_M file (3 GiB) judged on that card: the plan and the view, the analyser asked as the server asks it. */
  const page = (hw: HardwareProfile, more: Record<string, unknown> = {}) => {
    const options = { choice: '/Tiny-8B-Q4_K_M', ...more };
    const open = openView({ listing: LISTING, header: HEADER, hardware: hw });
    const plan = runPlan({ open, header: HEADER, hardware: hw, catalog: null, options });
    const a = buildUserModelAssessment(INSPECTION, hw, [], { requestedOptions: analyzeOptionsOf(plan, options) });
    return { plan, v: buildAssessmentView({ assessment: a, open, plan, hardware: hw, options, fresh: FRESH, owner: true }) };
  };
  const ref = { repo: LISTING.repo, revision: REV, choice: '/Tiny-8B-Q4_K_M' };
  const FULL = 'NVIDIA GeForce RTX 4080 SUPER';

  it('only 16,384 fits plainly: the page judges with one-click\'s step-down, shows 16,384 with the ladder\'s note, and hands 16,384 over', () => {
    const { plan, v } = page(freeHw(7, false));
    expect(plan.ladder!.options.map((w) => [w.tokens, w.fits])).toEqual([[131072, false], [65536, false], [32768, false], [16384, true], [8192, true], [4096, true]]);
    expect([plan.window, plan.launchWindow, plan.launchBlock]).toEqual([16384, 16384, undefined]);
    expect(v.verdict).toBe('likely-compatible');
    expect(v.how?.says).toMatch(/^Q4_K_M · 16,384 tokens · RTX 4080 SUPER/);
    expect(v.ladderNote).toMatch(/^Shorter than the usual list: 16,384 tokens \(an estimate\) is set because no window from 32,768 tokens up fits your NVIDIA GeForce RTX 4080 SUPER/);
    expect(v.launch).toMatchObject({ window: 16384, notes: [] });
    expect(v.launch?.says).toBe('Download and set up runs Q4_K_M at 16,384 tokens on your RTX 4080 SUPER, as shown above.');
    expect(launchChoice(ref, v)).toEqual({ hub: ref, another: true, window: 16384, card: 'nvidia-2702' });
  });

  it('only a tight window fits: none is preset, one-click\'s own sentence, no set-up; choosing it offers set-up at that window', () => {
    const { plan, v } = page(freeHw(5.9, true));
    expect(plan.ladder!.options.find((w) => w.tokens === 4096)).toMatchObject({ fits: true, tight: true });
    expect([plan.window, plan.needsChoice, plan.launchWindow, plan.launchBlock]).toEqual([null, true, null, { kind: 'tight', window: 4096 }]);
    expect(v.tight).toBe(true);
    expect(v.why).toMatch(/^Only a tight window fits \(4,096 tokens\)\. Tight, may spill: .* Choose a window under Show the working to set it up\.$/);
    expect(v.why).toContain(TIGHT_WORDS);
    expect(v.how?.says).toMatch(/a window for you to choose \(only a tight one fits\)/);
    expect(v.ladder.filter((r) => r.tight).every((r) => r.how.startsWith(TIGHT_LABEL) && !r.chosen)).toBe(true);
    expect(v.selectors.window?.options.find((o) => o.value === 4096)?.label).toBe('4,096 tokens · tight, may spill');
    // one-click's own words (shared/local-oneclick.ts, windowNeedsChoice), verbatim, and no window handed over
    expect(v.launch).toMatchObject({ needsChoice: true, window: null });
    expect(v.launch?.blocked).toBeUndefined();
    expect(v.launch?.says).toBe(`No window fits your ${FULL} plainly: only 4,096 tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.`);
    expect(launchChoice(ref, v)).toEqual({ hub: ref, another: true, card: 'nvidia-2702' });
    // the person chooses the tight window: it is the window, still labelled tight, and set-up is offered at it
    const c = page(freeHw(5.9, true), { window: 4096 });
    expect([c.plan.launchWindow, c.plan.launchTight, c.plan.launchBlock]).toEqual([4096, true, undefined]);
    expect(c.v.tight).toBe(true);
    expect(c.v.how?.says).toMatch(/4,096 tokens \(tight, may spill\)/);
    expect(c.v.launch).toMatchObject({ window: 4096, notes: [] });
    expect(c.v.launch?.needsChoice).toBeUndefined();
    expect(launchChoice(ref, c.v)).toEqual({ hub: ref, another: true, window: 4096, card: 'nvidia-2702' });
  });

  it('no window fits even tightly: the page says too large, shows the window one-click names, and never offers set-up; a "does not fit" window chosen is never handed over', () => {
    const { plan, v } = page(freeHw(4, false));
    expect(plan.ladder!.options.every((w) => w.known && !w.fits)).toBe(true);
    expect([plan.window, plan.launchWindow, plan.launchBlock]).toEqual([4096, null, { kind: 'none', window: 4096 }]);
    expect(v.how?.says).toMatch(/^Q4_K_M · 4,096 tokens \(does not fit\) · /);
    expect(v.launch).toMatchObject({ blocked: true, window: null });
    expect(v.launch?.says).toBe(`No window fits your ${FULL} plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered. Choose a smaller file or a smaller model.`);
    expect(launchChoice(ref, v)).toEqual({ hub: ref, another: true, card: 'nvidia-2702' });
    // the person chooses a window that does not fit: still no set-up, and still no window handed over
    const asked = page(freeHw(4, false), { window: 8192 });
    expect([asked.plan.launchWindow, asked.plan.launchBlock]).toEqual([null, { kind: 'asked', window: 8192 }]);
    expect(asked.v.launch).toMatchObject({ blocked: true, window: null });
    expect(asked.v.launch?.says).toBe(`8,192 tokens does not fit your ${FULL}, and no window fits it plainly, so Download and set up is not offered. Choose a smaller file or a smaller model.`);
    expect(launchChoice(ref, asked.v)).not.toHaveProperty('window');
    // where a shorter window fits, a longer one chosen that does not is not handed over either: the person picks one that fits
    const roomy = page(freeHw(7, false), { window: 65536 });
    expect([roomy.v.verdict, roomy.v.detail]).toEqual(['compatible-with-changes', 'a shorter window']);
    expect(roomy.v.launch?.says).toBe(`65,536 tokens does not fit your ${FULL} by the estimate, so Download and set up is not offered at that window. Choose one that fits under Show the working.`);
    expect(launchChoice(ref, roomy.v)).not.toHaveProperty('window');
  });

  it('W1: a 13 and a 14 GiB file on the 4080 with 14 GiB free: the verdict, the window table and set-up tell one story, to people, agents and the voice', () => {
    for (const fileGiB of [13, 14]) {
      const listing: HubListing = { ...LISTING, files: [{ path: 'Big-Q4_K_M.gguf', bytes: fileGiB * GIB, sha256: SHA }] };
      const header: HubHeader = { file: 'Big-Q4_K_M.gguf', facts: FACTS, readBytes: 1024 * 1024 };
      const inspection = { ...INSPECTION, siblings: [{ path: 'Big-Q4_K_M.gguf', bytes: fileGiB * GIB, sha256: SHA }] };
      const open = openView({ listing, header, hardware: HW });
      const plan = runPlan({ open, header, hardware: HW, catalog: null, options: {} });
      const a = buildUserModelAssessment(inspection, HW, [], { requestedOptions: analyzeOptionsOf(plan, {}) });
      const v = buildAssessmentView({ assessment: a, open, plan, hardware: HW, options: {}, fresh: FRESH, owner: true });
      // the analyser alone would say "part on the processor"; the page does not offer that, so the verdict does not either
      expect([a.canRun.verdict, a.provenance.rawAssessment?.hardwareFit.status]).toEqual(['compatible-with-changes', 'cpu-offload']);
      expect([v.verdict, v.says, v.detail]).toEqual(['insufficient-resources', 'Too large for this PC', undefined]);
      // the need as the table judged it (the ladder's figure, the 1 GiB margin off the room): never reads as fitting
      const row = plan.ladder!.options.find((w) => w.tokens === 4096)!;
      expect([row.known, row.fits, row.fit.marginBytes]).toEqual([true, false, GIB]);
      const need = fileGiB === 13 ? '13.5' : '14.5';
      expect(v.why).toBe(`At 4,096 tokens it needs about ${need} GiB, more than the 13.0 GiB your card has room for (14 GiB free, less 1 GiB kept spare). ${PROCESSOR_BY_HAND}`);
      expect(v.how?.says).toMatch(/^Q4_K_M · 4,096 tokens \(does not fit\) · /);
      expect(v.launch).toMatchObject({ blocked: true, window: null });
      expect(v.launch?.says).toBe('No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered. Choose a smaller file or a smaller model.');
      // agents and the voice read the same sentence
      expect(agentAnswer(v)).toMatchObject({ can_run: { verdict: 'insufficient-resources', says: 'Too large for this PC', why: v.why } });
      expect(spokenAnswer(v)).toBe(`It's too large for this PC. ${v.why}`);
      expect(JSON.stringify([v.says, v.detail, v.why, v.launch, agentAnswer(v), spokenAnswer(v)])).not.toContain('part on the processor');
    }
  });

  it('W1: where it genuinely runs here with a change, the page offers that change ("a shorter window": choose one that fits, and set-up runs it)', () => {
    const asked = page(freeHw(7, false), { window: 65536 });
    expect([asked.v.says, asked.v.detail]).toEqual(['Runs here with a change', 'a shorter window']);
    expect(asked.v.why).toMatch(/^At 65,536 tokens it needs about \d+\.\d GiB, more than the 6\.0 GiB your card has room for \(7 GiB free, less 1 GiB kept spare\)\. 16,384 tokens fit with every layer on the card\.$/);
    // the change it names is on the page: the window selector, and set-up at the window that fits
    const changed = page(freeHw(7, false), { window: 16384 });
    expect([changed.v.verdict, changed.v.launch?.window]).toEqual(['likely-compatible', 16384]);
  });

  it('the vision projector: counted with it nothing fits, set-up loads the file alone and that fits, so it runs here with that change and set-up is offered', () => {
    const hw = freeHw(4.5, false);
    const options = { choice: '/Tiny-8B-Q4_K_M', projector: true };
    const open = openView({ listing: LISTING, header: HEADER, hardware: hw });
    const plan = runPlan({ open, header: HEADER, hardware: hw, catalog: null, options, projectorBytes: GIB });
    expect([plan.ladder!.fits, plan.launchWindow, plan.launchBlock]).toEqual([false, 4096, undefined]);
    const a = buildUserModelAssessment(INSPECTION, hw, [], { requestedOptions: analyzeOptionsOf(plan, options) });
    const v = buildAssessmentView({ assessment: a, open, plan, hardware: hw, options, fresh: FRESH, owner: true });
    // never "Too large" above a set-up that starts (the review of d39a9f57): the change named is the one set-up makes
    expect([v.says, v.detail]).toEqual(['Runs here with a change', 'without the vision projector']);
    expect(v.why).toMatch(/^At 4,096 tokens it needs about \d+\.\d GiB, more than the 3\.5 GiB your card has room for \(4\.5 GiB free, less 1 GiB kept spare\)\. That counts the vision projector; Download and set up loads the model file alone, which fits\.$/);
    expect(v.launch?.blocked).toBeUndefined();
    expect(v.launch?.window).toBe(4096);
    expect(v.launch?.notes[0]).toBe('Download and set up fetches the model file alone, not the vision projector: Advanced › Models › From Hugging Face fetches it.');
    expect(v.launch?.says).toBe('Download and set up runs Q4_K_M at 4,096 tokens on your RTX 4080 SUPER, as said below.');
    expect(launchChoice(ref, v)).toEqual({ hub: ref, another: true, window: 4096, card: 'nvidia-2702' });
    // without the projector the file is judged alone: it fits, set-up at the same window
    expect(page(hw).v.launch?.window).toBe(4096);
  });

  it('the vision projector in the tight band: the wait invites a window that choosing then really offers (judged on the file alone, as set-up loads it)', () => {
    const hw = freeHw(5.9, true);
    const run = (more: Record<string, unknown>) => {
      const options = { choice: '/Tiny-8B-Q4_K_M', projector: true, ...more };
      const open = openView({ listing: LISTING, header: HEADER, hardware: hw });
      const plan = runPlan({ open, header: HEADER, hardware: hw, catalog: null, options, projectorBytes: GIB });
      const a = buildUserModelAssessment(INSPECTION, hw, [], { requestedOptions: analyzeOptionsOf(plan, options) });
      return { plan, v: buildAssessmentView({ assessment: a, open, plan, hardware: hw, options, fresh: FRESH, owner: true }) };
    };
    const first = run({});
    expect(first.plan.launchBlock).toEqual({ kind: 'tight', window: 4096 });
    expect([first.v.says, first.v.detail]).toEqual(['Runs here with a change', 'without the vision projector']);
    expect(first.v.why).toMatch(/Download and set up loads the model file alone, which fits only tightly\.$/);
    expect(first.v.launch?.says).toMatch(/^No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: only 4,096 tokens fits, and it is tight, may spill\. Choose that window above/);
    // choosing it, as invited: set-up is offered at it, saying it is tight as set-up loads it
    const chosen = run({ window: 4096 });
    expect([chosen.plan.launchWindow, chosen.plan.launchBlock, chosen.v.launch?.blocked]).toEqual([4096, undefined, undefined]);
    expect(chosen.v.launch?.notes).toContain('As Download and set up loads it, 4,096 tokens is tight, may spill.');
    expect(launchChoice(ref, chosen.v)).toEqual({ hub: ref, another: true, window: 4096, card: 'nvidia-2702' });
  });

  it('a vision projector already beside where the model lands is one set-up loads: the launch is judged with it, and says so', () => {
    const hw = freeHw(4.5, false);
    const folder = 'C:\\Models';
    const besideMm = { models: [{ path: `${folder}\\someone--Tiny-8B-GGUF\\mmproj-Tiny-8B-F16.gguf`, role: 'projector', bytes: GIB }], folder };
    const open = openView({ listing: LISTING, header: HEADER, hardware: hw });
    const options = { choice: '/Tiny-8B-Q4_K_M' };
    const plan = runPlan({ open, header: HEADER, hardware: hw, catalog: null, options, beside: besideMm });
    // the file alone fits 4,096 (above); with the projector beside it, which set-up will load, nothing fits
    expect([plan.besideProjectorBytes, plan.launchWindow, plan.launchBlock]).toEqual([GIB, null, { kind: 'none', window: 4096 }]);
    const a = buildUserModelAssessment(INSPECTION, hw, [], { requestedOptions: analyzeOptionsOf(plan, options) });
    const v = buildAssessmentView({ assessment: a, open, plan, hardware: hw, options, fresh: FRESH, owner: true });
    expect(v.launch).toMatchObject({ blocked: true, window: null });
    expect(v.launch?.notes[0]).toBe('Download and set up also loads the vision projector already beside the model (1.0 GiB), so its window is judged with it.');
    // two projectors there: one-click picks none, so neither is counted; one in another folder is not counted either
    expect(runPlan({ open, header: HEADER, hardware: hw, catalog: null, options, beside: { ...besideMm, models: [...besideMm.models, { ...besideMm.models[0]!, path: `${folder}\\someone--Tiny-8B-GGUF\\mmproj-other.gguf` }] } }).launchWindow).toBe(4096);
    expect(runPlan({ open, header: HEADER, hardware: hw, catalog: null, options, beside: { ...besideMm, models: [{ ...besideMm.models[0]!, path: `${folder}\\elsewhere\\mmproj.gguf` }] } }).launchWindow).toBe(4096);
  });

  it('agents and the voice get the why cut at a sentence end, never mid-sentence', () => {
    const long = `${'A'.repeat(250)}. ${PROCESSOR_BY_HAND}`;
    expect(long.length).toBeGreaterThan(300);
    expect(clipWhy(long)).toBe(`${'A'.repeat(250)}.`);
    expect(clipWhy('short.')).toBe('short.');
    expect(clipWhy('x'.repeat(400))).toBe(`${'x'.repeat(299)}…`);
    // the room sentence with an unread free figure, the display reserve and the by-hand advice stays whole
    const r = { tokens: 131072, needBytes: 30.4 * GIB, roomBytes: 9.8 * GIB, haveBytes: 16 * GIB, freeRead: false, marginBytes: GIB, reserveBytes: 1.2 * GIB, desktopBytes: 3 * GIB };
    const why = `${failureWhy('insufficient-memory', { room: r })} ${PROCESSOR_BY_HAND}`;
    expect(why.length).toBeLessThanOrEqual(300);
    expect(clipWhy(why)).toBe(why);
  });

  it('a page that says "Too large for this PC" never offers set-up, whatever the window', () => {
    const plan = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: {} });
    const v = viewOf(fake('insufficient-resources', 'insufficient-memory'), plan);
    expect(v.says).toBe('Too large for this PC');
    expect(v.launch).toMatchObject({ blocked: true, window: null, says: 'It is too large for this PC, so Download and set up is not offered. Choose a smaller file or a smaller model.' });
    expect(launchChoice({ ...ref, choice: v.launch!.choice }, v)).not.toHaveProperty('window');
  });

  it('another KV type (L): where f16 needs a choice, set-up waits in one-click\'s words; a window chosen that is tight at f16 starts, saying so', () => {
    // q8_0 fits 4,096 plainly on the page; Download and set up runs f16, where 4,096 is only tight
    const { plan, v } = page(freeHw(6.1, true), { kv: 'q8_0' });
    expect(plan.ladder!.options.find((w) => w.tokens === 4096)).toMatchObject({ fits: true });
    expect(plan.ladder!.options.find((w) => w.tokens === 4096)?.tight).toBeUndefined();
    expect([plan.window, plan.launchWindow, plan.launchBlock]).toEqual([4096, null, { kind: 'tight', window: 4096 }]);
    expect(v.verdict).toBe('likely-compatible');
    expect(v.launch).toMatchObject({ needsChoice: true, window: null });
    expect(v.launch?.says).toBe(`No window fits your ${FULL} plainly: only 4,096 tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.`);
    expect(v.launch?.notes[0]).toBe('Download and set up runs the standard KV cache (f16), not q8_0, so its window is judged that way. The KV cache can be changed afterwards under Advanced › Servers.');
    expect(launchChoice(ref, v)).not.toHaveProperty('window');
    // the person chooses 4,096: handed over, and the launch says it is tight at f16
    const c = page(freeHw(6.1, true), { kv: 'q8_0', window: 4096 });
    expect([c.plan.launchWindow, c.plan.launchTight]).toEqual([4096, true]);
    expect(c.v.launch?.window).toBe(4096);
    expect(c.v.launch?.notes).toContain('As Download and set up loads it, 4,096 tokens is tight, may spill.');
    expect(launchChoice(ref, c.v)).toEqual({ hub: ref, another: true, window: 4096, card: 'nvidia-2702' });
    // q8_0 tight-only on the page, f16 no window at all: set-up is not offered, in one-click's first sentence
    const none = page(freeHw(5.6, true), { kv: 'q8_0' });
    expect(none.plan.launchBlock).toEqual({ kind: 'none', window: 4096 });
    expect(none.v.launch?.says).toMatch(new RegExp(`^No window fits your ${FULL} plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered\\.`));
    // with no set-up offered there is no "afterwards" (the review of d39a9f57): the q8_0 server is one set up by hand
    expect(none.v.launch?.notes[0]).toBe('Download and set up runs the standard KV cache (f16), not q8_0, so its window is judged that way. A server with the q8_0 KV cache can be set up by hand under Advanced › Servers.');
  });
});

describe('the window', () => {
  it('is the ladder\'s on the card chooseCard picks: never a fixed 131,072, never 32,768 when a longer one fits', () => {
    const plan = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: {} });
    expect(plan.card?.id).toBe('nvidia-2702');
    expect(plan.choice?.label).toBe(OPEN.pick ? OPEN.choices.find((c) => c.id === OPEN.pick!.id)!.label : 'Q4_K_M');
    expect(plan.window).toBe(plan.ladder!.chosen);
    expect(plan.window).toBeGreaterThan(32768);
    expect(plan.window).not.toBe(131072);
    expect(analyzeOptionsOf(plan, {})).toMatchObject({ gpuId: 'nvidia-2702', requestedContextTokens: plan.window, contextWindows: plan.ladder!.options.map((w) => w.tokens) });
    // q8_0 KV halves the context's memory: the same card keeps a longer window
    const q8 = runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: { kv: 'q8_0' } });
    expect(q8.window!).toBeGreaterThan(plan.window!);
    // a choice and a window asked for are kept as asked; a link's file chooses that file
    expect(runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: { choice: '/Tiny-8B-Q8_0', window: 32768 } })).toMatchObject({ window: 32768, choice: { label: 'Q8_0' } });
    expect(runPlan({ open: OPEN, header: HEADER, hardware: HW, catalog: null, options: {}, file: 'Tiny-8B-Q8_0.gguf' }).choice?.label).toBe('Q8_0');
  });
});

describe('a link or owner/name', () => {
  it('opens the repository (and the file a link names); refuses what is not a model on huggingface.co', () => {
    expect(targetOf('someone/Tiny-8B-GGUF')).toEqual({ repo: 'someone/Tiny-8B-GGUF' });
    expect(targetOf('https://huggingface.co/someone/Tiny-8B-GGUF')).toEqual({ repo: 'someone/Tiny-8B-GGUF' });
    expect(targetOf('huggingface.co/someone/Tiny-8B-GGUF/tree/main')).toEqual({ repo: 'someone/Tiny-8B-GGUF' });
    expect(targetOf('https://huggingface.co/someone/Tiny-8B-GGUF/blob/main/Tiny-8B-Q8_0.gguf?download=true')).toEqual({ repo: 'someone/Tiny-8B-GGUF', file: 'Tiny-8B-Q8_0.gguf' });
    expect(targetOf('https://hf.co/datasets/x/y')).toEqual({ problem: 'That is a dataset or a Space, not a model.' });
    expect(targetOf('https://example.com/someone/Tiny')).toEqual({ problem: 'Only links to huggingface.co are opened here.' });
    expect(targetOf('')).toMatchObject({ problem: expect.any(String) });
    expect([looksLikeTarget('qwen'), looksLikeTarget('someone/Tiny-8B-GGUF'), looksLikeTarget('https://huggingface.co/x/y'), looksLikeTarget('huggingface.co/x/y')]).toEqual([false, true, true, true]);
  });

  it('a repository Hugging Face does not list (private or missing) is "not found"; a gated one it lists needs the owner', () => {
    const g = notFoundAnswer() as { can_run: { verdict: string; why: string } };
    expect(g.can_run.verdict).toBe('unknown-missing-evidence');
    expect(g.can_run.why).toBe(NOT_FOUND_WHY);
    expect(g.can_run.why).not.toMatch(/accept its terms/);
    const v = viewOf(fake('unknown-missing-evidence', 'gated-access'), NO_PLAN, false);
    expect(v.why).toMatch(/The owner must accept its terms on Hugging Face first\.$/);
    expect(viewOf(fake('unknown-missing-evidence', 'gated-access'), NO_PLAN, true).why).toBe('Hugging Face hides its files until you accept its terms.');
  });

  it('freshness says where the answer came from, with the date and the commit', () => {
    expect(freshWords('paused', '2026-11-20T08:00:00.000Z', REV)).toBe('Lattice Aspect is paused, so nothing was sent to Hugging Face: this is the copy read on 2026-11-20 at commit ccccccc.');
    expect(freshWords('offline', '2026-11-20T08:00:00.000Z', REV, 'Hugging Face did not answer within 15 seconds.')).toBe('Couldn\'t reach Hugging Face (Hugging Face did not answer within 15 seconds); showing what was read on 2026-11-20 at commit ccccccc.');
    expect(freshWords('saved', '2026-11-20T08:00:00.000Z', REV)).toMatch(/nothing new was asked of Hugging Face\.$/);
  });
});
