import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Room wake-ups' tab (list 2, 2026-11-23), with the routes stood in at the request boundary (client/src/api.ts request and
 * approvalToken), as the other tabs' tests do: Node, no DOM; the screen rendered as markup, the client's calls checked.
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
import { MEMBERS_SWITCH_WORDS, type WakeAgentView, type WakeEntry, type WakeView } from '@shared/collab/wake';
import { entryWords, wakeApi } from '../api';
import { WakeBody } from '../WakeTab';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const ME = 'pid1_' + 'M'.repeat(43), ADA = 'pid1_' + 'A'.repeat(43);
const ADA_DEV = '12D3KooW' + 'E'.repeat(44);
const people = new Map<string, CollabPersonView>([[ADA, { personId: ADA, label: 'Ada', you: false } as unknown as CollabPersonView], [ME, { personId: ME, label: 'Robin', you: true } as unknown as CollabPersonView]]);
const noop = () => undefined;
afterEach(() => { h.calls.length = 0; h.answers.length = 0; });

const agent = (over: Partial<WakeAgentView> = {}): WakeAgentView => ({
  localAgentId: 'scout-1', label: 'Scout', runtime: 'claude', termsSet: true, paused: false, discussion: true, confined: true, confinedWhy: null, present: true,
  membersGrant: false, personGrants: 0, members: false, studio: false, wakers: 'Woken by your messages that name it.', ...over,
});
const entry = (over: Partial<WakeEntry> = {}): WakeEntry => ({
  at: Date.now() - 60_000, projectId: PROJECT, messageId: `${ADA_DEV}:m1aaaaaaaa`, conversationId: 'main', from: { personId: ADA, deviceId: ADA_DEV, owner: false }, agent: 'scout-1', agentLabel: 'Scout',
  reason: 'mention', outcome: 'refused', why: 'members-off', words: 'Not woken: Scout, because messages from other members do not wake it in this project; its owner chooses that in Wake-ups.', runId: null, said: true, ...over,
});
const view = (over: Partial<WakeView> = {}): WakeView => ({
  projectId: PROJECT, settings: { members: [], studio: [], paused: false, grants: {} },
  limits: { perProjectPerHour: 20, perSenderPerHour: 6, noticesPerProjectPerHour: 6, turns: 3, staleMinutes: 60 },
  lastHour: { started: 0, senders: [] }, agents: [agent()], record: [], ...over,
});
const html = (v: WakeView) => renderToStaticMarkup(createElement(WakeBody, { view: v, busy: null, people, me: ME, onAgent: noop }));

describe('the Wake-ups tab', () => {
  it('says the rules, the limits and who can wake each agent; members\' switch says the grant it gives before it is pressed', () => {
    const out = html(view());
    expect(out).toContain('A message wakes only the agents it names with @');
    expect(out).toContain('Never everyone');
    expect(out).toContain('At most 6 wake-ups an hour from one person’s messages');
    expect(out).toContain('0 of 20 wake-ups in this project');
    expect(out).toContain('Woken by your messages that name it.');
    expect(out).toContain('Members’ messages wake it');
    expect(out).toContain(MEMBERS_SWITCH_WORDS.replace(/'/g, '&#x27;'));
    expect(out).toContain('Creative Studio results posted here wake it');
    expect(out).not.toContain('Paused');
  });

  it('an agent that reaches beyond the folder cannot be switched on for members, and says why', () => {
    const out = html(view({ agents: [agent({ confined: false, confinedWhy: 'It runs in Standard Local, which reads beyond its folder.' })] }));
    expect(out).toMatch(/<input type="checkbox" disabled=""[^>]*>[^]*Members’ messages wake it/);
    expect(out).toContain('Only an agent kept inside this project’s folder can be woken by a member. It runs in Standard Local, which reads beyond its folder.');
  });

  it('paused: said at the top and on each agent', () => {
    const out = html(view({ settings: { members: [], studio: [], paused: true, grants: {} }, agents: [agent({ wakers: 'Nobody: wake-ups are paused in this project.' })] }));
    expect(out).toContain('Wake-ups are paused in this project: no message wakes any of your agents here, yours included');
    expect(out).toContain('Nobody: wake-ups are paused in this project.');
  });

  it('the record names who sent it, from which device, the agent, and what happened in words', () => {
    const out = html(view({ record: [entry(), entry({ outcome: 'started', why: null, words: '', runId: 'run_' + 'c'.repeat(32), from: { personId: ME, deviceId: ADA_DEV, owner: true }, said: false }), entry({ outcome: 'coalesced', why: null, words: '' })] }));
    expect(out).toContain('Not woken');
    expect(out).toContain('Messages from other members do not wake it in this project');
    expect(out).toContain('Ada');
    expect(out).toContain('said in the room');
    expect(out).toContain('Woke it');
    expect(out).toContain('From you');
    expect(out).toContain('Already awake');
    expect(entryWords(entry({ outcome: 'capped', why: 'sender-cap', words: 'Not woken this time: Scout, because x.' }))).toMatchObject({ tone: 'warn', label: 'Over the limit', why: 'X.' });
  });

  it('the switches and the pause go to their routes with the approval token', async () => {
    h.answers.push(() => view(), () => view());
    await wakeApi.agent(PROJECT, 'scout-1', { members: true });
    await wakeApi.pause(PROJECT, true);
    expect(h.calls.map((c) => [c.method, c.url, c.body, c.headers?.['x-agentic-os-approval']])).toEqual([
      ['POST', `/api/collab/projects/${PROJECT}/wake/agents`, { localAgentId: 'scout-1', members: true }, 'tok-1'],
      ['POST', `/api/collab/projects/${PROJECT}/wake/pause`, { paused: true }, 'tok-1'],
    ]);
  });
});
