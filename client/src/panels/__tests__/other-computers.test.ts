import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MachineServerView, MachineView, MachinesReport, StartAnswers, StartQuestion } from '@shared/machines';
import { OtherComputersView, startAsking, startAt, type OtherComputersViewProps } from '../OtherComputers';
import { localServerView } from '../../agents/local-server';

const server = (s: Partial<MachineServerView> = {}): MachineServerView => ({ id: 'qwen', label: 'Qwen4 35B', kind: 'strata', unit: 'lattice-qwen4.service', port: 8095, healthPath: '/health', endpointId: 'machine-workstation-qwen', state: 'running', reach: 'yes', ...s });
const machine = (m: Partial<MachineView> = {}, servers = [server()]): MachineView => ({
  machine: { id: 'workstation', label: 'Workstation', ssh: 'my-workstation', connect: true, servers: servers.map(({ id, label, kind, unit, port, healthPath, endpointId }) => ({ id, label, kind, unit, port, healthPath, endpointId })), addedAt: '' }, phase: 'connected', facts: { os: 'CachyOS', helper: 'abc', node: 'v24' }, servers,
  reading: { at: '', cpu: { name: 'Intel(R) Xeon(R) Gold 6132 CPU @ 2.60GHz', threads: 56, busyPercent: 7 }, memory: { usedMib: 14336, totalMib: 128586 }, gpus: [{ name: 'Radeon AI PRO R9700', busyPercent: 98, memoryUsedMib: 18432, memoryTotalMib: 32624, temperatureC: 64, powerW: 218 }, { name: 'Radeon PRO WX 3100' }], gpuPrograms: [{ name: 'llama-server', pid: 9, memoryMib: 18432 }] }, ...m,
});
const draw = (machines: MachineView[], more: Partial<OtherComputersViewProps> = {}, known: string[] = []) => renderToStaticMarkup(createElement(OtherComputersView, { report: { machines, known } as MachinesReport, ...more }));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]);

describe('Other computers', () => {
  it('starts with what it does and the names this PC already knows', () => {
    const html = draw([], {}, ['my-workstation']);
    expect(html).toContain('connects over SSH, with the key you already sign in with'); expect(buttons(html)).toEqual(['Connect', 'my-workstation']);
  });
  it('explains the helper before the person sets it up', () => {
    const html = draw([machine({ phase: 'no-helper', reading: undefined }, [])]);
    expect(html).toContain('~/.local/share/lattice-aspect'); expect(html).toContain('accepts no connections of its own');
    expect(buttons(html)).toEqual(['Remove', 'Set up the helper', 'Add a computer']);
    expect(buttons(draw([machine({ phase: 'no-helper', helperOutdated: true }, [])]))).toContain('Update the helper');
  });
  it('shows what the computer reports and leaves out what it does not', () => {
    const html = draw([machine()]);
    for (const t of ['18.0 GB of 31.9 GB', '98% busy · 64 °C · 218 W', 'Intel Xeon Gold 6132', '7% busy', '14.0 GB used', 'llama-server (18.0 GB)', 'Lattice Aspect didn’t start this']) expect(html).toContain(t);
    const quiet = html.slice(html.indexOf('Radeon PRO WX 3100')); expect(quiet.slice(0, quiet.indexOf('Intel'))).not.toMatch(/0%|0\.0 GB|role="meter"/);
  });
  it('offers each server what it can do now', () => {
    expect(buttons(draw([machine()]))).toEqual(['Disconnect', 'Remove', 'New agent on it', 'Stop', 'Log', 'Change which model servers are used', 'Add a computer']);
    const two = draw([machine({}, [server(), server({ id: 'gemma', label: 'Gemma', unit: 'gemma.service', state: 'stopped', reach: 'no' })])]);
    expect(buttons(two)).toContain('Switch to this'); expect(buttons(two)).not.toContain('Start');
    expect(buttons(draw([machine({}, [server({ state: 'stopped', reach: 'no' })])]))).toContain('Start');
  });
  it('says why a running server can’t be used, and offers no agent on it', () => {
    const html = draw([machine({}, [server({ reach: 'blocked', detail: 'Allow 127.0.0.1:8095 in PermitOpen there.' })])]);
    expect(html).toContain('Running, not reachable'); expect(html).toContain('PermitOpen'); expect(buttons(html)).not.toContain('New agent on it');
  });
  it('offers nothing on a server while its computer is not connected', () => {
    const html = draw([machine({ phase: 'lost', detail: 'The connection to Workstation was lost.', reading: undefined }, [server({ state: 'unknown', reach: 'no' })])]);
    expect(html).toContain('Connection lost, trying again'); expect(html).toContain('was lost.'); expect(buttons(html)).toEqual(['Disconnect', 'Remove', 'Add a computer']);
  });
  it('lists what it found to choose from, the running ones ticked at first', () => {
    const found = [{ unit: 'lattice-qwen4.service', label: 'Qwen4 35B', kind: 'strata' as const, port: 8095, healthPath: '/health', state: 'running' as const }, { unit: 'gemma.service', label: 'Gemma', kind: 'llama.cpp' as const, port: 8096, healthPath: '/health', state: 'stopped' as const }];
    const html = draw([machine({}, [])], { found: { workstation: found } });
    expect(html.match(/type="checkbox"[^>]*/g)!.map((t) => t.includes('checked'))).toEqual([true, false]); expect(buttons(html)).toContain('Use these');
    expect(html).toContain('aria-label="What to call Qwen4 35B"'); expect(html).not.toContain('What to call Gemma');
    expect(draw([machine({}, [])], { found: { workstation: [] } })).toContain('no model server set up as a service of yours');
  });
});

