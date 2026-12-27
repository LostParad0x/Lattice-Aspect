import fs from 'node:fs';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { panelType } from '../registry';
import { ConversationTabsView, type ConversationTabsViewProps } from '../ConversationTabs';
import { sectionAt, sectionsVisible, sideFits, sideInit, sidePointer, sideShown, sideStep, sideTitle, type SideModel, type SideState } from '../side-work';

/**
 * The side panel in its hosts (2026-12-01 review of slice 3: on screen it never opened). The cause: both hosts keep the
 * open or closed choice in their panel's parameters, and the registry's parsers dropped `side` and `sides`, so the choice
 * never took, and the tabs read only the host's copy. Every host that draws ConversationTabs is listed here; each is driven
 * the way the dock drives it (each write goes through the panel type's parser), with a plan arriving after a reading that
 * had none, and the tabs' markup is drawn from the result. The client tests have no DOM, so the tabs' view is drawn by
 * itself (ConversationTabsView, no hook) from the state the reducer (side-work.ts sideStep) holds.
 */
const src = path.resolve(__dirname, '..', '..');
const src2 = src;
const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');

/** Every file that draws <ConversationTabs, outside tests. */
function tabHosts(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(p); }
      else if (/\.tsx$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('<ConversationTabs ')) out.push(path.relative(src, p).replace(/\\/g, '/'));
    }
  };
  walk(src);
  return out.sort();
}

interface Host { file: string; type: string; params: Record<string, unknown>; write: (params: Record<string, unknown>, s: SideState) => Record<string, unknown>; side: (params: Record<string, unknown>) => SideState | undefined; code: string[] }
const ROOM = 'a'.repeat(32);
const HOSTS: Host[] = [
  { file: 'panels/ConversationPanel.tsx', type: 'conversation', params: { sessionKey: 'claude:abc' }, write: (_p, side) => ({ side }), side: (p) => p.side as SideState | undefined, code: ['setParams({ side })', 'side={params.side} onSide={onSide}'] },
  { file: 'panels/SharedConversationPanel.tsx', type: 'shared-conversation', params: { roomId: ROOM }, write: (p, side) => ({ sides: { ...(p.sides as object | undefined), [ROOM]: side } }), side: (p) => (p.sides as Record<string, SideState> | undefined)?.[ROOM], code: ['side={params.sides?.[roomId]} onSide={(side) => setParams({ sides: { ...params.sides, [roomId]: side } })}', 'side={side} onSide={onSide}'] },
];

/** The dock's setParams: the change merged in, then the whole through the panel type's parser, as a reopened panel reads it. */
const persist = (type: string, params: Record<string, unknown>, change: Record<string, unknown>) => panelType(type)!.parse({ ...params, ...change }) as Record<string, unknown>;

const view = (over: Partial<ConversationTabsViewProps>): ConversationTabsViewProps => ({
  tabs: [{ id: 'conversation', label: 'Conversation', icon: null }, { id: 'tasks', label: 'Tasks', icon: null, count: 2 }, { id: 'sources', label: 'Sources', icon: null, count: 3 }],
  tab: 'conversation', wide: true, sideOpen: false, section: 'tasks', sections: ['tasks', 'sources'], tasksBody: createElement('p', null, 'the plan'), sourcesBody: createElement('p', null, 'the files'),
  voiceOn: false, calling: false, sideId: 'side-1', onTab: () => undefined, onShow: () => undefined, onClose: () => undefined, onInView: () => undefined, onSeen: () => undefined, goto: 0, inView: 'tasks', unseen: [], children: createElement('div', { className: 'managed-conversation' }), ...over,
});
const draw = (m: SideModel, hostSide: SideState | undefined, wide: boolean, over: Partial<ConversationTabsViewProps> = {}) => renderToStaticMarkup(createElement(ConversationTabsView, view({ wide, sideOpen: sideShown(m, hostSide, wide), section: m.section, ...over })));

/** The view's host elements, without calling any component (the side panel's own hooks are not run). */
type El = { type: string; props: Record<string, unknown> };
function elements(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) { for (const n of node) elements(n as ReactNode, out); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  if (typeof el.type !== 'function' && typeof el.type !== 'object') elements(el.props.children, out);
  return out;
}
const text = (node: unknown): string => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(text).join('') : isValidElement(node) ? text((node.props as { children?: unknown }).children) : '');

