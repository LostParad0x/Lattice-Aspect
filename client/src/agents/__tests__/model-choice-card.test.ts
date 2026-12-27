import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentActionInteraction, ComponentView } from '@shared/components';
import { MODEL_PRESS_WORDS, type ModelChoiceBody } from '@shared/components-model';
import type { DownloadView, SetView } from '@shared/local-models';
import type { OneClickRunView } from '@shared/local-oneclick';
import { DRAWN_TYPES, kindWord, listSummary, replyNote, stranded } from '../components/model';
import { RENDERERS } from '../components/registry';
import { ModelChoiceFace, needsBeforePrimary, type ModelChoiceFaceProps } from '../components/ModelChoiceFace';
import {
  MODEL_OFF_WORDS, actModelCall, agentSuggestedWindow, bestCandidate, canArmSetup, cardStatus, chosenReplyCall,
  defaultWindows, evidenceReadDue, fitMeter, initWindowSelection, leadFigure, modelPressOutcome, pickWindow, problemCandidateIndex,
  recommendationQuestion, resyncWindowSelection, shownCandidate, transferPollDue, windowValues,
  type EvidenceRead, type ModelCardView, type ModelEvidenceView, type ModelPinView, type ModelPlanPinView, type TransferRead,
} from '../components/model-card-model';

