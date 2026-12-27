import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import type * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAction, ManagedEvent, ManagedSession } from '@shared/unified';
import { ManagedConversation } from '../ManagedConversation';
import { useManaged, type LiveSnapshot } from '../managed-api';
import type * as ManagedApi from '../managed-api';

vi.mock('../../workspaces/dock', () => ({ dock: {} }));
vi.mock('../managed-api', async (load) => ({ ...await load<typeof ManagedApi>(), useManaged: vi.fn() }));
vi.mock('react', async (load) => {
  const react = await load<typeof React>();
  return { ...react, useSyncExternalStore: <T,>(subscribe: (listener: () => void) => () => void, get: () => T, server = get) => react.useSyncExternalStore(subscribe, get, server) };
});

/**
 * The person's answer to a question in the transcript (2026-11-25, docs/COMPONENTS.md): their row says what they chose, in
 * plain words, one quiet line says it answers the agent's question, and the exact text sent stays behind "Exact text sent".
 * And the step card names the app's own show_question plainly. Drawn on the server, as the preflight view's test does.
 */
const at = '2026-11-25T00:00:00.000Z';
const session: ManagedSession = {
  id: 'session', key: 'claude:session', version: 1, provider: 'claude', title: 'Fixture', cwd: 'fixture', createdBy: 'user', kind: 'managed',
  binding: { executor: 'owned-process', writer: 'os', generation: 'generation' },
  config: { model: 'fixture', policy: 'workspace', trustRuntime: false }, configVersion: 1,
  connection: 'connecting', execution: 'idle', outcome: 'unreviewed', createdAt: at, updatedAt: at,
} as ManagedSession;
const exact = 'Answer to your question "Which cache should the session lookups use?": Move it to Redis; also log misses\n[question 0b5e7f1c answered: options 2, other]';
const action: ManagedAction = { id: 'reply', key: 'component:x:answer', digest: '', sessionId: session.id, kind: 'send', delivery: 'acknowledged', generation: 'generation', createdAt: at, updatedAt: at, text: exact };
const user: ManagedEvent = { seq: 1, id: 'u', sessionId: session.id, actionId: action.id, generation: 'g', kind: 'user', observedAt: at, text: exact, detail: { provenance: 'user', reply: { componentId: '0b5e7f1c-1111-4222-8333-444455556666', interactionId: 'press1234', reply: 'answer', value: { choices: [1], other: 'also log misses' }, labels: ['Move it to Redis'] } } };
const plain: ManagedEvent = { ...user, id: 'p', seq: 2, actionId: 'other', text: 'Just a message', detail: { provenance: 'user' } };
const tools = (name: string): ManagedEvent[] => [
  { seq: 3, id: 't1', sessionId: session.id, actionId: 'a', generation: 'g', kind: 'tool', observedAt: at, text: name, itemId: 'c1', detail: { phase: 'proposed', name } },
  { seq: 4, id: 't2', sessionId: session.id, actionId: 'a', generation: 'g', kind: 'tool', observedAt: at, text: 'Read', itemId: 'c2', detail: { phase: 'proposed', name: 'Read' } },
];

