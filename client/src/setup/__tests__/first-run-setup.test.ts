import { newcomerChoices } from '../newcomer-choices';
import type { LocalServerState } from '@shared/local-runtimes';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeDetectionReport, RuntimeStatus } from '@shared/runtime-contract';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import { localModelsLine, setupDue, SUPPORTED_TOOLS } from '@shared/setup';
import { SetupBody, SetupFooter, setupSummary, stepsFor, type SetupViewProps } from '../FirstRunSetup';
import { setupApi } from '../api';
import { FoundTools } from '../SetupHome';
import { desktopAppLine } from '../ToolSignIn';

/** The first-run setup as drawn (upgrade plan 5.3, 2026-11-10): each step, the footer, the summary and the saves' routes. */

import { desktop } from '../../workspaces/desktop';

const AT = '2026-11-10T12:00:00.000Z';
const tool = (over: Partial<RuntimeStatus>): RuntimeStatus => ({ key: 'claude', label: 'Claude Code', installed: true, accepts: 'any', signedIn: 'yes', reason: 'It said so.', checkedAt: AT, ...over });
const detection = (runtimes: RuntimeStatus[]): RuntimeDetectionReport => ({ checkedAt: AT, freshUntil: AT, runtimes });
const NONE = detection([tool({ installed: false, signedIn: 'unknown', version: undefined }), tool({ key: 'codex', label: 'Codex CLI', installed: false, signedIn: 'unknown' }), tool({ key: 'local-strata', label: 'Local model server', installed: false, signedIn: 'not-needed' })]);
const SOME = detection([tool({ version: '2.1.0' }), tool({ key: 'codex', label: 'Codex CLI', version: '0.160.0', signedIn: 'no', signInCommand: 'codex login' }), tool({ key: 'cursor', label: 'Cursor agent CLI', installed: false, signedIn: 'unknown' })]);

const props = (over: Partial<SetupViewProps> = {}): SetupViewProps => ({ steps: stepsFor(false), at: 0, saved: {}, skipped: [], notes: { kind: 'existing', folder: '' }, project: { name: '', folder: '' }, onCheckAgain: () => undefined, onOpenTerminal: async () => true, ...over });
const body = (over: Partial<SetupViewProps> = {}) => renderToStaticMarkup(createElement(SetupBody, props(over)));
const footer = (over: Partial<SetupViewProps> = {}) => renderToStaticMarkup(createElement(SetupFooter, props(over)));
const at = (step: string, over: Partial<SetupViewProps> = {}) => { const steps = over.steps ?? stepsFor(!!over.localLine); return { steps, at: steps.indexOf(step as never), ...over }; };

describe('when it shows', () => {
  it('shows the missing Git prerequisite with one recovery step, while notes remain optional', () => {
    const html = body({ at: 0, status: { due: true, reason: '', gitAvailable: false, projects: 0, vault: { path: null, available: false } } });
    expect(html).toContain('Lattice Aspect uses Git to make work folders.');
    expect(html).toContain('Install Git for Windows, then click Check again');
    expect(html).toContain('su-git-card');
    expect(html).not.toContain('no bundled installer');
    expect(html).toContain('Open Git for Windows install page');
    expect(html).toContain('Optional');
  });

  it('offers Browse for notes and projects in the browser and on the desktop', () => {
    for (const at of [0, stepsFor(false).indexOf('project')]) {
      expect(body({ at, steps: stepsFor(false) })).not.toContain('Paste the full folder path here.');
      expect(body({ at, steps: stepsFor(false) })).toContain(' Browse</button>');
    }
    const chooseFolder = vi.fn();
    const shell = vi.spyOn(desktop, 'bridge', 'get').mockReturnValue({ files: { chooseFolder } } as unknown as NonNullable<typeof desktop.bridge>);
    try {
      for (const at of [0, stepsFor(false).indexOf('project')]) expect(body({ at, steps: stepsFor(false) })).toContain(' Browse</button>');
      expect(chooseFolder).not.toHaveBeenCalled();
    } finally { shell.mockRestore(); }
  });

  it('only on a truly fresh start, and never again once finished or dismissed', () => {
    expect(setupDue({ vaultConfigured: false, projects: 0 }).due).toBe(true);
    expect(setupDue({ vaultConfigured: true, projects: 0 }).due).toBe(false);
    expect(setupDue({ vaultConfigured: false, projects: 2 }).due).toBe(false);
    expect(setupDue({ vaultConfigured: true, projects: 5 }).due).toBe(false);
    expect(setupDue({ vaultConfigured: false, projects: 0, state: { outcome: 'finished', at: AT } })).toMatchObject({ due: false, reason: expect.stringMatching(/finished on 2026-11-10/) });
    expect(setupDue({ vaultConfigured: false, projects: 0, state: { outcome: 'dismissed', at: AT } }).due).toBe(false);
  });
});

