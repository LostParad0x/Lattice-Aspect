import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GpuFact, HardwareProfile } from '@shared/local-hardware';
import type { GgufFacts } from '@shared/local-models';
import type { HubListing } from '@shared/local-hub';
import { openView } from '@shared/local-hub-search';
import { buildUserModelAssessment, type UserModelAssessment } from '@shared/local-assessment';
import { COMPARE_RANKED_BY, EMPTY_WORDS, ESTIMATE_LINE, analyzeOptionsOf, buildAssessmentView, freshWords, launchChoice, runPlan, type AssessmentView, type CompareResultView } from '@shared/local-assessment-view';
import { CompareColumnFace, CompareView, ModelVerdict, SELECTOR_WORDS } from '../LocalAssessment';
import { HubSearchView, rowWords, type HubViewProps } from '../LocalHubSearch';

/** "Can it run here?" (2026-11-24): the three answers and Show the working drawn from a view built the way the service builds
 * it, from recorded shapes; and the opened result with the answers at the top, before the existing Download and set up. */

const GIB = 1024 ** 3;
const SHA = 'a'.repeat(40), H = 'b'.repeat(64);
const g: GpuFact = { id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: '2026-11-24T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const file = (path: string, gib: number) => ({ path, bytes: Math.round(gib * GIB), sha256: H });
const LISTING: HubListing = { repo: 'someone/Model-9B-GGUF', revision: 'main', sha: SHA, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0, stated: { contextTokens: 131072, parameters: 9_000_000_000 },
  files: [file('Model-9B-Q4_K_M.gguf', 5.3), file('Model-9B-Q6_K.gguf', 7.0), file('mmproj-Model-9B-F16.gguf', 0.8)] };
const FACTS: GgufFacts = { version: 3, architecture: 'llama', name: 'Model 9B', sizeLabel: '9B', parameters: null, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 32, kvHeads: 4, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 900, splitCount: null, kind: 'model', notes: [] };
const HEADER = { file: 'Model-9B-Q4_K_M.gguf', facts: FACTS, readBytes: 1 };
const OPEN = openView({ listing: LISTING, header: HEADER, hardware: NV16, target: { folder: 'C:\\Users\\you\\Lattice Aspect\\models', inLibrary: false, drive: 'C:', freeBytes: 400 * GIB } });
const INSPECTION = { repo: LISTING.repo, sha: SHA, gated: false as const, licence: 'apache-2.0', pipelineTag: 'text-generation', tags: ['gguf'], siblings: LISTING.files, hfGguf: { contextLength: 131072 }, ggufHeader: FACTS };

function view(a?: (x: UserModelAssessment) => UserModelAssessment, status: 'live' | 'paused' = 'live'): AssessmentView {
  const plan = runPlan({ open: OPEN, header: HEADER, hardware: NV16, catalog: null, options: {}, projectorBytes: 0.8 * GIB });
  const base = buildUserModelAssessment(INSPECTION, NV16, [], { requestedOptions: analyzeOptionsOf(plan, {}) });
  return buildAssessmentView({ assessment: a ? a(base) : base, open: OPEN, plan, hardware: NV16, options: {}, fresh: { status, at: '2026-11-20T08:00:00.000Z', commit: SHA, says: freshWords(status, '2026-11-20T08:00:00.000Z', SHA) }, owner: true });
}
const draw = (v: AssessmentView, working = false) => renderToStaticMarkup(createElement(ModelVerdict, { view: v, working }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('the three answers', () => {
  it('say whether, how and how well in plain words, drawn as an estimate; the working is one step away', () => {
    const v = view();
    const html = draw(v), t = text(html);
    expect(html).toContain('class="ma ma-dashed ma-sig-info"');
    expect(t).toMatch(/Can it run here\? Should run here \(estimate\) 65,536 tokens is the largest window estimated to fit your NVIDIA GeForce RTX 4080 SUPER with every layer on it\./);
    expect(t).toMatch(/How it would run Q6_K · 65,536 tokens · RTX 4080 SUPER · llama\.cpp \(Vulkan\)/);
    expect(t).toContain('How well Not measured on this card.');
    expect(t).not.toMatch(/GPU-resident|tok\/s|Level [1-5]/);
    expect(html).toContain('aria-expanded="false"');
    expect(t).toContain('Show the working');
    expect(t).not.toContain('Windows on this card');
    // a live answer says nothing of freshness at the top; a saved one says where it came from
    expect(t).not.toContain('Read from Hugging Face just now');
    expect(text(draw(view(undefined, 'paused')))).toContain('Lattice Aspect is paused, so nothing was sent to Hugging Face: this is the copy read on 2026-11-20 at commit aaaaaaa.');
  });

  it('Show the working: the selectors, the memory, the ladder marked, the sources as sheets (an estimate dashed with its line)', () => {
    const html = draw(view(), true), t = text(html);
    expect(html).toContain('aria-expanded="true"');
    for (const label of ['Card', 'Engine and backend', 'Quantisation', 'Window', 'KV cache', 'Vision projector loaded']) expect(t).toContain(label);
    expect(t).toMatch(/The memory at 65,536 tokens At 65,536 tokens it needs about 11\.0 GiB in all \(estimate\), with 1 GiB kept spare\./);
    expect(t).toMatch(/Windows on this card Window Here How it is known Needs 131,072 does not fit estimate .* 65,536 chosen fits estimate/);
    expect(html).toContain('class="lc-spec ma-sheet lc-est"');
    expect(t).toMatch(/Estimate .*Worked out from the repository's files, not run\. Your PC will differ\./);
    expect(t).toContain(ESTIMATE_LINE);
    expect(t).toMatch(/Read from Hugging Face .*Commit aaaaaaa\. The layer facts, from the first megabyte of Model-9B-Q4_K_M\.gguf\./);
    expect(t).toContain(SELECTOR_WORDS);
  });

  it('a measurement is a solid sheet headed with where it was measured, never dashed', () => {
    const measured = view((a) => ({ ...a, howWell: { ...a.howWell, tier: 'published-exact', exactMeasured: { recordId: 'r', decodeTokPerSec: 58.2, prefillTokPerSec: 2100, ttftSeconds: null, peakVramGiB: 12.1, servedContextTokens: 131072, runtimeSummary: 'llama-cpp / vulkan (native)', sourceName: 'A published run', sourceUrl: 'https://example.org/run', recordedAt: '2026-11-02T00:00:00Z', evidenceTier: 'published-benchmark' } } }));
    const html = draw(measured, true), t = text(html);
    expect(t).toContain('How well Measured on your card, on another PC: about 58 tokens a second at 131,072 tokens.');
    expect(html).toMatch(/<div class="lc-spec ma-sheet" aria-label="Measured on your card, on another PC">/);
    expect(t).toMatch(/Measured on your card, on another PC NVIDIA GeForce RTX 4080 SUPER · 2026-11-02 · A published run/);
  });

  it('a run that is not this one says how it differs: another card, another build, or your card set up differently', () => {
    const run = (sameCard: boolean, otherBuild: string | null) => text(draw(view((a) => ({ ...a, howWell: { ...a.howWell, tier: 'comparable-hardware', comparableEvidence: { gpuName: 'NVIDIA RTX PRO 6000 Blackwell Server Edition', sameCard, otherBuild, vramGiB: 96, decodeTokPerSec: 98.3, prefillTokPerSec: null, runtimeSummary: 'llama-cpp / cuda (native)', differingAxes: [], sourceName: 'Our own benchmark' } } })), true));
    expect(run(false, null)).toContain('Not measured on this card. On another card (NVIDIA RTX PRO 6000 Blackwell Server Edition) it ran at about 98 tokens a second; yours will differ.');
    expect(run(false, 'Q4_K_M')).toContain('On another card (NVIDIA RTX PRO 6000 Blackwell Server Edition) the Q4_K_M version ran at about 98 tokens a second; yours will differ.');
    const mine = run(true, 'Q8_0');
    expect(mine).toContain('This version is not measured. On your card, on another PC, the Q8_0 version ran at about 98 tokens a second; yours will differ.');
    expect(mine).not.toContain('another card');
    expect(run(true, null)).toContain('Not measured set up like this. On your card, on another PC, it ran at about 98 tokens a second; yours will differ.');
  });
});

describe('the estimator\'s states on the model page (2026-11-25 merge)', () => {
  it('a tight window reads "Tight, may spill" with its sentence; with only tight windows, Download and set up waits for a choice', () => {
    const plain = view();
    const tightRows = plain.ladder.map((r) => (r.fits ? { ...r, tight: true as const, how: `Tight, may spill (${r.how})`, chosen: false } : r));
    // one-click's own words (MG1), as the view gives them for a tight-only ladder
    const words = 'No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: only 32,768 tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.';
    const waiting: AssessmentView = { ...plain, tight: true, ladder: tightRows, launch: { ...plain.launch!, window: null, needsChoice: true, says: words } };
    const working = text(draw(waiting, true));
    expect(working).toContain('Tight, may spill: the estimate is within its 0.5 GiB error');
    expect(draw(waiting, true)).toContain('class="ma-tight"');
    const page = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', opened: { ...OPEN, assessment: waiting }, choice: waiting.launch!.choice }));
    expect(page).toMatch(/<button type="button" class="btn primary oc-go" disabled="" title="No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: only 32,768[^"]*">Download and set up<\/button>/);
    expect(text(page)).toContain(words);
  });

  it('"Too large for this PC" (MG1): Download and set up is not offered, saying why; plain Download stays', () => {
    const plain = view();
    const words = 'No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered. Choose a smaller file or a smaller model.';
    const large: AssessmentView = { ...plain, verdict: 'insufficient-resources', says: 'Too large for this PC', launch: { ...plain.launch!, window: null, blocked: true, says: words } };
    const page = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', opened: { ...OPEN, assessment: large }, choice: large.launch!.choice }));
    expect(page).toMatch(/<button type="button" class="btn primary oc-go" disabled="" title="No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit[^"]*">Download and set up<\/button>/);
    expect(page).toMatch(/<button type="button" class="btn">Download<\/button>/);
    expect(text(page)).toContain(words);
    expect(launchChoice({ repo: LISTING.repo, revision: SHA, choice: large.launch!.choice }, large)).not.toHaveProperty('window');
  });

  it('a choice whose only fitting window is tight says so in its row, never as a window chosen', () => {
    expect(rowWords({ ...OPEN.choices[0]!, offered: true, window: null, weightsFit: true, says: 'Only a tight window fits your NVIDIA GeForce RTX 4080 SUPER (32,768 tokens — tight, may spill), so none is picked automatically' })).toBe('Tight, may spill: only a tight window fits, so none is chosen for you');
  });
});

describe('the opened result', () => {
  it('the answers come first, then the existing Download and set up: paste, Enter, one press', () => {
    const v = view();
    const p: Partial<HubViewProps> = { opened: { ...OPEN, assessment: v }, choice: OPEN.pick!.id };
    const html = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', ...p }));
    const t = text(html);
    expect(t.indexOf('Can it run here?')).toBeGreaterThan(-1);
    expect(t.indexOf('Can it run here?')).toBeLessThan(t.indexOf('Download and set up'));
    // with the answers there, the pick's reason is theirs and is not repeated, and the chosen file's box keeps only the
    // file, its size, where it goes, the licence and the buttons, with what the press runs said before it
    expect(t).not.toContain('Lattice Aspect would pick Q6_K');
    expect(t).not.toMatch(/Fits your NVIDIA GeForce RTX 4080 SUPER with 65,536 tokens of conversation in mind/);
    expect(t).not.toContain('An estimate: its size');
    expect(t).toContain('Download and set up runs Q6_K at 65,536 tokens on your RTX 4080 SUPER, as shown above.');
    expect(t.indexOf('Download and set up runs Q6_K')).toBeLessThan(t.lastIndexOf('Download and set up'));
    expect(t).toMatch(/Into C:\\Users\\you\\Lattice Aspect\\models .*Licence: apache-2\.0/);
    // the box is on the results (2026-11-24): a model's page has Back to results at its top in its place
    expect(html).not.toContain('placeholder="Paste a Hugging Face link, or search by name"');
    expect(html).toContain('Back to results');
    expect(renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '' }))).toContain('placeholder="Paste a Hugging Face link, or search by name"');
  });

  it('what Download and set up is handed is what the answer shows: the window and the card, at f16', () => {
    const v = view();
    expect(launchChoice({ repo: LISTING.repo, revision: SHA, choice: v.how!.choice! }, v)).toEqual({ hub: { repo: LISTING.repo, revision: SHA, choice: v.how!.choice }, another: true, window: 65536, card: 'n' });
    expect(v.launch).toMatchObject({ kv: 'f16', window: v.how!.window, cardId: v.how!.cardId, notes: [] });
    // another file than the answer's: only the file is named (the service works its window out)
    expect(launchChoice({ repo: LISTING.repo, revision: SHA, choice: 'other' }, v)).toEqual({ hub: { repo: LISTING.repo, revision: SHA, choice: 'other' }, another: true });
    // the selectors say when a selector goes back to Hugging Face
    expect(text(draw(v, true))).toContain(SELECTOR_WORDS);
  });

  it('empty, loading, and a timeout with Try again', () => {
    const empty = text(renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '' })));
    expect(empty).toContain(EMPTY_WORDS);
    const loading = text(renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', busy: 'open' })));
    expect(loading).toContain('Reading its files from Hugging Face… (up to 15 seconds)');
    const late = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', openError: 'Hugging Face did not answer within 15 seconds. Nothing was kept from this try.', onRetry: () => undefined }));
    expect(text(late)).toContain('It could not be opened: Hugging Face did not answer within 15 seconds. Nothing was kept from this try. Try again');
  });

  it('CompareView (slice 3) renders ranked columns, verdict border styles, disabled set-up when blocked, and HubSearchView compare bar', () => {
    const ok = view();
    const blockedWords = 'No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: only 4,096 tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.';
    const tight: AssessmentView = { ...ok, repo: 'someone/Tight-14B-GGUF', tight: true, launch: { ...ok.launch!, window: null, needsChoice: true, says: blockedWords } };
    const tooBigWords = 'No window fits your NVIDIA GeForce RTX 4080 SUPER plainly: 4,096 tokens is unlikely to fit, so Download and set up is not offered.';
    const tooBig: AssessmentView = { ...ok, repo: 'someone/TooBig-70B-GGUF', verdict: 'insufficient-resources', says: 'Too large for this PC', how: { ...ok.how!, window: 4096 }, launch: { ...ok.launch!, window: null, blocked: true, says: tooBigWords } };
    const cmp: CompareResultView = {
      rankedBy: COMPARE_RANKED_BY,
      card: 'NVIDIA GeForce RTX 4080 SUPER',
      items: [
        { rank: 1, target: LISTING.repo, repo: LISTING.repo, opened: { ...OPEN, assessment: ok }, assessment: ok },
        { rank: 2, target: 'someone/Tight-14B-GGUF', repo: 'someone/Tight-14B-GGUF', opened: { ...OPEN, repo: 'someone/Tight-14B-GGUF', name: 'Tight-14B-GGUF', assessment: tight }, assessment: tight },
        { rank: 3, target: 'someone/TooBig-70B-GGUF', repo: 'someone/TooBig-70B-GGUF', opened: { ...OPEN, repo: 'someone/TooBig-70B-GGUF', name: 'TooBig-70B-GGUF', assessment: tooBig }, assessment: tooBig },
      ],
    };
    const html = renderToStaticMarkup(createElement(CompareView, { result: cmp }));
    const t = text(html);
    expect(t).toContain(COMPARE_RANKED_BY);
    expect(t).toContain('#1');
    expect(t).toContain('#2');
    expect(t).toContain('#3');
    expect(t).toContain('65,536 tokens on RTX 4080 SUPER');
    expect(t).toContain('Tight, may spill (open to choose)');
    // L4: blocked column says "No window fits plainly", never "4,096 tokens on ..."
    expect(t).toContain('No window fits plainly');
    expect(t).not.toContain('4,096 tokens on RTX 4080 SUPER');
    // error column still renders its message
    const errHtml = text(renderToStaticMarkup(createElement(CompareView, { result: { ...cmp, items: [{ rank: 1, target: 'someone/Broken-GGUF', repo: 'someone/Broken-GGUF', error: 'Did not finish within the 20-second compare limit.' }] } })));
    expect(errHtml).toContain('Did not finish within the 20-second compare limit.');
    // rank #1 has enabled Download and set up; rank #2 has disabled Download and set up with its sentence
    expect(html).toContain('class="btn sm primary">Download and set up</button>');
    expect(html).toMatch(/class="btn sm primary" disabled="" title="No window fits your NVIDIA GeForce RTX 4080 SUPER plainly/);

    // HubSearchView shows compare bar when repos are picked and Back to results when comparing
    const barHtml = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: '', picked: [LISTING.repo, 'someone/Tight-14B-GGUF'] }));
    expect(text(barHtml)).toContain('Compare (2/3)');
    const cmpPage = renderToStaticMarkup(createElement(HubSearchView, { sort: 'downloads', asked: 'qwen', compare: cmp }));
    expect(text(cmpPage)).toContain('Back to results');
    expect(text(cmpPage)).toContain('Your search for "qwen" stays as it was.');
  });

  it('CompareColumnFace (model-card interface B2): renders Memory row only when showMemory is true, wraps children in mc-acts, and omits mc-acts without children', () => {
    const ok = view();
    const item = { rank: 1, target: LISTING.repo, repo: LISTING.repo, opened: { ...OPEN, assessment: ok }, assessment: ok };

    // Without showMemory or children: no Memory row and no empty mc-acts footer
    const bareHtml = renderToStaticMarkup(createElement(CompareColumnFace, { item }));
    expect(bareHtml).not.toContain('<dt>Memory</dt>');
    expect(bareHtml).not.toContain('class="mc-acts"');

    // With showMemory={true} and custom children: Memory row appears right after Size with truthful basis; children render in mc-acts
    const withMemHtml = renderToStaticMarkup(
      createElement(CompareColumnFace, { item, showMemory: true }, createElement('button', { type: 'button', className: 'btn sm primary' }, 'Choose this model')),
    );
    expect(withMemHtml).toContain('<dt>Memory</dt>');
    expect(withMemHtml.indexOf('<dt>Size</dt>')).toBeLessThan(withMemHtml.indexOf('<dt>Memory</dt>'));
    expect(withMemHtml.indexOf('<dt>Memory</dt>')).toBeLessThan(withMemHtml.indexOf('<dt>Speed</dt>'));
    expect(text(withMemHtml)).toMatch(/Memory 11\.0 GiB needed of 14\.0 GiB free \(estimated, at 65,536 tokens\)/);
    expect(withMemHtml).toContain('<div class="mc-acts"><button type="button" class="btn sm primary">Choose this model</button></div>');

    // Truthful basis label: measured says "measured", unknown says "basis unknown"
    const measuredItem = { ...item, assessment: { ...ok, memory: { ...ok.memory, basis: 'measured' as const } } };
    expect(text(renderToStaticMarkup(createElement(CompareColumnFace, { item: measuredItem, showMemory: true })))).toMatch(/Memory 11\.0 GiB needed of 14\.0 GiB free \(measured, at 65,536 tokens\)/);
    const unknownItem = { ...item, assessment: { ...ok, memory: { lines: [], weightsGiB: null, needGiB: null, freeGiB: null, basis: 'unknown' as const, window: null } } };
    expect(text(renderToStaticMarkup(createElement(CompareColumnFace, { item: unknownItem, showMemory: true })))).toContain('Memory Not worked out (basis unknown)');

    // Byte-for-byte parity: CompareView refactored over CompareColumnFace matches pre-refactor 86722656 output identically
    const tight: AssessmentView = { ...ok, repo: 'someone/Tight-14B-GGUF', tight: true, launch: { ...ok.launch!, window: null, needsChoice: true, says: 'Tight only.' } };
    const tooBig: AssessmentView = { ...ok, repo: 'someone/TooBig-70B-GGUF', verdict: 'insufficient-resources', says: 'Too large for this PC', how: { ...ok.how!, window: 4096 }, launch: { ...ok.launch!, window: null, blocked: true, says: 'Too large.' } };
    const parityCmp: CompareResultView = {
      rankedBy: COMPARE_RANKED_BY,
      card: 'NVIDIA GeForce RTX 4080 SUPER',
      items: [
        item,
        { rank: 2, target: 'someone/Tight-14B-GGUF', repo: 'someone/Tight-14B-GGUF', opened: { ...OPEN, repo: 'someone/Tight-14B-GGUF', name: 'Tight-14B-GGUF', assessment: tight }, assessment: tight },
        { rank: 3, target: 'someone/TooBig-70B-GGUF', repo: 'someone/TooBig-70B-GGUF', opened: { ...OPEN, repo: 'someone/TooBig-70B-GGUF', name: 'TooBig-70B-GGUF', assessment: tooBig }, assessment: tooBig },
        { rank: 4, target: 'someone/Broken-GGUF', repo: 'someone/Broken-GGUF', error: 'Timed out.' },
      ],
    };
    const rendered = renderToStaticMarkup(createElement(CompareView, { result: parityCmp }));
    expect(Buffer.byteLength(rendered)).toBe(5861);
    expect(createHash('sha256').update(rendered).digest('hex')).toBe('c08f9c0a078cb960f9d3773cd7816f6067df611913ea4f7714be825632469889');
  });
});
