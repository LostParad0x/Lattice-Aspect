import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package P3's Terminals and Previews tabs, with the routes stood in at the request boundary. What the page offers each
 * person (the owner's grants and reclaim, a grantee's control and typing), what a watched terminal does with each read of
 * its output, and the preview's words: interactive, acting on the owner's app, never read-only.
 */
const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }>, answers: [] as Array<(c: { method: string; url: string; body: unknown }) => unknown> }));
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import type { CollabPersonView } from '@shared/collab/api';
import { SHARE_LIMITS } from '@shared/collab/share';
import { shareApi, type PreviewItem, type TerminalItem } from '../api';
import { applyOutput, canTakeControl, canType, grantRows, shareDown } from '../flows';
import { OfferPreviewForm, OfferTerminalForm, PreviewCard, TerminalCard } from '../ShareViews';
import { PREVIEW_DESKTOP_ONLY, inputChunks, labelProblem, linkReasonWords, linkWords, portProblem, previewSentence } from '../words';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const ME = 'pid1_' + 'M'.repeat(43), ADA = 'pid1_' + 'A'.repeat(43), BOB = 'pid1_' + 'B'.repeat(43);
const ADA_DEV = '12D3KooW' + 'E'.repeat(44), MY_DEV = '12D3KooW' + 'D'.repeat(44);
const TID = 'st_' + 'c'.repeat(32), PID = 'sv_' + 'd'.repeat(32);
const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const person = (personId: string, label: string, you = false): CollabPersonView => ({ personId, role: 'contributor', status: 'active', label, labelChosenBy: 'self', labelHint: {}, you, devices: [] });
const people = new Map([[ME, person(ME, 'Robin', true)], [ADA, person(ADA, 'Ada')], [BOB, person(BOB, 'Bob')]]);