describe('the steps', () => {
  it('lists notes, tools, project and done, with local models only when there is something to say', () => {
    expect(stepsFor(false)).toEqual(['notes', 'tools', 'project', 'done']);
    expect(stepsFor(true)).toEqual(['notes', 'tools', 'local', 'project', 'done']);
  });

  it('local models: shown for a graphics card of its own or a model server found, never for the processor’s graphics alone', () => {
    const card = (integrated: boolean): HardwareProfile['gpus'][number] => ({ id: 'g', name: integrated ? 'Radeon Graphics' : 'GeForce RTX 4080', vendor: integrated ? 'amd' : 'nvidia', vendorId: null, deviceId: null, driver: null, integrated: { value: integrated, source: 'none' }, dedicatedTotalBytes: { value: integrated ? null : 16 * 1024 ** 3, source: 'none' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
    expect(localModelsLine({ gpus: [card(true)] }, { backends: [] })).toBeUndefined();
    expect(localModelsLine(undefined, null)).toBeUndefined();
    expect(localModelsLine({ gpus: [card(true), card(false)] }, null)).toBe('A graphics card: GeForce RTX 4080 (16 GB). No model server was found.');
    const ollama = { kind: 'ollama', label: 'Ollama', installed: true, running: true } as DetectionReport['backends'][number];
    expect(localModelsLine({ gpus: [] }, { backends: [ollama] })).toBe('No separate graphics card was found. Model servers found: Ollama (running).');
  });

  it('notes: both ways, what the folder is for, and Save waits for a folder; the first step offers to skip the setup', () => {
    const html = body();
    expect(html).toContain('Your notes');
    expect(html).toContain('A notes folder holds what you know about your work');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Use a folder I have/);
    expect(html).toContain('Make a starter folder');
    expect(body({ notes: { kind: 'starter', folder: '' } })).toContain('Choose an empty folder, or a new one');
    const foot = footer();
    expect(foot).toContain('Skip the setup');
    expect(foot).toContain('Skip this step');
    expect(foot).toMatch(/<button class="btn primary"[^>]*disabled=""[^>]*>Save and continue/);
    expect(footer({ notes: { kind: 'existing', folder: 'C:\\Notes' } })).not.toMatch(/disabled=""[^>]*>Save and continue/);
  });

  it('notes: an existing vault is named before it is replaced, and a saved step says going back does not undo it', () => {
    expect(body({ status: { due: false, reason: '', vault: { path: 'D:\\Vault', available: true }, projects: 0 } })).toMatch(/already set: <span class="mono">D:\\Vault<\/span>.*backup copy/);
    const saved = body({ at: 0, saved: { notes: { path: 'C:\\Notes', kind: 'existing', message: 'Saved. Lattice Aspect reads C:\\Notes from its next start: restart it once to see your notes.' } } });
    expect(saved).toContain('Going back doesn’t undo this');
    expect(saved).toMatch(/sw-guide-state ok/);
    expect(footer({ saved: { notes: { path: 'C:\\Notes', kind: 'existing', message: '' } } })).toContain('>Continue<');
  });

  it('a refusal is shown plainly, as the service said it', () => {
    expect(body({ error: 'C:\\Full is not empty. Choose an empty folder for a new vault; nothing was written.' })).toContain('<p class="sy-bad su-error" role="alert">Not saved: C:\\Full is not empty. Choose an empty folder for a new vault; nothing was written.</p>');
  });

  it('tools: each tool found with its version and sign-in, the vendor’s command for one not signed in, never a local server', () => {
    const html = body(at('tools', { detection: SOME }));
    expect(html).toContain('AI coding tools are programs');
    expect(html).toMatch(/Claude Code<\/b><span class="faint small">2\.1\.0<\/span>.*signed in/);
    expect(html).toMatch(/Codex CLI.*not signed in/);
    expect(html).toContain('<code>codex login</code>');
    expect(html).toContain('Copy the command');
    expect(html).toContain('Open a terminal');
    expect(html).not.toContain('Cursor agent CLI');
    expect(html).toContain('Check again');
    expect(body(at('tools', { detection: undefined }))).toContain('Looking for AI coding tools');
  });

  it('the first list shows how to sign in right at the tool that needs it, and names Windows Terminal while there is no project', () => {
    const rows = (onOpenTerminal?: () => Promise<boolean>) => renderToStaticMarkup(createElement(FoundTools, { tools: SOME.runtimes.filter((r) => r.installed), onOpenTerminal }));
    const html = rows();
    expect(html).toMatch(/Codex CLI<\/b><span class="faint">Sign-in needed<\/span>.*<code>codex login<\/code>/);
    expect(html.match(/To sign in, run this/g)).toHaveLength(1);
    expect(html).toContain('Open Windows Terminal from the Start menu');
    expect(html).not.toContain('Open a terminal');
    expect(rows(async () => true)).toMatch(/Open a terminal<\/button>.*Opening a terminal closes this setup/);
    expect(body(at('tools', { detection: SOME, onOpenTerminal: undefined }))).not.toContain('Open a terminal');
  });

  it('a desktop app alone: says the command-line program is needed, by name when the Claude app was found', () => {
    expect(body(at('tools', { detection: NONE }))).toContain(desktopAppLine(false));
    expect(body(at('tools', { detection: NONE, claudeApp: true }))).toContain('The Claude desktop app is on this PC, but it isn’t enough by itself.');
    expect(desktopAppLine(false)).toContain('Claude Code or Codex CLI');
  });

  it('tools: with none found, the supported tools with each vendor’s install page and Check again, and the setup can go on', () => {
    const html = body(at('tools', { detection: NONE }));
    expect(html).toContain('No AI coding tools were found on this PC. You can finish the setup without one');
    for (const t of SUPPORTED_TOOLS) expect(html).toContain(`<a href="${t.url}" target="_blank" rel="noreferrer">${t.name}</a>`);
    expect(html).not.toContain('Local model server');
    expect(html).toContain('Check again');
    const foot = footer(at('tools', { detection: NONE }));
    expect(foot).toMatch(/<button class="btn primary"[^>]*>Next/);
    expect(foot).not.toMatch(/disabled=""[^>]*>Next/);
  });

  it('local models: the one line and a link into the Local models section, nothing to set up', () => {
    const html = body(at('local', { localLine: 'A graphics card: GeForce RTX 4080 (16 GB). No model server was found.', onOpenLocal: () => undefined }));
    expect(html).toContain('Local models are AI models that run on this PC');
    expect(html).toContain('A graphics card: GeForce RTX 4080 (16 GB).');
    expect(html).toContain('Open Local models');
  });

  it('project: a name and a folder, both needed to save', () => {
    const html = body(at('project'));
    expect(html).toContain('A project is a folder you work in');
    expect(html).toContain('Its name');
    expect(html).toContain('Its folder');
    expect(footer(at('project', { project: { name: 'Site', folder: '' } }))).toMatch(/disabled=""[^>]*>Save and continue/);
    expect(footer(at('project', { project: { name: 'Site', folder: 'C:\\Site' } }))).not.toMatch(/disabled=""[^>]*>Save and continue/);
  });

  it('done: what was set up and what was skipped, then Home, with the tour as a choice', () => {
    const p = at('done', { saved: { notes: { path: 'C:\\Notes', kind: 'starter', message: '' } }, skipped: ['project'], detection: SOME });
    const html = body(p);
    expect(html).toContain('Notes folder saved: C:\\Notes. Restart Lattice Aspect once to read it.');
    expect(html).toContain('AI tools found: Claude Code, Codex CLI; signed in: Claude Code.');
    expect(html).toContain('First project: skipped.');
    expect(html).toContain('Set up again');
    const foot = footer(p);
    expect(foot).toContain('Take the interface tour');
    expect(foot).toContain('Go to Home');
    expect(setupSummary({ ...at('done'), saved: {}, skipped: [], detection: NONE }).map((r) => r.text)).toEqual(['Notes folder: skipped. You can add one later.', 'AI tools: none found yet. You can add one later.', 'First project: skipped. Add one from Projects whenever you like.']);
  });
});

describe('the saves’ routes', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const fake = (answers: Record<string, { status: number; body: unknown }>) => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const a = answers[`${init.method} ${url}`] ?? { status: 404, body: { error: 'no' } };
      return new Response(JSON.stringify(a.body), { status: a.status });
    }));
    return calls;
  };

  it('the notes step posts to /api/setup/vault with this start’s approval token; a refusal comes back as its own words', async () => {
    const calls = fake({ 'GET /api/page/approval': { status: 200, body: { token: 'tok-1' } }, 'POST /api/setup/vault': { status: 409, body: { error: 'C:\\Full is not empty.', code: 'CONFLICT' } } });
    await expect(setupApi.saveVault({ kind: 'starter', folder: 'C:\\Full' })).rejects.toThrow('C:\\Full is not empty.');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/page/approval', 'POST /api/setup/vault']);
    expect(calls[1]).toMatchObject({ headers: { 'x-agentic-os-approval': 'tok-1' }, body: { kind: 'starter', folder: 'C:\\Full' } });
  });

  it('finishing and dismissing post to /api/setup/state with the token, fetched again after a refusal', async () => {
    const calls = fake({ 'GET /api/page/approval': { status: 200, body: { token: 'tok-2' } }, 'POST /api/setup/state': { status: 200, body: { due: false } } });
    await setupApi.end('finished');
    await setupApi.end('dismissed');
    expect(calls.filter((c) => c.url === '/api/setup/state').map((c) => [c.body, c.headers['x-agentic-os-approval']])).toEqual([[{ outcome: 'finished' }, 'tok-2'], [{ outcome: 'dismissed' }, 'tok-2']]);
  });
});

