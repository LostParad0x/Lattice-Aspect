import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { readTicks, RecipientTicks, sendTargets, sendWords, tickEveryone, tickOnly, toggleTick, type RecipientTicksProps, type TickPerson, type Ticks } from '../RecipientTicks';

// Tick boxes in place of @ (the owner, 2026-11-13): the composer's choice of who a message goes to, drawn from props.
const team: TickPerson[] = [
  { id: 'p1', handle: 'builder', name: 'Orion', role: 'Builder', slot: 0 },
  { id: 'p2', handle: 'reviewer', name: 'Kepler', role: 'Reviewer', slot: 1 },
  { id: 'p3', handle: 'tester', name: 'Vega', role: 'Tester', slot: 2 },
  { id: 'p4', handle: 'writer', name: 'Lyra', role: 'Writer', slot: 3 },
];
const open = { open: true, defaults: ['p1'] }, addressed = { open: false, defaults: ['p1'] };
const aura = { id: 'aura', name: 'Aura', platform: 'ChatGPT' };
const noop = () => undefined;
const render = (p: Partial<RecipientTicksProps> & Pick<RecipientTicksProps, 'people' | 'read'>) => renderToStaticMarkup(createElement(RecipientTicks, { onToggle: noop, onEveryone: noop, onOrchestrator: noop, ...p }));

/** What the panel sent before this change with nothing chosen in the recipients menu (SharedConversationPanel, 27bc886). */
const unchosenBefore = (floorOpen: boolean, defaults: string[], people: TickPerson[]) => (floorOpen ? {} : { recipients: defaults.filter(id => people.some(p => p.id === id)) });

