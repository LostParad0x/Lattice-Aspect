import { beforeAll, describe, expect, it } from 'vitest';
import type { VoiceUiCommand } from '@shared/voice';
import { runCommand, type CommandDeps } from '../commands';
import { WebRtcPeer, type MediaDeps } from '../peer';

/**
 * The page's half of voice (2026-10-29), with no browser and no network: navigations run through the same dock and
 * store calls as the page's own controls, and the WebRTC peer is exercised against stand-in media and peer objects.
 */
beforeAll(() => {
  // node has timers but no window; the peer only needs its timers
  (globalThis as { window?: unknown }).window ??= globalThis;
});

function fakeDeps(o: { workspace?: boolean; workspaces?: string[] } = {}) {
  const calls: string[] = [];
  const deps: CommandDeps = {
    hasWorkspace: () => o.workspace !== false,
    open: (type, params) => { calls.push(`open ${type} ${JSON.stringify(params ?? {})}`); return `panel-${type}`; },
    switchTo: async (id) => { calls.push(`switch ${id}`); },
    workspaceExists: (id) => (o.workspaces ?? ['ws_build']).includes(id),
    selectTask: (teamId, taskId) => { calls.push(`select ${teamId} ${taskId}`); },
    openConversation: (key) => { calls.push(`conversation ${key}`); },
    openProject: async (id) => { calls.push(`project ${id}`); return true; },
    newWorkspace: async (template, name) => { calls.push(`new ${template} ${name ?? ''}`.trim()); return template !== 'broken'; },
  };
  return { deps, calls };
}

const team = 'a'.repeat(32);
type Command = VoiceUiCommand extends infer T ? (T extends unknown ? Omit<T, 'id'> : never) : never;

describe('voice navigation on the page', () => {
  it('uses the dock and the stores, never a click', async () => {
    const { deps, calls } = fakeDeps();
    const run = (cmd: Command) => runCommand({ id: 'u1', ...cmd } as VoiceUiCommand, deps);
    expect(await run({ type: 'open-team', teamId: team, view: 'tasks' })).toEqual({ ok: true });
    expect(await run({ type: 'open-task', teamId: team, taskId: 't0000abcd' })).toEqual({ ok: true });
    expect(await run({ type: 'open-conversation', sessionKey: 'codex:0123456789abcdef0123456789abcdef', managedId: '0123456789abcdef0123456789abcdef' })).toEqual({ ok: true });
    expect(await run({ type: 'open-project', projectId: 'agentic-os' })).toEqual({ ok: true });
    expect(await run({ type: 'open-panel', panel: 'canvas' })).toEqual({ ok: true });
    expect(await run({ type: 'switch-workspace', workspaceId: 'ws_build' })).toEqual({ ok: true });
    expect(calls).toEqual([
      `open team {"teamId":"${team}","view":"tasks"}`,
      `open team {"teamId":"${team}","view":"tasks"}`,
      `select ${team} t0000abcd`,
      'conversation codex:0123456789abcdef0123456789abcdef',
      'project agentic-os',
      'open canvas {}',
      'switch ws_build',
    ]);
  });

  it('creates a workspace from a template the way the New workspace menu does, even with none open', async () => {
    const { deps, calls } = fakeDeps({ workspace: false });
    expect(await runCommand({ id: 'n1', type: 'new-workspace', template: 'empty', name: 'Voice test' }, deps)).toEqual({ ok: true });
    expect(await runCommand({ id: 'n2', type: 'new-workspace', template: 'broken' }, deps)).toMatchObject({ ok: false });
    expect(await runCommand({ id: 'n3', type: 'new-workspace', template: '../x' }, deps)).toMatchObject({ ok: false });
    expect(calls).toEqual(['new empty Voice test', 'new broken']);
  });

  it('reports what it could not do instead of claiming success', async () => {
    const none = fakeDeps({ workspace: false });
    expect(await runCommand({ id: 'u2', type: 'open-team', teamId: team, view: 'overview' }, none.deps)).toMatchObject({ ok: false, error: /No workspace/ });
    const { deps, calls } = fakeDeps();
    expect(await runCommand({ id: 'u3', type: 'switch-workspace', workspaceId: 'ws_elsewhere' }, deps)).toMatchObject({ ok: false });
    expect(await runCommand({ id: 'u4', type: 'open-team', teamId: '../../etc', view: 'overview' }, deps)).toMatchObject({ ok: false });
    // a provider the Conversation panel does not open by key falls back to the Agents tool
    expect(await runCommand({ id: 'u5', type: 'open-conversation', sessionKey: 'antigravity:abc', managedId: 'abc' }, deps)).toEqual({ ok: true });
    expect(calls).toEqual(['open agents {}']);
    const failing = fakeDeps();
    failing.deps.open = () => { throw new Error('dock unavailable'); };
    expect(await runCommand({ id: 'u6', type: 'open-panel', panel: 'graph' }, failing.deps)).toEqual({ ok: false, error: 'dock unavailable' });
  });
});

describe('the call peer', () => {
  function fakeMedia() {
    const log: string[] = [];
    const track = { enabled: true, readyState: 'live', label: 'Desk mic', stop: () => log.push('track stopped') };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const channel = { label: '', addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(`dc:${type}`, [...(listeners.get(`dc:${type}`) ?? []), fn]) };
    const pc = {
      iceGatheringState: 'complete',
      connectionState: 'new',
      localDescription: null as null | { sdp: string },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
      removeEventListener: () => undefined,
      addTrack: () => log.push('track added'),
      createDataChannel: (label: string) => { channel.label = label; log.push(`channel ${label}`); return channel; },
      createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\noffer' }),
      setLocalDescription: async (d: { sdp: string }) => { pc.localDescription = d; },
      setRemoteDescription: async (d: { type: string; sdp: string }) => log.push(`remote ${d.type}`),
      close: () => log.push('peer closed'),
    };
    const constraints: MediaStreamConstraints[] = [];
    const media: MediaDeps = {
      getUserMedia: async (c) => { constraints.push(c); return stream; },
      createPeer: () => pc as unknown as RTCPeerConnection,
      createAudio: () => ({ srcObject: null, volume: 1, play: async () => undefined } as unknown as HTMLAudioElement),
    };
    const fire = (type: string, e: unknown) => { for (const fn of listeners.get(type) ?? []) fn(e); };
    return { media, log, track, constraints, fire };
  }

  it('asks only for audio from the chosen microphone, offers once, and closes everything it opened', async () => {
    const m = fakeMedia();
    const seen: string[] = [];
    const peer = new WebRtcPeer({ started: () => seen.push('started'), closed: (r) => seen.push(`closed ${r}`) }, m.media);
    const sdp = await peer.offer('mic-2');
    expect(sdp).toBe('v=0\r\noffer');
    expect(m.constraints[0]).toMatchObject({ audio: { deviceId: { exact: 'mic-2' }, echoCancellation: true }, video: false });
    expect(m.log).toEqual(['track added', 'channel oai-events']);
    expect(peer.micLabel).toBe('Desk mic');
    await peer.answer('v=0\r\nanswer');
    m.fire('dc:message', { data: JSON.stringify({ type: 'session.started' }) });
    m.fire('dc:message', { data: 'not json' });
    expect(seen).toEqual(['started']);
    peer.setMuted(true);
    expect(m.track.enabled).toBe(false);
    peer.setMuted(false);
    expect(m.track.enabled).toBe(true);
    peer.close();
    expect(m.log.slice(-3)).toEqual(['remote answer', 'track stopped', 'peer closed']);
  });
});
