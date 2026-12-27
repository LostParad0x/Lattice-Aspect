import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { McpReadiness } from '@shared/platform';
import { RemoteAgentsSection, remoteAgentLine } from '../Connections';
import { readiness } from './fixtures';

/** Aura and Nova as the gateway's files show them (2026-11-05, wave 5 P6), never a fixed "not connected". */

const called = (): McpReadiness => {
  const r = readiness();
  r.remote = { enabled: true, detail: 'The remote configuration turns 2 remote listeners on.' };
  r.agents[0] = { ...r.agents[0]!, state: 'called', listener: { port: 4879, auth: 'oauth', started: true }, lastCall: { at: '2026-10-25T03:36:50.200Z', action: 'send_message', outcome: 'OK' } };
  r.agents[1] = { ...r.agents[1]!, state: 'listener-ready', listener: { port: 4878, auth: 'bearer', started: false } };
  return r;
};

describe('remote agents in Connections', () => {
  it('says not connected only when no listener is set up', () => {
    const a = readiness().agents[0]!;
    expect(remoteAgentLine(a)).toMatchObject({ badge: 'not connected', line: `Would connect by ${a.transport}` });
  });

  it('names the newest call and the listener, and says when the latest run did not start it', () => {
    const [aura, nova] = called().agents;
    expect(remoteAgentLine(aura!)).toMatchObject({ badge: 'last call 2026-10-25', tone: 'ok' });
    expect(remoteAgentLine(aura!).line).toMatch(/127\.0\.0\.1:4879.*send_message, answered OK/);
    expect(remoteAgentLine(nova!)).toMatchObject({ badge: 'listener set up', tone: 'muted' });
    expect(remoteAgentLine(nova!).line).toMatch(/no call of its own yet\. The gateway’s latest run did not start it\./);
  });

  it('renders the states the report gives, with no fixed "not connected"', () => {
    const html = renderToStaticMarkup(createElement(RemoteAgentsSection, { readiness: called() }));
    expect(html).toContain('Remote listeners are on.');
    expect(html).toContain('last call 2026-10-25');
    expect(html).toContain('listener set up');
    expect(html).not.toContain('not connected');
    expect(html).not.toContain('in this build');
  });
});