const reading = (m: SideModel, plan: boolean | undefined, sources: number | undefined, extra: { wide?: boolean; stored?: SideState; typing?: boolean; planFresh?: boolean; at?: number } = {}) =>
  sideStep(m, { type: 'reading', now: { plan, sources, planFresh: extra.planFresh }, planSteps: 3, stored: extra.stored, wide: extra.wide ?? true, typing: extra.typing ?? false, at: extra.at ?? 1000 });

describe('every host of the conversation tabs supports the side panel', () => {
  it('the hosts are exactly these, and each passes its kept choice and a way to keep it', () => {
    expect(tabHosts()).toEqual(HOSTS.map((h) => h.file).sort());
    for (const h of HOSTS) for (const c of h.code) expect(read(h.file), h.file).toContain(c);
  });
  for (const h of HOSTS) {
    it(`${h.file}: a plan after a reading with none opens the side panel, the choice is kept through the panel's parser, and a reopened panel shows it`, () => {
      let params = persist(h.type, {}, h.params);
      let m = reading(sideInit(0), false, 0);
      expect(m.own).toBeUndefined();
      expect(draw(m, h.side(params), true)).not.toContain('class="sp-side"');
      m = reading(m, true, 0, { stored: h.side(params) });
      expect(m.own).toBe('open');
      // what the tabs draw now: the side panel beside the thread, which stays shown
      const html = draw(m, h.side(params), true);
      expect(html).toContain('class="fr-convo sp-wide sp-open"');
      expect(html).toContain('<aside class="sp-side"');
      expect(html).toContain('the plan');
      expect(html).toMatch(/<div class="fr-ctab-body" role="tabpanel"><div class="managed-conversation">/);
      // the host keeps it: written through the panel type's parser, as the dock writes and reads every parameter
      params = persist(h.type, params, h.write(params, m.own!));
      expect(h.side(params)).toBe('open');
      // reopened (a new mount, no choice of its own yet): the kept choice opens it
      expect(draw(sideInit(0), h.side(params), true)).toContain('<aside class="sp-side"');
      // and closed: kept closed, and the work's next news does not open it
      const closed = sideStep(m, { type: 'close' });
      params = persist(h.type, params, h.write(params, closed.own!));
      expect(h.side(params)).toBe('closed');
      expect(reading(sideInit(0), false, 0, { stored: 'closed' }).own).toBeUndefined();
      expect(draw(reading(reading(sideInit(0), false, 0, { stored: 'closed' }), true, 0, { stored: 'closed' }), 'closed', true)).not.toContain('class="sp-side"');
    });
  }
  for (const h of HOSTS) {
    it(`${h.file}: at a 1063px conversation (three panels on a 3440px screen) the side panel shows, and at 900px it does not`, () => {
      const params = persist(h.type, persist(h.type, {}, h.params), h.write(h.params, 'open'));
      const m = reading(reading(sideInit(0), false, 0, { wide: sideFits(1063) }), true, 0, { wide: sideFits(1063), stored: h.side(params) });
      expect(draw(m, h.side(params), sideFits(1063))).toContain('<aside class="sp-side"');
      expect(draw(m, h.side(params), sideFits(900))).not.toContain('sp-side');
      expect(draw(m, h.side(params), sideFits(900))).toContain('class="fr-convo"');
    });
  }
  it('drops what is not a choice', () => {
    expect(persist('conversation', {}, { sessionKey: 'claude:abc', side: 'wide' })).not.toHaveProperty('side');
    expect(persist('shared-conversation', {}, { roomId: ROOM, sides: { [ROOM]: 'nope', notaroom: 'open' } })).not.toHaveProperty('sides');
  });
});

describe('pressing Tasks', () => {
  it('in a wide panel opens the side panel at Tasks and keeps the thread shown', () => {
    let m = sideInit(0);
    const shown: string[] = [], tabbed: string[] = [];
    const props = view({ wide: true, sideOpen: sideShown(m, undefined, true), onShow: (s) => shown.push(s), onTab: (t) => tabbed.push(t) });
    const tasks = elements(ConversationTabsView(props)).find((e) => e.type === 'button' && e.props.role === 'tab' && text(e.props.children).startsWith('Tasks'))!;
    (tasks.props.onClick as () => void)();
    expect(shown).toEqual(['tasks']);
    expect(tabbed).toEqual([]);
    m = sideStep(m, { type: 'show', section: shown[0] as 'tasks' });
    const html = draw(m, undefined, true);
    expect(html).toContain('<aside class="sp-side"');
    expect(html).toContain('fr-ctab in-side on-side');
    expect(html).not.toContain('hidden=""');
  });
  it('in a narrow panel is the tab, as before', () => {
    const shown: string[] = [], tabbed: string[] = [];
    const props = view({ wide: false, onShow: (s) => shown.push(s), onTab: (t) => tabbed.push(t) });
    const tasks = elements(ConversationTabsView(props)).find((e) => e.type === 'button' && e.props.role === 'tab' && text(e.props.children).startsWith('Tasks'))!;
    (tasks.props.onClick as () => void)();
    expect(tabbed).toEqual(['tasks']);
    expect(shown).toEqual([]);
    expect(draw(sideStep(sideInit(0), { type: 'show', section: 'tasks' }), undefined, false)).not.toContain('sp-side');
  });
});