describe('the newcomer’s local runtime choice', () => {
  const server: LocalServerState = { id: 'desk', label: 'Desk', host: 'localhost', state: 'running', canStart: false, canStop: true, timeoutSec: 30, models: [{ id: 'gemma-example', loaded: true }] };
  it('requires a running endpoint and a loaded model and preserves the selected identity', () => {
    expect(newcomerChoices([], [server])).toMatchObject([{ key: 'local-strata', localEndpoint: 'desk', localModel: 'gemma-example', label: 'gemma-example · on this PC' }]);
    expect(newcomerChoices([], [{ ...server, state: 'not-running' }])).toEqual([]);
    expect(newcomerChoices([], [{ ...server, models: [{ id: 'on-disk', loaded: false }] }])).toEqual([]);
  });
});

describe('a window that cannot reach the app', () => {
  it('says what to do in plain words, and keeps the npm wording for a development run', async () => {
    const { unreachableText } = await import('../../store');
    const said = unreachableText('no answer', false);
    expect(said).toContain('Quit Lattice Aspect and open it again.');
    expect(said).toContain('%APPDATA%\\Lattice Aspect\\logs\\start.log');
    expect(said).not.toMatch(/npm|local service/);
    expect(unreachableText('no answer', true)).toContain('npm run dev');
  });
});