function render(events: ManagedEvent[]) {
  vi.mocked(useManaged).mockReturnValue({ data: { session, actions: [action], requests: [], events, cursor: events.length, reset: false, hasMore: false } as LiveSnapshot });
  return renderToStaticMarkup(createElement(ManagedConversation, { id: session.id }));
}
beforeEach(() => { vi.stubGlobal('document', { documentElement: { hasAttribute: () => true } }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('the person’s answer in the transcript', () => {
  it('shows the chosen labels and their own words, and a quiet line naming the agent', () => {
    const row = render([user]).match(/<article class="managed-message user tp-you">[\s\S]*?<\/article>/)?.[0] ?? '';
    expect(row).toContain('<div class="managed-message-text">Move it to Redis<br/><span class="managed-reply-own">also log misses</span></div>');
    expect(row).toContain('Answers Claude’s question');
    // the quiet line does not repeat the labels
    expect(row).not.toMatch(/Answers Claude’s question[^<]*Redis/);
    // the text the agent received, with its structured tail, stays in the record and out of the chat (the owner, 2026-12-23)
    expect(row).not.toContain('Exact text sent');
    expect(row).not.toContain('[question 0b5e7f1c');
  });
  it('leaves a message that answers nothing as it was', () => {
    const row = render([plain]).match(/<article class="managed-message user tp-you">[\s\S]*?<\/article>/)?.[0] ?? '';
    expect(row).toContain('<div class="managed-message-text">Just a message</div>');
    expect(row).not.toContain('Exact text sent');
    expect(row).not.toContain('managed-reply-note');
  });
});

describe('the turn’s head (2026-11-30, TurnParts.tsx)', () => {
  it('names the agent once at the start of its turn; its text below keeps its time and controls, not its name again', () => {
    const reply: ManagedEvent = { seq: 5, id: 'r', sessionId: session.id, actionId: 'a', generation: 'g', kind: 'text', observedAt: at, text: 'Looking now.' };
    const html = render([plain, reply, ...tools('Read')]);
    expect(html.match(/class="tp-agent"/g)).toHaveLength(1);
    expect(html).toMatch(/<b class="tp-name">Claude<\/b><\/span>/);
    expect(html).not.toContain('tp-sub');
    // idle: no state on the head
    expect(html).not.toContain('tp-pill');
    // the turn's time once, at the head's right
    expect(html).toMatch(/<time class="tp-head-time" dateTime="2026-11-25T00:00:00.000Z">[^<]+<\/time>/);
    // the reply's own time and controls float at its top right, not as a line in the flow
    const text = html.match(/<article class="managed-message text">[\s\S]*?<\/article>/)?.[0] ?? '';
    expect(text).toMatch(/<div class="managed-message-meta tp-row-tools"><time>[^<]+<\/time>/);
    expect(text).toContain('aria-label="Copy');
    expect(text).not.toMatch(/managed-message-meta[^"]*">Claude/);
    // the person's row keeps its meta line as it was
    expect(html).toMatch(/<article class="managed-message user tp-you"><div class="managed-message-meta">You/);
    // the composer is one card with the model label and the round send key
    expect(html).toContain('class="ag-composer ag-simple managed-composer tp-composer"');
    expect(html).toMatch(/class="tp-tuning"[^>]*><span class="tp-tuning-words">fixture/);
    expect(html).toMatch(/class="btn primary sm tp-send" aria-label="Send message"/);
  });
});

describe('the fold’s rows', () => {
  const label = (name: string) => `<b class="tp-label">${name}</b>`;
  it('names the app’s own show_question plainly, by its exact names only (steps.ts), and every other tool as it was', () => {
    for (const name of ['mcp__agentic_os__show_question', 'show_question', 'mcp__agentic_os_tools__show_question', 'agentic_os_show_question']) {
      const html = render(tools(name));
      expect(html).toContain(label('Asked a question'));
      expect(html).not.toContain(label(name));
      expect(html).toContain(label('Read'));
    }
    // a name that only looks like the app's (another separator, a user's own server) keeps its own name, in words since
    // 2026-12-01 (work.ts: a snake_case name in words, an MCP tool as "<server> · <tool>"), never "Asked a question"
    expect(render(tools('my_show_question'))).toContain(label('My show question'));
    expect(render(tools('agentic_os.show_question'))).toContain(label('agentic_os.show_question'));
    expect(render(tools('mcp__my_server__show_question'))).toContain(label('My server · show question'));
    for (const name of ['my_show_question', 'agentic_os.show_question', 'mcp__my_server__show_question']) expect(render(tools(name))).not.toContain(label('Asked a question'));
  });
  it('lays the thread out as a reading column with the composer floating in a dock at its foot', () => {
    const html = render([plain, ...tools('Read')]);
    expect(html).toMatch(/<div class="tp-thread"[^>]*><div class="managed-transcript tp-transcript"[^>]*><div class="tp-column">/);
    expect(html).toMatch(/<div class="tp-fade" aria-hidden="true"><\/div><div class="tp-dock"><div class="tp-dock-notes">/);
    expect(html.indexOf('tp-dock-notes')).toBeLessThan(html.indexOf('class="ag-composer ag-simple managed-composer tp-composer"'));
  });
  // slice 2 review (2026-12-01, measured on a stand-in): the transcript's bottom room the dock's height had never reached the
  // page since slice 1. The thread carried --tp-dock-h and turn.css read it, but the Build workspace's padding for the managed
  // transcript (ide-panels.css, 0,4,1) outweighed turn.css's rule (0,4,0), so the computed padding-bottom was 16px and the
  // last row (the waiting request's decisions) rested under the composer. This checks the chain whole: the element that
  // carries the measured height, the property the rule reads, that the rule's selector reaches the transcript in this
  // markup, and that no other padding rule for the transcript in any stylesheet outweighs it.
  it('gives the transcript a bottom room the dock’s measured height plus 16px, and no stylesheet outweighs it', () => {
    const html = render([plain, ...tools('Read')]);
    const prop = /<div class="tp-thread" style="(--[a-z-]+):0px"><div class="managed-transcript tp-transcript"/.exec(html)?.[1];
    expect(prop).toBe('--tp-dock-h');
    const src = path.resolve(__dirname, '..', '..');
    const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
    const turn = strip(fs.readFileSync(path.join(src, 'agents', 'turn.css'), 'utf8'));
    const ours = [...turn.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => /(^|;)\s*padding-bottom:\s*calc\(\(var\(--tp-dock-h, 0px\) \+ 16px\) \/ var\(--reading-scale, 1\)\)/.test(m[2]!));
    expect(ours, 'turn.css sets the bottom room').toBeTruthy();
    const selector = ours![1]!.trim();
    expect(ours![2]).toContain(`var(${prop}`);
    // the rule reaches the transcript in this markup: a direct child of the element carrying the property
    expect(selector).toMatch(/\.tp-thread > \.managed-transcript\.tp-transcript$/);
    const mine = specificity(selector);
    // every other rule in the client's stylesheets that sets the transcript's padding (a room's stream excepted)
    const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? (d.name === 'node_modules' ? [] : files(path.join(dir, d.name))) : d.name.endsWith('.css') ? [path.join(dir, d.name)] : []));
    const rivals: Array<{ file: string; selector: string; weight: number[] }> = [];
    for (const file of files(src)) {
      for (const m of strip(fs.readFileSync(file, 'utf8')).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/(^|;)\s*padding(-bottom)?\s*:/.test(m[2]!)) continue;
        for (const one of m[1]!.split(/,(?![^(]*\))/).map((s) => s.trim())) {
          if (one === selector || !/\.managed-transcript(?![-\w])/.test(one.split(/[\s>+~]+/).pop() ?? '') || /\.room-stream|\.shared-room(?![^(]*\))/.test(one.replace(/:not\([^)]*\)/g, ''))) continue;
          rivals.push({ file: path.relative(src, file), selector: one, weight: specificity(one) });
        }
      }
    }
    expect(rivals.length, 'the Build workspace pads the transcript too').toBeGreaterThan(0);
    for (const r of rivals) expect(compare(mine, r.weight), `${r.file}: ${r.selector}`).toBeGreaterThan(0);
  });
});

