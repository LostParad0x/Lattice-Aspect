import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentView } from '@shared/components';
import { AppActionCard } from '../components/AppActionCard';

vi.mock('../managed-api', () => ({ managedApi: { actComponent: vi.fn(), component: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The app action card's face (slice 2, 2026-12-01: Beautiful UI's RecommendationCard anatomy, docs/UI-STANDARD.md
 * "Decisions and questions"): a heading asking it, the action's own sentence with its target as an entity chip, what it
 * would write whole in a recessed block, no meter (it holds no judgement), and Approve and Decline at the foot.
 */
const T0 = '2026-12-01T10:00:00.000Z';
const view = (body: Record<string, unknown>, interactions: unknown[] = []): ComponentView => ({ schema: 1, id: '7a1b2c3d-1111-4222-8333-000000000001', type: 'app-action', v: 1, rev: 1, sessionId: 's1', origin: { kind: 'service', source: 'lattice' }, state: 'open', createdAt: T0, updatedAt: T0, body, sources: {}, refs: [], interactions, text: 'x', speech: 'x', drawable: true } as ComponentView);
const draw = (v: ComponentView, blocked?: string) => renderToStaticMarkup(createElement(AppActionCard, { view: v as Extract<ComponentView, { drawable: true }>, sessionId: 's1', agentName: 'Claude', onView: () => undefined, onPutBackText: () => undefined, ...(blocked ? { blocked } : {}) }));
const note = { operation: 'append_note', targetId: 'note-42', targetName: 'Release notes', value: 'Line one\nLine two', fingerprint: 'f'.repeat(64) };

describe('the app action card', () => {
  it('AOS-113 offers a private one-time receipt for arming a webhook only', () => {
    const operation = 'change_watcher_sources';
    const arm = { ...note, operation, value: '', watcher: { operation, outside: { source: 'webhook', action: 'arm', roles: ['Verifier'] } } };
    const html = draw(view(arm));
    expect(html).toContain('Copy webhook secret');
    expect(html).toContain('Hide webhook secret');
    expect(html).toContain('hidden=""');
    expect(draw(view(note))).not.toContain('Copy webhook secret');
    expect(draw(view({ ...arm, watcher: { operation, outside: { source: 'webhook', action: 'stop' } } }))).not.toContain('Copy webhook secret');
  });
  it('asks it as the heading, names the target as a chip inside the action’s own sentence, and shows the exact value whole', () => {
    const html = draw(view(note));
    expect(html).toContain('<p class="dq-title">Approve this app action?</p>');
    expect(html).toContain('<p class="dq-line">Add this text to the end of <span class="ui-entity"><span class="ui-entity-disc" aria-hidden="true">R</span><span class="ui-entity-name">Release notes</span></span></p>');
    expect(html).toContain('Proposed by Claude · Target ID · note-42');
    expect(html).toContain('<pre class="rq-detail aa-value">Line one\nLine two</pre>');
    expect(html).not.toContain('ui-meter');
  });
  it('keeps Approve as the primary beside Decline at the foot, and none once it is acted on', () => {
    const html = draw(view(note));
    expect(html).toMatch(/<div class="dq-actions dq-from-right"><button class="btn sm primary">Approve<\/button><button class="btn sm ghost">Decline<\/button><\/div>/);
    expect(draw(view(note), 'This conversation is archived.')).toMatch(/<button class="btn sm primary" disabled="">Approve<\/button>/);
    const done = draw(view(note, [{ id: 'press00001', kind: 'action', action: 'approve', by: 'person', at: T0, text: 'Approve', status: 'done', outcome: { result: 'Added.' } }]));
    expect(done).not.toContain('>Approve</button>');
    expect(done).toContain('Added.');
  });
  it('says the sentence plainly when the target’s name is not in it', () => {
    expect(draw(view({ ...note, operation: 'conversation_access', targetId: 'choose', targetName: 'any' }))).toContain('<p class="dq-line">Choose the native conversation to share with this agent</p>');
  });
});