describe('tick boxes in place of @ (2026-11-13)', () => {
  it('every agent starts ticked, and a send with all of them ticked is the send with nothing chosen: no recipients on an open floor', () => {
    const read = readTicks(team, {}, open);
    expect(read).toMatchObject({ ticked: ['p1', 'p2', 'p3', 'p4'], everyone: true, nobody: false, orchestrator: false });
    expect(sendTargets(read, true)).toEqual(unchosenBefore(true, ['p1'], team));
    expect(sendTargets(read, true)).toEqual({});
    expect(sendWords(read, team, true).placeholder).toBe('Message everyone here…');
    expect(sendWords(read, team, true).note).toBeUndefined(); // the bar says "open floor: each decides whether to reply"
    expect(sendWords(read, team, true).send).toBe('Send to everyone here (Enter): each decides whether to reply');
  });

  it("on an addressed floor the room's default recipients start ticked, and the send is the one it made with nothing chosen", () => {
    const read = readTicks(team, {}, addressed);
    expect(read.ticked).toEqual(['p1']);
    expect(sendTargets(read, false)).toEqual(unchosenBefore(false, ['p1'], team));
    // ticking everyone there addresses every agent, as choosing each in the menu did
    expect(sendTargets(readTicks(team, tickEveryone({}, team, true), addressed), false)).toEqual({ recipients: ['p1', 'p2', 'p3', 'p4'] });
  });

  it('unticking narrows the send to the ticked agents, in roster order; ticking everyone again is the same as never unticking', () => {
    let ticks: Ticks = {};
    ticks = toggleTick(ticks, readTicks(team, ticks, open), 'p2');
    ticks = toggleTick(ticks, readTicks(team, ticks, open), 'p4');
    const narrowed = readTicks(team, ticks, open);
    expect(narrowed).toMatchObject({ ticked: ['p1', 'p3'], everyone: false });
    expect(sendTargets(narrowed, true)).toEqual({ recipients: ['p1', 'p3'] });
    expect(sendWords(narrowed, team, true)).toMatchObject({ send: 'Send to Orion and Vega (Enter)', placeholder: 'Message Orion and Vega…' });
    // ticking one back adds it in its roster place, not at the end
    ticks = toggleTick(ticks, narrowed, 'p2');
    expect(sendTargets(readTicks(team, ticks, open), true)).toEqual({ recipients: ['p1', 'p2', 'p3'] });
    // the one control: everyone again is exactly the untouched send
    const again = readTicks(team, tickEveryone(ticks, team, true), open);
    expect(again.everyone).toBe(true);
    expect(sendTargets(again, true)).toEqual(sendTargets(readTicks(team, {}, open), true));
  });

  it('with nobody ticked there is nothing to send, and the composer says why', () => {
    const none = readTicks(team, tickEveryone({}, team, false), open);
    expect(none).toMatchObject({ ticked: [], everyone: false, nobody: true });
    const words = sendWords(none, team, true);
    expect(words.send).toBe('Tick at least one agent to send this message');
    expect(words.note).toBe('Tick at least one to send');
    const html = render({ people: team, read: none, note: words.note });
    expect(html).toContain('class="room-ticks-note none" role="status">Tick at least one to send');
    expect(html).not.toMatch(/<input[^>]*checked=""/);
  });

  it('an agent that joins is ticked; one that is paused drops out, cannot be ticked and says why; one that leaves is gone', () => {
    const ticks = toggleTick({}, readTicks(team, {}, open), 'p2');
    const joined = [...team, { id: 'p5', handle: 'scout', name: 'Rigel', role: 'Researcher', slot: 4 }];
    expect(readTicks(joined, ticks, open).ticked).toEqual(['p1', 'p3', 'p4', 'p5']);
    const paused = team.map(p => p.id === 'p3' ? { ...p, paused: true } : p);
    const read = readTicks(paused, {}, open);
    expect(read).toMatchObject({ tickable: ['p1', 'p2', 'p4'], ticked: ['p1', 'p2', 'p4'], everyone: true });
    // everyone unpaused is everyone: still no recipients on an open floor (the server leaves out the paused one too)
    expect(sendTargets(read, true)).toEqual({});
    const html = render({ people: paused, read });
    expect(html).toMatch(/<label class="room-tick off" title="Vega is paused and receives nothing until it is resumed in the team&#x27;s roster\.">/);
    expect(html).toMatch(/<input type="checkbox" disabled="" aria-label="Send to @tester, Tester \(paused\)"\/>/);
    const left = team.filter(p => p.id !== 'p2');
    expect(readTicks(left, ticks, open)).toMatchObject({ ticked: ['p1', 'p3', 'p4'], everyone: true });
  });

  it("the external Orchestrator has its own box with its note: it starts ticked and goes with Everyone, and it is named on the send while ticked", () => {
    const read = readTicks(team, {}, { ...open, external: 'aura' });
    expect(read).toMatchObject({ orchestrator: true, everyone: true, all: true });
    // the default send: everyone on the open floor, and Aura named
    expect(sendTargets(read, true, 'aura')).toEqual({ externalMentions: ['aura'] });
    // unticked alone, she is left out and the agents stay; the Everyone box then shows some, not all
    const without = readTicks(team, { orchestrator: false }, { ...open, external: 'aura' });
    expect(without).toMatchObject({ orchestrator: false, everyone: true, all: false });
    expect(sendTargets(without, true, 'aura')).toEqual({});
    const html = render({ people: team, read, orchestrator: aura });
    expect(html).toContain('title="Aura leads this team (ChatGPT, through the MCP gateway). Aura is notified only while a matching message subscription is active."');
    expect(html).toContain('aria-label="Send to @aura, Orchestrator (ChatGPT, via MCP)"');
    expect(html).toContain('Orchestrator · via MCP');
    const withAura = readTicks(team, { orchestrator: true }, { ...open, external: 'aura' });
    expect(sendTargets(withAura, true, 'aura')).toEqual({ externalMentions: ['aura'] });
    expect(sendWords(withAura, team, true, aura).send).toBe('Send to everyone here and Aura (Enter): each decides whether to reply');
    // Aura alone: no agent, so no open-floor fan-out; the message is posted with Aura named, as a leading @aura did
    const auraOnly = readTicks(team, { ...tickEveryone({}, team, false), orchestrator: true }, { ...open, external: 'aura' });
    expect(auraOnly.nobody).toBe(false);
    expect(sendTargets(auraOnly, true, 'aura')).toEqual({ recipients: [], externalMentions: ['aura'] });
    expect(sendWords(auraOnly, team, true, aura).send).toBe('Send to Aura (Enter)');
    // the one control for everyone takes Aura with it, both ways
    expect(tickEveryone({}, team, false).orchestrator).toBe(false);
    expect(readTicks(team, tickEveryone({}, team, false), { ...open, external: 'aura' }).nobody).toBe(true);
    expect(readTicks(team, tickEveryone({ orchestrator: false, unticked: ['p1'] }, team, true), { ...open, external: 'aura' })).toMatchObject({ all: true, orchestrator: true, unticked: [] });
    // no box, and nothing named, where the team has no such Orchestrator
    expect(render({ people: team, read })).not.toContain('Orchestrator');
    expect(sendTargets(readTicks(team, { orchestrator: true }, open), true, undefined)).toEqual({});
  });

  it('a request for one teammate (Request changes) ticks it alone; a handle not here, or paused, changes nothing', () => {
    expect(sendTargets(readTicks(team, tickOnly(team, 'reviewer')!, open), true)).toEqual({ recipients: ['p2'] });
    expect(tickOnly(team, 'nobody')).toBeUndefined();
    expect(tickOnly(team.map(p => p.handle === 'reviewer' ? { ...p, paused: true } : p), 'reviewer')).toBeUndefined();
  });

  it('keyboard and screen reader: native checkboxes in a labelled group, each "Send to @handle, role", with its mark, name and role', () => {
    const read = readTicks(team, toggleTick({}, readTicks(team, {}, open), 'p2'), open);
    const html = render({ people: team, read });
    expect(html).toContain('<div class="room-ticks" role="group" aria-label="Send to">');
    expect(html).toContain('aria-label="Send to every agent here"');
    for (const p of team) expect(html, p.handle).toContain(`aria-label="Send to @${p.handle}, ${p.role}"`);
    // native inputs: Tab reaches each and Space toggles it; Kepler is unticked, the rest ticked, in roster order
    expect(html.match(/<input type="checkbox"/g)).toHaveLength(5);
    expect(/<input type="checkbox" checked="" aria-label="Send to @reviewer/.test(html)).toBe(false);
    expect(html.indexOf('Orion')).toBeLessThan(html.indexOf('Kepler'));
    expect(html.indexOf('Kepler')).toBeLessThan(html.indexOf('Vega'));
    expect(html).toContain('<span class="room-tick-name">Orion</span><span class="room-tick-role">Builder</span>');
    expect(html.match(/class="agent-mark/g)).toHaveLength(4);
    // a shared room without roles: the box shows the name alone; the label still says "Participant"
    const room = readTicks([{ id: 'claude', handle: 'claude', name: 'Claude', slot: 0 }], {}, open);
    expect(render({ people: [{ id: 'claude', handle: 'claude', name: 'Claude', slot: 0 }], read: room })).toContain('aria-label="Send to @claude, Participant"');
  });

  it('the composer sends the text as written and no longer tells the owner to type @ (the menu, Insert @ and the parsing are gone)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../panels/SharedConversationPanel.tsx'), 'utf8');
    expect(src).toContain('literal: true as const, ...sendTargets(ticked, open, externalId)');
    expect(src).not.toMatch(/parseRecipients|room-to-pick|room-at|Insert @|Your @mention|No one here is called|or @all|start with \$\{|start a message with/);
    expect(src).toContain('<RecipientTicks people={people} read={ticked}');
    // Enter in the message box still sends
    expect(src).toContain("if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }");
  });
});