/** A selector's specificity [ids, classes/attributes/pseudo-classes, elements]; :is, :not and :has count their heaviest
 * argument, :where nothing (enough for this repository's stylesheets). */
function specificity(selector: string): number[] {
  let s = selector, ids = 0, cls = 0, els = 0;
  const heaviest = (args: string) => args.split(/,(?![^(]*\))/).map((a) => specificity(a.trim())).reduce((a, b) => (compare(a, b) >= 0 ? a : b), [0, 0, 0]);
  for (;;) {
    const m = /:(is|not|has|where)\(/.exec(s);
    if (!m) break;
    let depth = 1, i = m.index + m[0].length;
    for (; i < s.length && depth; i++) depth += s[i] === '(' ? 1 : s[i] === ')' ? -1 : 0;
    if (m[1] !== 'where') { const w = heaviest(s.slice(m.index + m[0].length, i - 1)); ids += w[0]!; cls += w[1]!; els += w[2]!; }
    s = `${s.slice(0, m.index)} ${s.slice(i)}`;
  }
  s = s.replace(/\[[^\]]*\]/g, () => { cls++; return ' '; });
  ids += (s.match(/#[\w-]+/g) ?? []).length;
  cls += (s.match(/\.[\w-]+/g) ?? []).length + (s.match(/:(?!:)[\w-]+/g) ?? []).length;
  els += (s.match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length + (s.match(/::[\w-]+/g) ?? []).length;
  return [ids, cls, els];
}
const compare = (a: number[], b: number[]) => (a[0]! - b[0]!) || (a[1]! - b[1]!) || (a[2]! - b[2]!);