describe('an agent whose model runs on another computer', () => {
  it('is told in that computer’s own words why it can’t reply', () => {
    const s = { id: 'machine-workstation-qwen', label: 'Qwen4 35B on Workstation', host: 'Workstation', state: 'not-running' as const, canStart: false, canStop: false, timeoutSec: 300, detail: 'Workstation isn’t connected. Connect it in Local models, Other computers.' };
    expect(localServerView(s)).toMatchObject({ text: s.detail, sendBlocked: true, stop: false }); expect(localServerView(s).start).toBeUndefined();
    expect(localServerView({ ...s, canStart: true, detail: 'Qwen4 35B is not running on Workstation.' })).toMatchObject({ text: 'Qwen4 35B is not running on Workstation. Start it, then send.', start: 'Start Qwen4 35B on Workstation' });
    expect(localServerView({ ...s, state: 'failed' }).text).not.toContain('data/config.json');
  });
});

describe('pictures and video on another computer', () => {
  const comfy = server({ id: 'lattice-comfyui', label: 'Pictures and video', kind: 'comfyui', unit: 'lattice-comfyui.service', port: 8188, state: 'stopped', reach: 'no' });
  const engine = (e: Partial<NonNullable<MachineView['engine']>>) => draw([machine({ engine: { state: 'none', models: [], card: { name: 'Radeon AI PRO R9700', memoryMib: 32624 }, downloadBytes: 3.71e9, roomBytes: 16.8e9, freeBytes: 1.5e12, ...e } }, [])]);
  it('says what setting it up downloads and needs, with one button', () => {
    const html = engine({});
    for (const t of ['on Workstation’s Radeon AI PRO R9700', 'downloads ComfyUI (3.7 GB)', 'needs 16.8 GB of room there, and 1.5 TB is free']) expect(html).toContain(t);
    expect(buttons(html)).toContain('Set up');
  });
  it('says why it can’t be set up there, and offers nothing', () => {
    const html = engine({ why: 'Workstation has no graphics card with 6 GB or more.' });
    expect(html).toContain('no graphics card with 6 GB'); expect(buttons(html)).not.toContain('Set up');
  });
  it('shows a set-up under way with Cancel, and why one failed with Try again', () => {
    const job = { kind: 'setup' as const, step: 'download' as const, received: 1e9, total: 4e9, at: '' };
    const now = engine({ job: { ...job, state: 'working' } });
    expect(now).toContain('downloading 1.0 GB of 4.0 GB'); expect(now).toContain('aria-valuenow="25"'); expect(buttons(now)).toContain('Cancel'); expect(buttons(now)).not.toContain('Set up');
    const bad = engine({ job: { ...job, state: 'failed', detail: 'The disk is full.' } });
    expect(bad).toContain('The disk is full.'); expect(buttons(bad)).toContain('Try again');
  });
  it('starts and stops like a server, and never offers an agent on it', () => {
    const ready = (s: Partial<MachineServerView>, more = {}) => engine({ state: 'ready', version: '0.49.0', models: [{ folder: 'vae', name: 'ae.safetensors', bytes: 335304388 }], server: { ...comfy, ...s }, ...more });
    expect(ready({})).toContain('ComfyUI 0.49.0 · 1 model file, 335 MB'); expect(buttons(ready({}))).toEqual(expect.arrayContaining(['Start', 'Log', 'Creative Studio', 'Remove']));
    expect(buttons(ready({ state: 'running', reach: 'yes' }))).toEqual(expect.arrayContaining(['Stop'])); expect(buttons(ready({ state: 'running', reach: 'yes' }))).not.toContain('New agent on it');
    expect(buttons(ready({}, { outdated: true }))).toContain('Update');
  });
  it('counts among what a start would have to stop', () => {
    expect(startAt(machine({ engine: { state: 'ready', models: [], server: { ...comfy, state: 'running', run: 'c1' } } }), server({ id: 'beta', label: 'Beta' })).others).toEqual([{ id: 'qwen', label: 'Qwen4 35B', run: '' }, { id: 'lattice-comfyui', label: 'Pictures and video', run: 'c1' }]);
  });
});