const term = (over: Partial<TerminalItem> = {}): TerminalItem => ({ terminalId: TID, owner: ADA, deviceId: ADA_DEV, label: 'build watch', holder: null, mine: 'input', grants: [], stopped: false, ownerActive: true, deviceOk: true, revision: 1, offeredHere: false, watch: null, ...over });
const prev = (over: Partial<PreviewItem> = {}): PreviewItem => ({ previewId: PID, owner: ADA, deviceId: ADA_DEV, label: 'Shop app', port: null, mine: 'interact', grants: [], stopped: false, ownerActive: true, deviceOk: true, revision: 1, offeredHere: false, tunnel: null, ...over });

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('terminals: who may do what', () => {
  it('a grantee with input takes control only while nobody holds it, and types only while they hold it', () => {
    expect(canTakeControl(term(), ME)).toBe(true);
    expect(canTakeControl(term({ holder: BOB }), ME)).toBe(false);
    expect(canTakeControl(term({ mine: 'read' }), ME)).toBe(false);
    expect(canType(term({ holder: ME }), ME)).toBe(true);
    expect(canType(term({ holder: BOB }), ME)).toBe(false);
    expect(canType(term({ mine: 'read', holder: ME }), ME)).toBe(false);
    expect(shareDown(term({ deviceOk: false }))).toMatch(/no longer authorised/);
  });

  it('the owner sees grants for every other active member and Reclaim only works while someone holds input', () => {
    const rows = grantRows(ME, [{ personId: ADA, access: 'input' }], people, 'terminal');
    expect(rows).toEqual([{ personId: ADA, access: 'input' }, { personId: BOB, access: 'none' }]);
    const free = html(createElement(TerminalCard, { item: term({ owner: ME, mine: 'owner', grants: [{ personId: ADA, access: 'input' }], offeredHere: true, deviceId: MY_DEV }), people, me: ME, thisDevice: MY_DEV, selected: false, onSelect: noop, onGrant: noop, onReclaim: noop, onStop: noop, onControl: noop }));
    expect(free).toContain('Watch and type');
    expect(free).toMatch(/<button[^>]*disabled=""[^>]*>.*Reclaim input/);
    expect(free).toContain('A project role alone never shows anyone this terminal');
    const held = html(createElement(TerminalCard, { item: term({ owner: ME, mine: 'owner', holder: ADA, grants: [{ personId: ADA, access: 'input' }], offeredHere: true, deviceId: MY_DEV }), people, me: ME, thisDevice: MY_DEV, selected: false, onSelect: noop, onGrant: noop, onReclaim: noop, onStop: noop, onControl: noop }));
    expect(held).toContain('holds input');
    expect(held).not.toMatch(/disabled=""[^>]*title="Take input back/);
  });

  it('a viewer sees no grant controls; the device and holder are named; a disconnected watch says why', () => {
    const m = html(createElement(TerminalCard, { item: term({ holder: BOB, watch: { status: 'disconnected', reason: 'revoked' } }), people, me: ME, thisDevice: MY_DEV, selected: true, onSelect: noop, onGrant: noop, onReclaim: noop, onStop: noop, onControl: noop }));
    expect(m).not.toContain('Reclaim input');
    expect(m).not.toContain('Access for this person');
    expect(m).toContain('Bob');
    expect(m).toContain('Disconnected');
    expect(m).toContain('Its owner ended your access.');
    // once access ended, nothing more is offered on it
    expect(m).not.toContain('Take input control');
    const live = html(createElement(TerminalCard, { item: term({ holder: BOB, watch: { status: 'live', reason: null } }), people, me: ME, thisDevice: MY_DEV, selected: true, onSelect: noop, onGrant: noop, onReclaim: noop, onStop: noop, onControl: noop }));
    expect(live).toContain('Someone else holds input');
    expect(live).not.toContain('Take input control');
    for (const r of ['revoked', 'stopped', 'stopped-sharing', 'host-lost', 'not-allowed', 'unreachable']) expect(linkReasonWords(r)).not.toMatch(/^Ended/);
    expect(linkWords(null).label).toBe('Not open here');
  });

  it('each read of output repaints on a reset and adds otherwise, and keys go in pieces the route takes', () => {
    const screen = { log: [] as string[], reset() { this.log.push('reset'); }, write(d: string) { this.log.push(`w:${d}`); } };
    expect(applyOutput(screen, { watch: null, from: 0, offset: 5, reset: true, data: 'hello' })).toBe(5);
    expect(applyOutput(screen, { watch: null, from: 5, offset: 8, reset: false, data: 'abc' })).toBe(8);
    expect(applyOutput(screen, { watch: null, from: 8, offset: 8, reset: false, data: '' })).toBe(8);
    expect(screen.log).toEqual(['reset', 'w:hello', 'w:abc']);
    const big = 'x'.repeat(SHARE_LIMITS.inputChars * 2 + 3);
    expect(inputChunks(big).map((c) => c.length)).toEqual([SHARE_LIMITS.inputChars, SHARE_LIMITS.inputChars, 3]);
  });

  it('every change carries the token; watching, reading and typing use the routes 6B named', async () => {
    h.answers.push(reply({ watch: { status: 'connecting', reason: null } }), reply({ watch: null, from: 0, offset: 3, reset: false, data: 'abc' }), reply({ sent: true }), reply({ commandKey: 'k', durability: 'accepted', code: null }), reply({ commandKey: 'k', durability: 'sent', code: null, immediate: true }), reply({ commandKey: 'k', durability: 'sent', code: null, terminalId: TID }));
    await shareApi.watch(PROJECT, TID, true);
    await shareApi.output(PROJECT, TID, 12);
    await shareApi.input(PROJECT, TID, 'ls\r');
    await shareApi.grantTerminal(PROJECT, TID, ADA, 'read', 'grant-key-1');
    await shareApi.reclaim(PROJECT, TID, 'reclaim-key-1');
    await shareApi.offerTerminal(PROJECT, 'term-1', 'build watch', 'offer-key-12');
    const base = `/api/collab/projects/${PROJECT}/terminals`;
    expect(h.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${base}/${TID}/watch`, `GET ${base}/${TID}/output?after=12`, `POST ${base}/${TID}/input`, `POST ${base}/${TID}/grants`, `POST ${base}/${TID}/reclaim`, `POST ${base}`]);
    expect(h.calls.filter((c) => c.method === 'POST').every((c) => c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
    expect(h.calls[5]!.body).toEqual({ terminalId: 'term-1', label: 'build watch', requestKey: 'offer-key-12' });
  });

  it('offering needs a running session and a one-line name', () => {
    expect(html(createElement(OfferTerminalForm, { sessions: [], terminalId: '', label: '', onPick: noop, onLabel: noop }))).toContain('No terminal is running on this PC');
    expect(labelProblem('')).toBeTruthy();
    expect(labelProblem('two\nlines')).toBeTruthy();
    expect(labelProblem('x'.repeat(121))).toBeTruthy();
    expect(labelProblem('Build')).toBeNull();
  });
});

describe('previews', () => {
  it('a preview is interactive, acting on its owner\'s app, and nothing about it says read-only', () => {
    expect(previewSentence('Shop app', 'Ada')).toBe('Interactive preview of Shop app on Ada’s computer. What you do here acts on their app.');
    const viewer = html(createElement(PreviewCard, { item: prev(), people, me: ME, thisDevice: MY_DEV, open: false, onOpen: noop, onClose: noop, onGrant: noop, onStop: noop }));
    expect(viewer).toContain('acts on their app');
    expect(viewer).toContain('Open preview');
    expect(viewer).not.toMatch(/read-only|read only|view-only/i);
    expect(viewer).not.toContain('127.0.0.1');
    const owner = html(createElement(PreviewCard, { item: prev({ owner: ME, mine: 'owner', port: 5173, offeredHere: true, deviceId: MY_DEV, grants: [{ personId: ADA }] }), people, me: ME, thisDevice: MY_DEV, open: false, onOpen: noop, onClose: noop, onGrant: noop, onStop: noop }));
    expect(owner).toContain('127.0.0.1:5173');
    expect(owner).toContain('only you see this');
    expect(owner).toContain('Every preview is interactive');
    expect(owner).not.toMatch(/read-only|read only|view-only/i);
    expect(PREVIEW_DESKTOP_ONLY).toMatch(/desktop app/);
    expect(html(createElement(OfferPreviewForm, { port: '', label: '', onPort: noop, onLabel: noop }))).toContain('Nobody gets a general way into your network');
  });

  it('no file of the preview\'s screens calls it read-only', () => {
    const dir = path.resolve(__dirname, '..');
    for (const f of ['PreviewsTab.tsx', 'PreviewSurface.tsx', 'ShareViews.tsx', 'words.ts']) {
      const strings = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').match(/(['`])(?:\\.|(?!\1).)*\1/g) ?? [];
      expect(strings.filter((s) => /read-only|read only/i.test(s)), f).toEqual([]);
    }
  });

  it('a port is a number in range; opening asks the route for this PC\'s tunnel and grants carry the token', async () => {
    expect(portProblem('abc')).toBeTruthy();
    expect(portProblem('70000')).toBeTruthy();
    expect(portProblem('5173')).toBeNull();
    h.answers.push(reply({ port: 52011, url: 'http://127.0.0.1:52011/' }), reply({ commandKey: 'k', durability: 'accepted', code: null }), reply({ closed: true }));
    expect(await shareApi.openPreview(PROJECT, PID)).toEqual({ port: 52011, url: 'http://127.0.0.1:52011/' });
    await shareApi.grantPreview(PROJECT, PID, ADA, true, 'grant-key-2');
    await shareApi.closePreview(PROJECT, PID);
    const base = `/api/collab/projects/${PROJECT}/previews/${PID}`;
    expect(h.calls.map((c) => c.url)).toEqual([`${base}/open`, `${base}/grants`, `${base}/close`]);
    expect(h.calls[1]!.body).toEqual({ personId: ADA, interact: true, requestKey: 'grant-key-2' });
    expect(h.calls.every((c) => c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
  });
});
