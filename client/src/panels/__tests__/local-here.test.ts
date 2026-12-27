import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GpuFact, HardwareProfile } from '@shared/local-hardware';
import type { LibraryModel, LibraryReport } from '@shared/local-models';
import type { ProfileView, ProfilesReport } from '@shared/local-profiles';
import type { EvidenceView } from '@shared/local-assessment-view';
import { HereView, type HereViewProps } from '../LocalHere';

/** On this PC as drawn (2026-11-25, the owner's "Yes, plain list"): the line at the top, a row per model, its actions. */

const GIB = 1024 ** 3, AT = '2026-11-25T10:00:00.000Z';
const g: GpuFact = { id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const HW: HardwareProfile = { at: AT, tookMs: 1, platform: 'win32', gpus: [g], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const model = (file: string, gib: number): LibraryModel => ({ id: file, folder: 'C:\\M', path: `C:\\M\\${file}`, relative: file, fileName: file, format: 'gguf', role: 'model', bytes: Math.round(gib * GIB), parts: { found: 1, expected: null }, modifiedAt: AT, header: null, usedBy: [] });
const library = (...models: LibraryModel[]): LibraryReport => ({ at: AT, tookMs: 1, folders: [], models, download: null, notes: [], set: null });
const view = (file: string, state: ProfileView['state'], window?: number): ProfileView => ({ profile: { id: 'abc12345', name: file, backend: 'llama-cpp', executable: 'C:\\E\\llama-server.exe', model: `C:\\M\\${file}`, port: 9931, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...(window ? { contextTokens: window } : {}) }, backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'x' }, state, modelBytes: 5 * GIB });
const profiles = (...v: ProfileView[]): ProfilesReport => ({ profiles: v, backends: [] });
const draw = (p: Partial<HereViewProps>) => renderToStaticMarkup(createElement(HereView, { hardware: HW, ...p }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('On this PC', () => {
  it('nothing here: the honest empty state with its links to Recommended and Find a model', () => {
    const t = text(draw({ library: library(), profiles: profiles() }));
    expect(t).toContain('Nothing is on this PC yet: no model is downloaded and no server is set up.');
    expect(t).toMatch(/Recommended sets one up in one click; Find a model looks on Hugging Face/);
  });

  it('one running, one only downloaded: the line says so, each row its mark, state, card, window and actions', () => {
    const html = draw({ library: library(model('Run-9B.gguf', 5), model('Idle-7B.gguf', 7.4)), profiles: profiles(view('Run-9B.gguf', 'running', 131072)), team: [{ endpoint: 'profile-abc12345', id: 'x', key: 'k', title: 'Run helper' }] });
    const t = text(html);
    expect(t).toContain('2 models on this PC · 1 running · 1 not set up');
    expect(html).toMatch(/<li class="here-row here-running" aria-label="Run-9B: Running">.*here-mark-ok/);
    expect(html).toMatch(/<li class="here-row here-downloaded" aria-label="Idle-7B: Downloaded, not set up">.*here-mark-none/);
    expect(t.indexOf('Run-9B')).toBeLessThan(t.indexOf('Idle-7B'));
    expect(t).toContain('Runs on your RTX 4080 SUPER · window 131,072 tokens, as its launch profile sets.');
    expect(t).toContain('In use by Run helper.');
    // the running row: Stop and Settings; Remove waits, saying why
    expect(html).toMatch(/aria-label="Run-9B: Running">.*>Stop<\/button>.*>Settings<\/button>.*disabled=""[^>]*>Remove<\/button>.*Remove: stop it first\./);
    // the downloaded row: Set up; Remove shown with why it cannot (the app never deletes a model file)
    expect(html).toMatch(/aria-label="Idle-7B: Downloaded, not set up">.*>Set up<\/button>.*disabled=""[^>]*>Remove<\/button>.*never deletes a model file/);
    // none of the library's own tools are here (they are under Advanced › Models)
    for (const gone of ['Window for the estimate', 'Model folder', 'Hugging Face account', 'Download by address']) expect(t).not.toContain(gone);
    expect(t).not.toContain('8,192');
  });

  it('set up, not running: Start (the launch profile\'s own) and Remove of its launch profile, asked first', () => {
    const html = draw({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'stopped', 65536)) });
    expect(text(html)).toContain('1 model on this PC · none running · 1 set up, not running');
    expect(html).toMatch(/aria-label="A: Set up, not running">.*<button type="button" class="btn sm primary">Start<\/button>/);
    expect(html).toMatch(/title="Removes its launch profile, asked first">Remove<\/button>/);
  });

  it('a linked server and a profile outside the library are rows, never "nothing on this PC"', () => {
    const lm: ProfileView = { profile: { id: 'lmstudio1', name: 'LM Studio', backend: 'lm-studio', model: 'qwen3-8b', port: 1234, extraArgs: [], leaveRunning: false, startTimeoutSec: 60 }, backendLabel: 'LM Studio', startable: false, state: 'linked' };
    const out = { ...view('Far-9B.gguf', 'stopped', 32768), profile: { ...view('Far-9B.gguf', 'stopped', 32768).profile, id: 'far12345', model: 'E:\\Other\\Far-9B.gguf' } };
    const html = draw({ library: library(), profiles: profiles(lm, out) });
    const t = text(html);
    expect(t).not.toContain('Nothing is on this PC');
    expect(t).toContain('1 model and 1 linked server on this PC · 1 running · 1 set up, not running');
    expect(t).toContain('Lattice Aspect only links to LM Studio at 127.0.0.1:1234; start and stop it in LM Studio itself.');
    expect(t).toContain('Its model file is outside the library folders: E:\\Other\\Far-9B.gguf.');
    expect(t).not.toMatch(/LM Studio: Linked: answering">.*stop it first/);
  });

  it('still reading, and a failed read', () => {
    expect(text(draw({}))).toContain('Reading what is on this PC…');
    expect(text(draw({ error: 'The service is not answering.' }))).toContain('What is on this PC could not be read: The service is not answering.');
  });

  it('slice 4: each library row offers Evidence and renders shared EvidenceSheets with Verified on this PC badge', () => {
    const ev: EvidenceView = {
      query: { file: 'Run-9B.gguf' },
      verifiedHere: true,
      savedCopy: null,
      sources: [{ kind: 'measured', title: 'Verified on this PC', card: 'NVIDIA GeForce RTX 4080 SUPER', date: '2026-11-25', source: 'Lattice Aspect on this PC', lines: ['Started by Lattice Aspect on this PC and confirmed healthy (/health and /props); speed not measured.', 'Served window: 131,072 tokens.'] }],
    };
    const html = draw({ library: library(model('Run-9B.gguf', 5)), profiles: profiles(view('Run-9B.gguf', 'running', 131072)), evidenceByRow: { 'Run-9B.gguf': ev } });
    const t = text(html);
    expect(t).toContain('Evidence');
    expect(t).toContain('Verified on this PC');
    expect(t).toContain('Served window: 131,072 tokens.');
    expect(html).toContain('class="ev-badge"');
    expect(html).toContain('class="lc-spec ma-sheet"');
  });
});
