import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WritebackStatus } from '@shared/types';
import { WRITEBACK_ABOUT, WRITEBACK_CONFIRM, WritebackView, mayChoose, writebackLine } from '../WritebackSetting';
import { trustApi } from '../api';

/** Settings, "Changes to your notes" (2026-11-10): the two choices as drawn, the line under them, what the confirmation says, and the owner's route. */

const draw = (status?: WritebackStatus, over: { busy?: boolean; error?: string } = {}) => renderToStaticMarkup(createElement(WritebackView, { status, onChoose: () => undefined, ...over }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the switch as drawn', () => {
  it('waits for approval by default, with both choices and the line in force', () => {
    const html = draw({ mode: 'ask' });
    // a row of Settings › Notes and memory since the two panes (2026-11-12), with the section's paragraph as its detail
    expect(html).toContain('<b>Changes to your notes</b>');
    expect(html).toContain(WRITEBACK_ABOUT.replace(/>/g, '&gt;'));
    expect(html).toContain('aria-label="Changes your agents propose to your notes"');
    expect(html).toMatch(/<button aria-pressed="true"[^>]*>Wait for my approval<\/button><button aria-pressed="false"[^>]*>Apply at once<\/button>/);
    expect(html).toContain('Active: each change your agents suggest waits for your approval in Memory &gt; Review.');
    // the existing Settings classes only
    expect(html).toContain('class="seg"');
    expect(html).not.toMatch(/style=/);
  });

  it('says what is in force once it is on, and since when', () => {
    const html = draw({ mode: 'apply', setAt: '2026-11-10T12:00:00.000Z', setBy: { kind: 'user' } });
    expect(html).toMatch(/<button aria-pressed="false"[^>]*>Wait for my approval<\/button><button aria-pressed="true"[^>]*>Apply at once<\/button>/);
    expect(writebackLine({ mode: 'apply', setAt: '2026-11-10T12:00:00.000Z' })).toMatch(/^Active since .+: your agents’ changes go straight into any note in your notes folder, each keeping the version it replaced\. The folders ticked in Note editing don’t limit them, and neither does what you apply by hand\. Undo one in Memory > Review as long as its note hasn’t changed since\.$/);
  });

  it('after a turn-off that could not be saved, "Wait for my approval" can be chosen again, and a file set aside is said', () => {
    const unsaved = { mode: 'ask' as const, unsaved: 'Each change waits for your approval for now, but that could not be saved. Choose it again once the data folder can be written.' };
    expect(mayChoose(unsaved, 'ask')).toBe(true);
    expect(mayChoose(unsaved, 'apply')).toBe(true);
    expect(mayChoose({ mode: 'ask' }, 'ask')).toBe(false);
    expect(mayChoose({ mode: 'apply' }, 'apply')).toBe(false);
    expect(mayChoose({ mode: 'ask' }, 'apply')).toBe(true);
    expect(mayChoose(undefined, 'ask')).toBe(false);
    const html = draw(unsaved);
    expect(html).toContain(unsaved.unsaved);
    expect(html).not.toContain('disabled=""');
    expect(draw({ mode: 'ask', recovery: 'The choice for your agents\' changes could not be read (bad JSON), so each change waits for your approval. It was set aside as writeback.json.unreadable-x.' })).toMatch(/sw-banner warn">The choice for your agents&#x27; changes could not be read/);
  });

  it('is locked while reading, while busy, and while the file is a newer build\'s, which it says', () => {
    expect(draw(undefined)).toContain('Checking…');
    expect(draw(undefined).match(/disabled=""/g)).toHaveLength(2);
    expect(draw({ mode: 'ask' }, { busy: true }).match(/disabled=""/g)).toHaveLength(2);
    const newer = draw({ mode: 'ask', unavailable: 'The choice for your agents\' changes was saved by a newer Lattice Aspect (schema 2).' });
    expect(newer).toContain('sw-banner warn');
    expect(newer.match(/disabled=""/g)).toHaveLength(2);
    expect(draw({ mode: 'ask' }, { error: 'The service did not answer.' })).toContain('The service did not answer.');
  });

  it('the confirmation says truthfully what "Apply at once" does and does not do', () => {
    expect(WRITEBACK_CONFIRM).toContain('Every agent that can suggest changes (the ones you allowed in “Your agents”) then changes your notes without asking.');
    expect(WRITEBACK_CONFIRM).toContain('A change can go to any note in your notes folder: the folders ticked in Note editing don’t limit it, and neither does what you apply by hand while this is on.');
    expect(WRITEBACK_CONFIRM).toContain('Each change keeps the version it replaced and can be undone from Memory > Review as long as the note hasn’t changed since.');
    expect(WRITEBACK_CONFIRM).toContain('The app’s own tools never let an agent write a file directly');
    // and it does not pretend a Trusted agent waits for it (the owner, 2026-11-10: direct writes, listed with an Undo)
    expect(WRITEBACK_CONFIRM).toContain('An agent set to Trusted (in Standard Local in any role, because Trusted gives every tool there, or in Project Restricted in a role that edits) changes notes directly anyway, whatever this is set to. Each change made during its reply is listed in Memory > Review with an Undo.');
  });
});

describe('the route', () => {
  it('reads the choice plainly and sets it with this start\'s approval token', async () => {
    const calls: Array<{ url: string; method: string; approval: string | null; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), method: init?.method ?? 'GET', approval: headers.get('x-agentic-os-approval'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url).endsWith('/api/page/approval')) return new Response(JSON.stringify({ token: 'tok-1' }), { status: 200 });
      return new Response(JSON.stringify({ mode: 'apply' }), { status: 200 });
    }));
    await trustApi.writeback();
    await trustApi.setWriteback('apply');
    expect(calls.filter((c) => c.url.includes('/writeback'))).toEqual([
      { url: '/api/trust/writeback', method: 'GET', approval: null, body: undefined },
      { url: '/api/trust/writeback', method: 'POST', approval: 'tok-1', body: { mode: 'apply' } },
    ]);
  });
});