describe('the order things arrive in', () => {
  it('the feed before the plans, or the plans before the feed: a plan that comes after a reading with none still opens it', () => {
    let m = reading(sideInit(0), undefined, 0);
    m = reading(m, false, 0);
    expect(reading(m, true, 0).own).toBe('open');
    let n = reading(sideInit(0), false, undefined);
    n = reading(n, false, 4);
    expect(n.base).toEqual({ plan: false, sources: true });
    expect(reading(n, true, 4).own).toBe('open');
  });
  it('a first reading that already holds a plan recorded since the conversation was shown is new work', () => {
    expect(reading(sideInit(0), true, 0, { planFresh: true }).own).toBe('open');
    expect(reading(sideInit(0), true, 0, { planFresh: false }).own).toBeUndefined();
  });
  it('the pointer under the turn shows only where a side panel can show', () => {
    const m = reading(reading(sideInit(0), false, 0), true, 0, { at: 5 });
    expect(sidePointer(m, true)).toEqual({ section: 'tasks', at: 5, label: 'Plan in the side panel · 3 steps' });
    expect(sidePointer(m, false)).toBeUndefined();
    // typing: offered in the header, no pointer
    const typed = reading(reading(sideInit(0), false, 0), true, 0, { typing: true });
    expect(typed.offer).toEqual({ section: 'tasks', count: 3 });
    expect(sidePointer(typed, true)).toBeUndefined();
    expect(draw(typed, undefined, true, { offer: typed.offer })).toContain('class="fr-side-offer"');
  });
});