describe('starting a model server on another computer', () => {
  const beta = server({ id: 'beta', label: 'Beta', state: 'stopped', reach: 'no' }), alpha = server({ id: 'alpha', label: 'Alpha', run: 'a1' });
  /** The service's answers in turn, and what the person says to each question. */
  const go = async (questions: Array<StartQuestion | string>, answers: boolean[], servers = [alpha, beta]) => {
    const asked: string[] = [], sent: StartAnswers[] = [];
    const error = await startAsking(startAt(machine({}, servers), beta), (q) => { asked.push(`${q.title} ${q.message}`); return Promise.resolve(answers.shift() ?? false); }, (how) => {
      sent.push(structuredClone(how)); const q = questions.shift();
      return q === undefined ? Promise.resolve() : Promise.reject(Object.assign(Error('It says why.'), typeof q === 'string' ? { code: q } : { code: 'CONFIRM_REQUIRED', payload: { current: q } }));
    }).then(() => undefined, (e: Error) => e);
    return { asked, sent, error };
  };
  it('sends the servers it named, and asks again with the new ones when they changed', async () => {
    const r = await go([{ running: [{ id: 'gamma', label: 'Gamma', run: 'g1' }] }], [true, true]);
    expect(r.asked[0]).toContain('Stops Alpha on Workstation'); expect(r.asked[1]).toMatch(/has changed\. Nothing was stopped\. Stops Gamma/); expect(r.asked).toHaveLength(2);
    expect(r.sent.map((s) => s.switch)).toEqual([[{ id: 'alpha', run: 'a1' }], [{ id: 'gamma', run: 'g1' }]]);
  });
  it('does not claim a change when it only now learns what runs there', async () => {
    const asked: string[] = []; let n = 0;
    await startAsking({ where: 'Workstation', label: 'ComfyUI' }, (q) => { asked.push(q.message); return Promise.resolve(true); }, () => (n++ ? Promise.resolve() : Promise.reject(Object.assign(Error('x'), { code: 'CONFIRM_REQUIRED', payload: { current: { running: [{ id: 'alpha', label: 'Alpha', run: 'a1' }] } } }))));
    expect(asked).toEqual([expect.stringMatching(/^Stops Alpha on Workstation, then starts ComfyUI\./)]);
  });
  it('sends nothing more after a no, and nothing at all when the first answer is no', async () => {
    expect((await go([], [false])).sent).toEqual([]); expect((await go([{ running: [{ id: 'gamma', label: 'Gamma', run: 'g1' }] }], [true, false])).sent).toHaveLength(1);
  });
  it('goes on without a question when nothing has to stop any more', async () => { const r = await go([{ running: [] }], [true]); expect(r.asked).toHaveLength(1); expect(r.sent[1]).toEqual({}); });
  it('asks about the card, a card it can’t read and a server that keeps failing, each on its own', async () => {
    const r = await go([{ doubts: ['program:7'] }, { doubts: ['unread'] }, { recover: true }], [true, true, true], [beta]);
    expect(r.asked.map((a) => a.split(' It says')[0])).toEqual(['The graphics card on Workstation is in use', 'The graphics card on Workstation can’t be read', 'Beta keeps failing']);
    expect(r.sent).toEqual([{}, { anyway: ['program:7'] }, { anyway: ['unread'] }, { anyway: ['unread'], recover: true }]); expect(r.error).toBeUndefined();
  });
  it('passes on every other refusal, and stops asking after a few rounds', async () => {
    expect((await go(['CONFLICT'], [], [beta])).error).toMatchObject({ code: 'CONFLICT' });
    expect((await go(Array.from({ length: 9 }, () => ({ doubts: ['x'] })), Array.from({ length: 9 }, () => true), [beta])).sent).toHaveLength(6);
  });
  it('says when its readings can’t be taken', () => { expect(draw([machine({ reading: undefined, unread: true })])).toContain('can’t be read right now'); });
});
