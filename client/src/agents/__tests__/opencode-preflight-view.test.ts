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

const at = '2026-11-24T00:00:00.000Z';
const session: ManagedSession = {
  id: 'session', key: 'opencode:session', version: 1, provider: 'opencode', title: 'Fixture', cwd: 'fixture', createdBy: 'user', kind: 'managed',
  binding: { executor: 'owned-process', writer: 'os', generation: 'generation' },
  config: { model: 'fixture/model', policy: 'workspace', trustRuntime: false }, configVersion: 1,
  connection: 'connecting', execution: 'starting', activeAction: 'send', outcome: 'unreviewed', createdAt: at, updatedAt: at,
};
const action: ManagedAction = { id: 'send', key: 'request', digest: '', sessionId: session.id, kind: 'send', delivery: 'transmitting', stage: 'preparing', generation: 'generation', createdAt: at, updatedAt: at, text: 'Please check this.' };
const user: ManagedEvent = { seq: 1, id: 'user', sessionId: session.id, actionId: action.id, generation: 'boot', kind: 'user', observedAt: at, text: action.text! };
const progress = 'Verifying OpenCode project isolation before sending. A first check can take tens of seconds, or about five minutes if Windows is slow.';
const diagnostic: ManagedEvent = { ...user, seq: 2, id: 'preflight', generation: action.generation!, kind: 'diagnostic', sourceId: 'runtime-preflight', text: progress };

function render(over: Partial<LiveSnapshot> = {}) {
  vi.mocked(useManaged).mockReturnValue({ data: { session, actions: [action], requests: [], events: [user, diagnostic], cursor: 2, reset: false, hasMore: false, ...over } });
  return renderToStaticMarkup(createElement(ManagedConversation, { id: session.id }));
}

beforeEach(() => { vi.stubGlobal('document', { documentElement: { hasAttribute: () => true } }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Working role in the managed conversation', () => {
  it('says nothing of the role, the folder or the model at the top: they are in Settings and permissions', () => {
    const review: ManagedSession = { ...session, provider: 'claude', config: { ...session.config, policy: 'review', approvals: 'ask', access: 'standard' } };
    const html = render({ session: review });
    expect(html).not.toMatch(/reads files without changing them|Change role|Workspace edits|managed-scope|managed-info/);
    expect(html).toContain('aria-label="More"');
    expect(html).toContain('Model and reasoning: ');
  });
});

describe('OpenCode isolation wait on the managed conversation', () => {
  it('shows the current send’s durable status once, directly under the visible message', () => {
    const html = render({ live: [{ ...diagnostic, id: 'live:1', seq: 0 }] });
    const message = html.match(/<article class="managed-message user tp-you">.*?<\/article>/)?.[0];
    expect(message).toContain(`role="status">${progress}`);
    expect(html.split(progress)).toHaveLength(2);
    expect(render()).toContain(`role="status">${progress}`);
  });

  it('shows live progress for a transmitting send whose message row is still pending', () => {
    const html = render({ events: [], cursor: 0, live: [{ ...diagnostic, id: 'live:1', seq: 0 }] });
    expect(html).toContain(`role="status">${progress}`);
    expect(html).not.toContain('Start a conversation');
  });

  it('ignores diagnostics from another action, generation or source', () => {
    const other = { ...diagnostic, actionId: 'previous-send' };
    const oldGeneration = { ...diagnostic, seq: 3, id: 'old', generation: 'old' };
    const generic = { ...diagnostic, seq: 4, id: 'generic', sourceId: undefined };
    expect(render({ events: [user, other, oldGeneration, generic] })).not.toContain(progress);
  });

  it.each([
    { delivery: 'pending', stage: 'preparing' },
    { delivery: 'transmitting', stage: 'ready' },
    { delivery: 'transmitting', stage: 'submission-begun' },
    { delivery: 'acknowledged', stage: 'terminal' },
    { delivery: 'failed', stage: 'terminal' },
  ] as const)('clears the retained diagnostic at $delivery / $stage', (state) => {
    expect(render({ actions: [{ ...action, ...state }] })).not.toContain(progress);
  });

  it('hides the wait after execution ends even if the event is still live', () => {
    expect(render({ session: { ...session, execution: 'idle', activeAction: undefined }, live: [diagnostic] })).not.toContain(progress);
  });

  it('keeps the generic send status for a different runtime', () => {
    const codex: ManagedSession = { ...session, key: 'codex:session', provider: 'codex' };
    expect(render({ session: codex })).not.toContain(progress);
    const html = render({ session: codex, actions: [{ ...action, delivery: 'pending' }] });
    expect(html).toContain('Starting the reply…');
    expect(html).not.toContain(progress);
  });
});