describe('the side panel’s title names what is in view, not the newest news (review, 2026-12-01)', () => {
  const title = (html: string) => /<span class="sp-title"[^>]*>([^<]*)<\/span>/.exec(html)?.[1];
  it('sources arriving after the plan neither retitle nor scroll the open panel: they mark Sources with the new dot', () => {
    let m = reading(reading(sideInit(0), false, 0), true, 0);
    expect(m.section).toBe('tasks');
    const goto = m.goto;
    m = reading(m, true, 4, { stored: 'open' });
    expect(m.section).toBe('tasks');
    expect(m.goto).toBe(goto);
    expect(m.unseen).toEqual(['sources']);
    expect(sidePointer(m, true)?.label).toBe('Sources in the side panel · 4 files');
    const html = draw(m, undefined, true, { goto: m.goto, inView: 'tasks', unseen: m.unseen });
    expect(title(html)).toBe('Tasks');
    expect(html).toMatch(/<h3 class="sp-section-title">Sources<span class="fr-count">3<\/span><i class="sp-new"/);
    expect(html).not.toMatch(/<h3 class="sp-section-title">Tasks<span class="fr-count">2<\/span><i/);
    // reached: the dot goes
    expect(sideStep(m, { type: 'seen', section: 'sources' }).unseen).toEqual([]);
  });
  it('the title is whatever section is at the top, even when the panel was opened at the other', () => {
    expect(title(draw(sideStep(sideInit(0), { type: 'show', section: 'sources' }), undefined, true, { section: 'sources', inView: 'tasks' }))).toBe('Tasks');
    expect(title(draw(sideStep(sideInit(0), { type: 'show', section: 'sources' }), undefined, true, { section: 'sources', inView: 'sources' }))).toBe('Sources');
  });
  it('reads the top section and the reached ones from the scroll position', () => {
    // tasks at 14px, sources at 420px, a 600px tall body
    expect(sectionAt([14, 420], 0)).toBe(0);
    expect(sectionAt([14, 420], 400)).toBe(1);
    expect(sectionsVisible([14, 420], 0, 600)).toEqual([0, 1]);
    expect(sectionsVisible([14, 900], 0, 600)).toEqual([0]);
    expect(sectionsVisible([14, 900], 400, 600)).toEqual([0, 1]);
  });
  it('Previous and Next step between the sections from the one in view and move the title with them', () => {
    const inView: string[] = [], seen: string[] = [];
    const props = view({ sideOpen: true, inView: 'tasks', unseen: ['sources'], onInView: (s) => inView.push(s), onSeen: (s) => seen.push(s) });
    const panel = elements(ConversationTabsView(props)).length; // the view draws the panel as a component (its hooks are not run here)
    expect(panel).toBeGreaterThan(0);
    const src = fs.readFileSync(path.join(src2, 'panels/ConversationTabs.tsx'), 'utf8');
    expect(src).toContain('const step = (d: -1 | 1) => { const next = sections[at + d]; if (next) { onInView(next); onSeen(next); scrollTo(next); } };');
    expect(src).toContain('const at = Math.max(0, sections.indexOf(inView));');
    expect(src).toContain('<span className="sp-title" aria-live="polite">{SECTION_TITLE[inView]}</span>');
    expect(inView).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe('the pointer opens the panel at its section (second real turn, 2026-12-01)', () => {
  const title = (html: string) => /<span class="sp-title"[^>]*>([^<]*)<\/span>/.exec(html)?.[1];
  const order = (html: string) => [...html.matchAll(/data-side-section="(\w+)"/g)].map((x) => x[1]);
  it('with no plan, Sources comes first and the no-plan note after it, quiet, and the header names Sources', () => {
    const m = sideStep(sideInit(0), { type: 'show', section: 'sources' });
    const html = draw(m, undefined, true, { sections: ['sources', 'tasks'], quiet: ['tasks'], section: 'sources', goto: m.goto, inView: 'sources', tasksBody: createElement('p', { className: 'fr-empty' }, 'It hasn’t written a plan in this conversation.') });
    expect(order(html)).toEqual(['sources', 'tasks']);
    expect(title(html)).toBe('Sources');
    expect(html).toContain('class="sp-section s-tasks is-quiet"');
    expect(html).toContain('class="sp-section s-sources"');
  });
  it('the header names the section asked for while the body scrolls to it, then whatever is at the top', () => {
    // Tasks at 14px, Sources at 300px; the body was sent to 296 and is still at 0: the header already says Sources
    expect(sideTitle({ tops: [14, 300], scrollTop: 0, maxTop: 900, asked: { at: 1, top: 296 } })).toEqual({ at: 1, settled: false });
    // arrived: settled, and the section at the top (Sources) names it
    expect(sideTitle({ tops: [14, 300], scrollTop: 296, maxTop: 900, asked: { at: 1, top: 296 } })).toEqual({ at: 1, settled: true });
    // a body that cannot go further (its last section too short) is settled where it stopped, and names what is at the top
    expect(sideTitle({ tops: [14, 300], scrollTop: 120, maxTop: 120, asked: { at: 1, top: 296 } })).toEqual({ at: 0, settled: true });
    // no ask: the section at the top
    expect(sideTitle({ tops: [14, 300], scrollTop: 0, maxTop: 900 })).toEqual({ at: 0, settled: true });
  });
  it('the last section is at least the body’s height, so any section can be brought to the top', () => {
    const css = fs.readFileSync(path.join(src2, 'panels/side-panel.css'), 'utf8');
    expect(css).toMatch(/\.sp-body > \.sp-section:last-child \{\s*min-height: 100%;\s*\}/);
    const tabs = fs.readFileSync(path.join(src2, 'panels/ConversationTabs.tsx'), 'utf8');
    expect(tabs).toContain('sideTitle({ tops: t, scrollTop: el.scrollTop, maxTop: el.scrollHeight - el.clientHeight, asked: asked.current })');
    expect(tabs).toContain('sections={sideSections(sourcesOn, tasksEmpty)}');
  });
  it('the side panel draws Sources under one heading with its count: the cards’ own count line only in the tab', () => {
    const html = draw(sideStep(sideInit(0), { type: 'show', section: 'sources' }), undefined, true, { sourcesBody: createElement('p', null, 'with its count line'), sourcesSide: createElement('p', null, 'cards only') });
    expect(html).toContain('cards only');
    expect(html).not.toContain('with its count line');
    expect(html.match(/<h3 class="sp-section-title">Sources/g)).toHaveLength(1);
    const tabs = fs.readFileSync(path.join(src2, 'panels/ConversationTabs.tsx'), 'utf8');
    expect(tabs).toContain('<SourceCards sources={sources} heading={!inSide} />');
    expect(fs.readFileSync(path.join(src2, 'panels/WorkSide.tsx'), 'utf8')).toMatch(/\{heading \? \(\s*<div className="sp-count-line"/);
  });
});