vi.mock('../managed-api', () => ({ managedApi: { actComponent: vi.fn(async () => ({})), replyComponent: vi.fn(async () => ({})), component: vi.fn(), componentEvidence: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The model comparison and model choice card (Milestone 2, 2026-11-28; docs/COMPONENTS.md "Model comparison card"):
 * every state drawn from ModelChoiceFace (reusing CompareColumnFace with showMemory=true and Sheet); measured vs estimate
 * evidence kept visibly apart; tight window never pre-selected; real progress and terminal states (done, failed, cancelled,
 * stopped); exact act/reply payloads; zero polling when idle, terminal or off-screen; zero literal colours in CSS.
 */
const T0 = '2026-11-28T04:00:00.000Z';
const ID = '2c1a30ef-1111-4222-8333-000000000123';
const SHA = 'a'.repeat(40);
const REPO1 = 'unsloth/Qwen3.8-9B-GGUF';
const REPO2 = 'bartowski/Gemma-5-27B-GGUF';

const hubBody = (more: Partial<ModelChoiceBody> = {}): ModelChoiceBody => ({
  candidates: [
    {
      source: { kind: 'hub', repo: REPO1, revision: SHA, choice: 'Q4_K_M', card: 'nvidia-2702' },
      name: REPO1, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'likely-compatible',
      launchWindow: 65_536, windows: [32_768, 65_536, 131_072], tight: [131_072],
    },
    {
      source: { kind: 'hub', repo: REPO2, revision: SHA, choice: 'Q4_K_M', card: 'nvidia-2702' },
      name: REPO2, label: 'Q4_K_M · 15.8 GB', rank: 2, verdict: 'compatible-with-changes',
      launchWindow: null, windows: [32_768], tight: [32_768], needsChoice: true,
    },
  ],
  rankedBy: 'fit, plain-fit window, measured speed on this card, size',
  cardName: 'RTX 4080 SUPER',
  madeBy: { tool: 'compare' },
  ...more,
});

const pin1: ModelPinView = {
  kind: 'hub', repo: REPO1, revision: SHA, choice: 'Q4_K_M', card: 'nvidia-2702',
  author: 'unsloth', name: 'Qwen3.8-9B-GGUF', page: `https://huggingface.co/${REPO1}`, licence: 'apache-2.0',
  architecture: 'qwen3', parameters: 9_000_000_000, contextTokens: 131_072,
  files: [{ path: 'Qwen3.8-9B-Q4_K_M.gguf', bytes: 5_600_000_000 }], hardwareAt: T0,
  fresh: { status: 'live', commit: SHA, at: T0 },
  verdict: 'measured-same-card', says: 'Measured on your card, on another PC', signal: 'ok', style: 'outline',
  why: 'Weights and 65,536-token window fit comfortably in free VRAM.',
  how: { choice: 'Q4_K_M', label: 'Q4_K_M', window: 65_536, card: 'RTX 4080 SUPER', cardId: 'nvidia-2702', engine: 'llama.cpp', backend: 'vulkan', says: 'Runs on RTX 4080 SUPER.' },
  howWell: { kind: 'measured-your-card', says: '68 tok/s measured on RTX 4080 SUPER at 65,536 tokens', figure: '68 tok/s', atWindow: 65_536, source: 'Catalog run', url: null, date: '2026-11-24' },
  memory: { needGiB: 9.8, freeGiB: 14.0, weightsGiB: 5.2, basis: 'measured', window: 65_536 },
  ladder: [
    { tokens: 32_768, fits: true, known: 'measured', how: 'measured on your card', needGiB: 7.4, chosen: false },
    { tokens: 65_536, fits: true, known: 'measured', how: 'measured on your card', needGiB: 9.8, chosen: true },
    { tokens: 131_072, fits: false, tight: true, known: 'estimate', how: 'estimate', needGiB: 13.7 },
  ],
  launch: { choice: 'Q4_K_M', window: 65_536, cardId: 'nvidia-2702', card: 'RTX 4080 SUPER', kv: 'f16', says: 'Runs at 65,536 tokens.', notes: ['Launches with f16 KV cache on llama.cpp (Vulkan).'] },
  sources: [
    { kind: 'measured', title: 'Measured on RTX 4080 SUPER', card: 'RTX 4080 SUPER', date: '2026-11-24', lines: ['68 tok/s generation, 9.8 GiB VRAM at 65,536 tokens.'] },
  ],
};

const pin2: ModelPinView = {
  kind: 'hub', repo: REPO2, revision: SHA, choice: 'Q4_K_M', card: 'nvidia-2702',
  author: 'bartowski', name: 'Gemma-5-27B-GGUF', page: `https://huggingface.co/${REPO2}`, licence: 'gemma',
  architecture: 'gemma3', parameters: 27_000_000_000, contextTokens: 131_072,
  files: [{ path: 'Gemma-5-27B-Q4_K_M.gguf', bytes: 15_800_000_000 }], hardwareAt: T0,
  fresh: { status: 'saved', commit: SHA, at: T0 },
  verdict: 'compatible-with-changes', says: 'Only a tight window fits.', signal: 'warn', style: 'dashed',
  howWell: { kind: 'not-measured', says: 'Speed is not measured on this PC.', figure: null, atWindow: null, source: null, url: null, date: null },
  memory: { needGiB: 13.9, freeGiB: 14.0, weightsGiB: 12.1, basis: 'estimated', window: 32_768 },
  ladder: [{ tokens: 32_768, fits: false, tight: true, known: 'estimate', how: 'estimate', needGiB: 13.9 }],
  launch: { choice: 'Q4_K_M', window: null, cardId: 'nvidia-2702', card: 'RTX 4080 SUPER', kv: 'f16', says: 'Only a tight window fits.', notes: [], needsChoice: true },
  sources: [{ kind: 'estimate', title: 'Memory estimate', lines: ['Estimated from file size and layer facts; not measured on this PC.'] }],
};

const evidenceRead: EvidenceRead = { kind: 'read', value: { candidates: [pin1, pin2] } as ModelEvidenceView };

const makeView = (b: ModelChoiceBody = hubBody(), more: Partial<ComponentView> = {}): ModelCardView => ({
  schema: 1, id: ID, type: b.madeBy.tool === 'compare' ? 'model-compare' : 'model-choice', v: b.madeBy.tool === 'compare' ? 1 : 2,
  rev: 1, sessionId: 's1', origin: { kind: 'agent', sessionId: 's1', actionId: 'act1', callId: 'c1', tool: 'local_models_compare', provider: 'claude' },
  state: 'open', createdAt: T0, updatedAt: T0, body: b, sources: {}, refs: [], interactions: [],
  text: 'Models for this PC', speech: 'Two models for this PC.', drawable: true,
  evidence: [{ id: 'e1', kind: 'model-assessment', at: T0, bytes: 1800 }],
  ...more,
} as ModelCardView);

const actionPress = (more: Partial<ComponentActionInteraction> = {}): ComponentActionInteraction => ({
  id: 'press00001', kind: 'action', action: 'download-1', by: 'person', at: T0, text: 'Download 1', status: 'done', outcome: { set: 'set-1' }, ...more,
});

const face = (over: Partial<ModelChoiceFaceProps> = {}) => {
  const v = over.view ?? makeView();
  return renderToStaticMarkup(createElement(ModelChoiceFace, {
    view: v, agentName: 'Claude', evidence: evidenceRead, transfer: { kind: 'idle' },
    windows: defaultWindows(v.body), working: false, ...over,
  }));
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => `${text(m[2]!).trim()}${/ disabled=""/.test(m[1]!) ? ' (disabled)' : ''}`);

describe('registry and component metadata', () => {
  it('registers both model-choice and model-compare in DRAWN_TYPES and RENDERERS', () => {
    expect(DRAWN_TYPES).toContain('model-choice');
    expect(DRAWN_TYPES).toContain('model-compare');
    expect(Object.keys(RENDERERS)).toEqual([...DRAWN_TYPES]);
    expect(kindWord('model-choice')).toBe('model choice');
    expect(kindWord('model-compare')).toBe('model comparison');
    expect(replyNote('Claude', 'chosen')).toBe('Picks a model for Claude');
    // model-compare is informational (never stranded / waiting); model-choice waits in Needs you
    const cmp = makeView(hubBody());
    const choice = makeView(hubBody({ madeBy: { tool: 'setup' }, candidates: [hubBody().candidates[0]!] }));
    expect(stranded([cmp, choice], new Set())).toEqual([choice]);
    expect(listSummary(1, [cmp])).toBe('1 model comparison in this conversation');
    expect(listSummary(1, [choice])).toBe('1 model choice in this conversation · 1 open');
  });
});

describe('every state drawn through ModelChoiceFace (reusing CompareColumnFace)', () => {
  it('open comparison: shows architecture, quantization, revision, GPU, deployment, memory basis, measured vs estimate, and never pre-selects a tight window', () => {
    const v = makeView();
    const wins = defaultWindows(v.body);
    // Candidate 1 has plain launchWindow 65,536; Candidate 2 is tight-only so starts unselected
    expect(wins).toEqual({ 0: 65_536, 1: undefined });
    expect(canArmSetup(v.body.candidates[0]!, wins[0])).toEqual({ ok: true });
    expect(canArmSetup(v.body.candidates[1]!, wins[1]).ok).toBe(false);
    expect(canArmSetup(v.body.candidates[1]!, 32_768)).toEqual({ ok: true });

    const html = face({ view: v, windows: wins, working: true });
    const plain = text(html);
    expect(html).toContain('class="mc-col ma ma-outline ma-sig-ok"');
    expect(html).toContain('class="mc-col ma ma-dashed ma-sig-warn"');
    expect(plain).toContain('Model comparison');
    expect(plain).toContain('Asked by Claude');
    expect(plain).toContain('qwen3 · 9B params · max 131,072 ctx');
    expect(plain).toContain('Q4_K_M · 5.6 GB');
    expect(plain).toContain('aaaaaaaa');
    expect(plain).toContain('RTX 4080 SUPER');
    expect(plain).toContain('llama.cpp · vulkan · KV cache f16');
    expect(plain).toContain('9.8 GiB needed of 14.0 GiB free (measured, at 65,536 tokens)');
    expect(plain).toContain('13.9 GiB needed of 14.0 GiB free (estimated, at 32,768 tokens)');
    expect(plain).toContain('68 tok/s measured on RTX 4080 SUPER');
    expect(plain).toContain('Speed is not measured on this PC.');
    expect(plain).toContain(MODEL_PRESS_WORDS);
    // Measured sheet is solid (no lc-est); estimate sheet is dashed (lc-est)
    expect(html).toContain('class="lc-spec ma-sheet" aria-label="Measured on RTX 4080 SUPER"');
    expect(html).toContain('class="lc-spec ma-sheet lc-est" aria-label="Memory estimate"');
    // Setup for candidate 1 is enabled; setup for tight-only candidate 2 is disabled until picked
    const btns = buttons(html);
    expect(btns).toContain('Download and set up');
    expect(btns).toContain('Download and set up (disabled)');
    expect(btns).toContain('Download');
    expect(btns).toContain('Tell the agent');
    expect(btns).toContain('Open in Local models');
  });

  it('already on this PC hides Download and shows Set it up; catalog and pick render from ModelPlanPin; blocked hides setup', () => {
    const body: ModelChoiceBody = {
      candidates: [
        {
          source: { kind: 'pick', model: 'file:lib-7', present: 'D:\\models\\Qwen3.8-9B-Q4_K_M.gguf' },
          name: 'Qwen3.8 9B', label: 'Qwen3.8 9B (Q4_K_M)', rank: 1, verdict: 'fits this PC',
          launchWindow: 65_536, windows: [32_768, 65_536], tight: [], here: 'D:\\models\\Qwen3.8-9B-Q4_K_M.gguf', missing: 0,
        },
        {
          source: { kind: 'catalog', id: 'huge-70b' },
          name: 'Huge 70B', label: 'Huge 70B (Q4_K_M)', rank: 2, verdict: 'does not fit here',
          launchWindow: null, windows: [], tight: [], blocked: 'No window fits this model on this PC.',
        },
      ],
      rankedBy: 'proposed set-up',
      cardName: 'RTX 4080 SUPER',
      madeBy: { tool: 'setup', window: 32_768 },
    };
    const planPin: ModelPlanPinView = {
      kind: 'plan', source: 'pick', model: 'file:lib-7', name: 'Qwen3.8 9B', fullName: 'Qwen3.8 9B (Q4_K_M)',
      figure: '64 tok/s', phrase: 'fast chat', engine: 'llama.cpp (Vulkan)',
      bytes: 5_600_000_000, missingBytes: 0, present: 'D:\\models\\Qwen3.8-9B-Q4_K_M.gguf',
      window: 65_536, windowNeedsChoice: false,
      windows: [{ tokens: 65_536, fits: true, known: true, needBytes: 9_800_000_000, basis: 'estimate' }],
      card: 'nvidia-2702', cardName: 'RTX 4080 SUPER',
    };
    const v = makeView(body);
    expect(agentSuggestedWindow(body, body.candidates[0]!)).toBe(32_768);
    const html = face({ view: v, evidence: { kind: 'read', value: { candidates: [planPin] } } });
    const plain = text(html);
    expect(plain).toContain('Model setup proposal');
    expect(plain).toContain('Fits this PC');
    expect(plain).not.toContain('Should run here (estimate)');
    expect(plain).toContain('Set it up');
    expect(plain).toContain('(agent suggested)');
    expect(plain).toContain('No window fits this model on this PC.');
    // Candidate 1 (pick, already here) has Set it up and no Download; Candidate 2 (blocked catalog) has Download (files only) and no Setup
    expect(buttons(html).filter((b) => b === 'Download')).toHaveLength(1);
    expect(buttons(html).filter((b) => b.startsWith('Download and set up'))).toHaveLength(0);
  });

  it('running download and running setup show real progress and Cancel button, never claiming finished', () => {
    const dlView = makeView(hubBody({ madeBy: { tool: 'download' }, candidates: [hubBody().candidates[0]!] }), {
      state: 'acted', rev: 2, interactions: [actionPress({ action: 'download-1', outcome: { set: 'set-1' } })],
    });
    const set: SetView = {
      id: 'set-1', state: 'running', repo: REPO1, revision: SHA, from: 'hub', folder: 'D:\\models', dir: 'D:\\models\\q',
      files: [{ path: 'Qwen3.8-9B-Q4_K_M.gguf', bytes: 1000, sha256: 'b'.repeat(64), state: 'downloading' }],
      current: 0, totalBytes: 1_000_000_000, doneBytes: 400_000_000, startedAt: T0,
    };
    const dlTransfer: TransferRead = { kind: 'read', set, download: { id: 'd1', state: 'downloading', fileName: 'Qwen3.8-9B-Q4_K_M.gguf', folder: 'D:\\models\\q', receivedBytes: 100_000_000, totalBytes: 1_000_000_000, bytesPerSecond: 50_000_000 } as DownloadView };
    const dlHtml = face({ view: dlView, transfer: dlTransfer });
    expect(text(dlHtml)).toContain('Downloading unsloth/Qwen3.8-9B-GGUF');
    expect(text(dlHtml)).toContain('50%');
    expect(buttons(dlHtml)).toContain('Cancel download');
    expect(text(dlHtml)).not.toContain('finished');

    const setupView = makeView(hubBody({ madeBy: { tool: 'setup' }, candidates: [hubBody().candidates[0]!] }), {
      state: 'acted', rev: 2, interactions: [actionPress({ action: 'setup-1', outcome: { run: 'run-1' } })],
    });
    const run: OneClickRunView = {
      id: 'run-1', state: 'running', step: 'model', model: { id: REPO1, name: 'Qwen3.8 9B' },
      folders: { models: 'D:\\models', engines: 'D:\\engines' }, window: 65_536,
      steps: [
        { id: 'folders', state: 'done', detail: 'Ready' },
        { id: 'engine', state: 'skipped', detail: 'Already installed' },
        { id: 'model', state: 'running', progress: { doneBytes: 250_000_000, totalBytes: 1_000_000_000 } },
        { id: 'profile', state: 'waiting' },
        { id: 'start', state: 'waiting' },
        { id: 'connect', state: 'waiting' },
      ],
      facts: {}, startedAt: T0,
    };
    const setupHtml = face({ view: setupView, transfer: { kind: 'read', run } });
    expect(text(setupHtml)).toContain('Setting up Qwen3.8 9B');
    expect(text(setupHtml)).toContain('25%');
    expect(buttons(setupHtml)).toContain('Cancel setup');
  });

  it('durable terminal states (done, failed, cancelled, stopped) and started-without-ended read truthfully', () => {
    const base = makeView(hubBody({ madeBy: { tool: 'download' }, candidates: [hubBody().candidates[0]!] }), {
      state: 'acted', rev: 2, interactions: [actionPress({ action: 'download-1', outcome: { set: 'set-1' } })],
    });
    // Without body.ended and without a live matching job: says Started, NEVER finished
    expect(cardStatus(base, { kind: 'idle' })).toMatchObject({ state: 'started', chip: 'Started', canCancel: false });
    expect(text(face({ view: base }))).toContain('Download was started.');

    for (const [st, chip, detail] of [
      ['done', 'Finished', '1 file saved and verified.'],
      ['failed', 'Failed', 'Hugging Face stopped answering.'],
      ['cancelled', 'Cancelled', 'Cancelled at file 1 of 1.'],
      ['stopped', 'Stopped', 'Stopped because Lattice Aspect was closing.'],
    ] as const) {
      const v = makeView({ ...base.body, ended: [{ job: 'set-1', state: st, detail }] }, { state: 'acted', rev: 3, interactions: base.interactions });
      const s = cardStatus(v, { kind: 'idle' });
      expect(s.state).toBe(st);
      expect(s.chip).toBe(chip);
      expect(s.detail).toBe(detail);
      expect(s.canCancel).toBe(false);
      const html = face({ view: v });
      expect(html).toContain(`>${chip}</span>`);
      expect(text(html)).toContain(detail);
    }
  });

  it('changed-since notice, restart cut-off, module off and read-only conversation render plainly', () => {
    const noticeHtml = face({ view: makeView(hubBody({ notice: `${REPO1} changed on Hugging Face since; ask the agent to compare again.` })) });
    expect(text(noticeHtml)).toContain('changed on Hugging Face since');

    const cut = makeView(hubBody(), { interactions: [actionPress({ status: 'recorded', outcome: undefined })] });
    expect(cardStatus(cut, { kind: 'idle' })).toMatchObject({ state: 'cutOff', chip: 'Interrupted' });
    expect(text(face({ view: cut }))).toContain('Lattice Aspect stopped while this download was starting');

    const offHtml = face({ transfer: { kind: 'off' } });
    expect(text(offHtml)).toContain(MODEL_OFF_WORDS);
    expect(offHtml).toContain('>Switched off</span>');

    const archivedHtml = face({ blocked: 'This conversation is archived.' });
    expect(text(archivedHtml)).toContain('This conversation is archived.');
  });
});

describe('the recommendation (slice 2, 2026-12-01: Beautiful UI’s RecommendationCard)', () => {
  it('asks its primary action as the heading, names the best ranked as a chip with the window it runs at as a pill, and keeps every column in the page', () => {
    const html = face();
    expect(html).toContain('<p class="dq-title">Download and set up this model?</p>');
    expect(text(html)).toContain(`The best fit for this PC is Q ${REPO1} (Q4_K_M · 5.6 GB), at 65,536 tokens`);
    expect(html).toContain(`<span class="ui-entity" title="${REPO1}"><span class="ui-entity-disc" aria-hidden="true">Q</span><span class="ui-entity-name">${REPO1}</span></span>`);
    expect(html).toContain('<span class="ui-value t-accent">65,536 tokens</span>');
    expect(html.match(/<div class="mcard-cand"( hidden="")?>/g)).toEqual(['<div class="mcard-cand">', '<div class="mcard-cand" hidden="">']);
    // the shown candidate's Download and set up is at the foot's right, once; the other's stays in its column
    expect(buttons(html).filter((b) => b.startsWith('Download and set up'))).toEqual(['Download and set up (disabled)', 'Download and set up']);
    expect(html).toMatch(/mcard-decide">[\s\S]*?<button type="button" class="btn sm"[^>]*>Alternatives<\/button><button type="button" class="btn sm primary">/);
  });
  it('draws the candidate’s own fit judgement as the meter, with its own words, and none where there is no judgement', () => {
    const html = face();
    expect(html).toMatch(/<div class="cmp-foot dq-foot mcard-decide"><span class="ui-meter t-ok dq-foot-meter" data-level="3">.*?<span class="ui-meter-words">Measured on your card, on another PC<\/span>/);
    expect(fitMeter({ assessment: { signal: 'info', says: 'Should run here (estimate)' } as never })).toEqual({ level: 2, tone: 'info', words: 'Should run here (estimate)' });
    expect(fitMeter({ assessment: { signal: 'warn', says: 'Only a tight window fits' } as never })).toEqual({ level: 1, tone: 'warn', words: 'Only a tight window fits' });
    expect(fitMeter({ assessment: { signal: 'danger', says: 'Too large for this PC' } as never })).toEqual({ level: 1, tone: 'danger', words: 'Too large for this PC' });
    expect(fitMeter({ assessment: { signal: 'none', says: 'x' } as never })).toBeUndefined();
    expect(fitMeter({})).toBeUndefined();
  });
  it('opens Alternatives as rows; picking one shows it in the recommendation’s place with its own buttons', () => {
    const closed = face();
    expect(buttons(closed)).toContain('Alternatives');
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('dq-alts');
    const open = face({ alts: true });
    expect(open).toContain('<div class="dq-alts" role="group" aria-label="Other models">');
    expect(text(open)).toContain(`2 ${REPO2} · Q4_K_M · 15.8 GB Only a tight window fits.`);
    const promoted = face({ focus: 1 });
    expect(promoted.match(/<div class="mcard-cand"( hidden="")?>/g)).toEqual(['<div class="mcard-cand" hidden="">', '<div class="mcard-cand">']);
    expect(text(promoted)).toContain(`Ranked 2 of 2 for this PC: G ${REPO2} (Q4_K_M · 15.8 GB).`);
    expect(promoted).toMatch(/<span class="ui-meter t-warn dq-foot-meter" data-level="1">/);
    // its Download and set up waits for a window, as its column's did
    expect(promoted).toMatch(/mcard-decide">[\s\S]*?<button type="button" class="btn sm primary" disabled=""/);
    // a single candidate has no alternatives
    expect(buttons(face({ view: makeView(hubBody({ candidates: [hubBody().candidates[0]!] })) }))).not.toContain('Alternatives');
    expect(shownCandidate(hubBody(), 7)).toBe(0);
    expect(bestCandidate({ candidates: [{ rank: 2 }, { rank: 1 }] as never })).toBe(1);
  });
  it('rests with the column, the window choice and the other buttons behind one closed disclosure, opened only when a choice there is needed first', () => {
    const rest = face();
    expect(rest).toContain('<details class="mcard-more"><summary class="mcard-more-head">');
    expect(text(rest)).toContain('Details and options');
    expect(rest).not.toContain('mcard-needs');
    // heading, sentence, disclosure, Show the working, then the foot, in that order
    const order = ['dq-title', 'dq-line', 'mcard-more', 'Show the working', 'mcard-decide'].map((s) => rest.indexOf(s));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // everything stays in the page inside it
    expect(text(rest)).toContain('9.8 GiB needed of 14.0 GiB free (measured, at 65,536 tokens)');
    expect(buttons(rest)).toEqual(expect.arrayContaining(['Download', 'Tell the agent', 'Open in Local models']));
    // a tight-only candidate shown: the disclosure opens and the foot says what the primary waits for
    const needs = face({ focus: 1 });
    expect(needs).toContain('<details class="mcard-more" open="">');
    expect(needs).toMatch(/<span class="mcard-needs" id="[^"]+">Only a tight window fits \(Tight, may spill\): pick a window first\.<\/span>/);
    // the person's own open or close wins
    expect(face({ focus: 1, more: false })).toContain('<details class="mcard-more"><summary');
    expect(face({ more: true })).toContain('<details class="mcard-more" open="">');
    expect(needsBeforePrimary(hubBody().candidates[1]!, 32_768)).toBeUndefined();
    expect(needsBeforePrimary({ ...hubBody().candidates[1]!, blocked: 'No window fits.' }, undefined)).toBeUndefined();
  });
  it('leads with what is left to download when no window is known, and asks to download a model that cannot be set up here', () => {
    const c = { ...hubBody().candidates[0]!, launchWindow: null, missing: 5_600_000_000 };
    expect(leadFigure(c, undefined)).toBe('5.2 GiB to download');
    expect(leadFigure(c, 32_768)).toBe('32,768 tokens');
    expect(recommendationQuestion(makeView(), { ...c, blocked: 'No window fits.' })).toBe('Download this model?');
    expect(recommendationQuestion(makeView(), { ...c, here: 'D:\\m.gguf' })).toBe('Set up this model?');
  });
});

describe('exact payloads, outcomes, zero off-screen reads and theme tokens', () => {
  it('builds exact act and reply calls, handles refusals, and polls only while visible and running', () => {
    const v = makeView();
    expect(actModelCall(v, 'download-1', 'press-1', 65_536)).toEqual({ rev: 1, interactionId: 'press-1', action: 'download-1' });
    expect(actModelCall(v, 'setup-1', 'press-2', 131_072)).toEqual({ rev: 1, interactionId: 'press-2', action: 'setup-1', option: 131_072 });
    expect(actModelCall(v, 'setup-1', 'press-3', undefined)).toEqual({ rev: 1, interactionId: 'press-3', action: 'setup-1' });
    expect(chosenReplyCall(v, 1, 65_536, 'press-4')).toEqual({ rev: 1, interactionId: 'press-4', reply: 'chosen', value: { candidate: 1, window: 65_536 } });

    expect(modelPressOutcome({ code: 'MODULE_OFF' })).toEqual({ message: MODEL_OFF_WORDS, keepPress: false });
    expect(modelPressOutcome({ message: 'Network lost' })).toMatchObject({ keepPress: true });
    expect(modelPressOutcome({ code: 'STALE', status: 409, message: 'Changed.', payload: { current: v } })).toEqual({ view: v, message: 'Changed.', keepPress: false });

    // Off-screen: zero evidence reads and zero transfer polls
    expect(evidenceReadDue(false, v, 0)).toBe(false);
    expect(evidenceReadDue(true, v, 0)).toBe(true);
    expect(evidenceReadDue(true, v, 1)).toBe(false);
    expect(transferPollDue(false, v, { kind: 'idle' })).toBe(false);
    expect(transferPollDue(true, v, { kind: 'idle' })).toBe(false); // open card with no started job -> no polling

    const started = makeView(hubBody(), { state: 'acted', interactions: [actionPress({ outcome: { set: 'set-1' } })] });
    expect(transferPollDue(false, started, { kind: 'idle' })).toBe(false);
    expect(transferPollDue(true, started, { kind: 'idle' })).toBe(true);
    expect(transferPollDue(true, started, { kind: 'read', set: { id: 'set-1', state: 'running' } as SetView })).toBe(true);
    expect(transferPollDue(true, started, { kind: 'read', set: { id: 'set-1', state: 'cancelled' } as SetView })).toBe(false);
    const finished = makeView(hubBody({ ended: [{ job: 'set-1', state: 'done' }] }), { state: 'acted', interactions: started.interactions });
    expect(transferPollDue(true, finished, { kind: 'idle' })).toBe(false);
  });

  it('re-sync on STALE revision never silently selects a tight window (Fix 1)', () => {
    // Failing scenario: rev 1 pre-selects 131,072 as the plain default. Free VRAM drops; STALE revision rev 2 marks
    // 131,072 tight and 65,536 plain. Re-sync must fall back to 65,536 so the second press sends the plain window.
    const rev1Body = hubBody({
      candidates: [{
        source: { kind: 'hub', repo: REPO1, revision: SHA, choice: 'Q4_K_M', card: 'amd-7551' },
        name: REPO1, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'likely-compatible',
        launchWindow: 131_072, windows: [32_768, 65_536, 131_072], tight: [],
      }],
    });
    const rev2Body = hubBody({
      candidates: [{
        source: { kind: 'hub', repo: REPO1, revision: SHA, choice: 'Q4_K_M', card: 'amd-7551' },
        name: REPO1, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'likely-compatible',
        launchWindow: 65_536, windows: [32_768, 65_536, 131_072], tight: [131_072],
      }],
      notice: 'Now: likely-compatible, at 65,536 tokens. This PC was judged again since the card was made.',
    });
    const sel1 = initWindowSelection(rev1Body);
    expect(windowValues(sel1)).toEqual({ 0: 131_072 });
    const sel2 = resyncWindowSelection(sel1, rev2Body);
    expect(windowValues(sel2)).toEqual({ 0: 65_536 });
    const rev2View = makeView(rev2Body, { rev: 2 });
    expect(actModelCall(rev2View, 'setup-1', 'press-after-stale', windowValues(sel2)[0])).toEqual({
      rev: 2, interactionId: 'press-after-stale', action: 'setup-1', option: 65_536,
    });

    // Owner explicitly picked 131,072 while it was PLAIN in rev 1 -> rev 2 marks it tight -> still falls back to 65,536
    const explicitPlain = pickWindow(sel1, rev1Body, 0, 131_072);
    expect(explicitPlain[0]).toEqual({ value: 131_072, explicit: true, pickedAsTight: false });
    expect(windowValues(resyncWindowSelection(explicitPlain, rev2Body))).toEqual({ 0: 65_536 });

    // Owner explicitly picks 131,072 AFTER rev 2 offers it as tight -> preserved on rev 3 while still tight
    const explicitTight = pickWindow(sel2, rev2Body, 0, 131_072);
    expect(explicitTight[0]).toEqual({ value: 131_072, explicit: true, pickedAsTight: true });
    expect(windowValues(resyncWindowSelection(explicitTight, rev2Body))).toEqual({ 0: 131_072 });

    // If rev 2 only offers tight windows, app default falls back to undefined and setup cannot be armed until picked
    const tightOnlyBody = hubBody({
      candidates: [{
        source: { kind: 'hub', repo: REPO1, revision: SHA, choice: 'Q4_K_M', card: 'amd-7551' },
        name: REPO1, label: 'Q4_K_M · 5.6 GB', rank: 1, verdict: 'compatible-with-changes',
        launchWindow: null, windows: [32_768], tight: [32_768], needsChoice: true,
      }],
    });
    const selTightOnly = resyncWindowSelection(sel1, tightOnlyBody);
    expect(windowValues(selTightOnly)).toEqual({ 0: undefined });
    expect(canArmSetup(tightOnlyBody.candidates[0]!, windowValues(selTightOnly)[0]).ok).toBe(false);
  });

  it('surfaces refused or failed presses inline beside the pressed candidate and at card level, never silent', () => {
    expect(problemCandidateIndex('setup-1')).toBe(0);
    expect(problemCandidateIndex('download-2')).toBe(1);
    expect(problemCandidateIndex('chosen-3')).toBe(2);
    expect(problemCandidateIndex('cancel')).toBeUndefined();
    expect(problemCandidateIndex(undefined)).toBeUndefined();

    const v = makeView();
    const msg = 'Gemma 4 26B A4B is judged differently on this PC now. Look at the card again before pressing.';
    const colHtml = face({ view: v, problem: msg, problemCandidate: 0 });
    expect(colHtml).toContain('class="err cmp-problem mcard-col-problem" role="alert"');
    expect(text(colHtml)).toContain(msg);
    expect(colHtml).not.toContain('mcard-problem"');

    const cardHtml = face({ view: v, problem: 'Could not cancel.' });
    expect(cardHtml).toContain('class="err cmp-problem mcard-problem" role="alert"');
    expect(text(cardHtml)).toContain('Could not cancel.');

    // Outcome mapping for STALE without current, CONFLICT without current, BAD_REQUEST with issues, FORBIDDEN, and bare status
    expect(modelPressOutcome({ code: 'STALE', status: 409, message: 'No kept copy.' })).toEqual({ message: 'No kept copy.', keepPress: false, refresh: true });
    expect(modelPressOutcome({ code: 'CONFLICT', status: 409, message: 'A setup is already running.' })).toEqual({ message: 'A setup is already running.', keepPress: false, refresh: true });
    expect(modelPressOutcome({ code: 'BAD_REQUEST', status: 400, message: 'Validation failed', issues: ['option: too large'] })).toEqual({ message: 'Validation failed: option: too large.', keepPress: false });
    expect(modelPressOutcome({ code: 'FORBIDDEN', status: 403, message: 'Reload after a service restart.' })).toEqual({ message: 'Reload after a service restart.', keepPress: false });
    expect(modelPressOutcome({ status: 500 })).toEqual({ message: 'The press was refused (HTTP 500). Nothing was started.', keepPress: false });
  });

  it('uses only theme tokens in components.css (no literal hex, rgb/hsl colour values)', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'components', 'components.css'), 'utf8');
    const mcardPart = css.slice(css.indexOf('/* the model comparison and model choice card'));
    expect(mcardPart).toContain('.cmp-card.mcard');
    expect(mcardPart).toContain('.mcard-problem');
    expect(mcardPart).toContain('.mcard-col-problem');
    expect(mcardPart).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(mcardPart).not.toMatch(/\brgba?\(\s*\d/i);
    expect(mcardPart).not.toMatch(/\bhsla?\(\s*\d/i);
  });
});
