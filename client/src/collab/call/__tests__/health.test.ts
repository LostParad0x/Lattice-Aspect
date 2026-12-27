import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CALL_LIMITS, addressAgent, mayWakePrivateAssistant } from '@shared/collab/call';
import { bitrateFor, captureProblem, outputWords, peerWords, qualityOf, readStats, signallingWords } from '../health';
import { UtteranceOnce } from '../media';

/**
 * The call's quality, sending budget and diagnostics (package 6A, health.ts), the agent seam's pure parts, and the
 * boundary with the private Voice feature. Node, no DOM, no network.
 */

describe('connection quality and the sending budget', () => {
  it('rates a link from its round trip, loss and jitter', () => {
    expect(qualityOf({ rtt: 0.05, loss: 0, jitter: 0.005 })).toBe('good');
    expect(qualityOf({ rtt: 0.25, loss: 0.01, jitter: 0.01 })).toBe('fair');
    expect(qualityOf({ rtt: 0.1, loss: 0.12, jitter: 0.01 })).toBe('poor');
    expect(qualityOf({ rtt: null, loss: null, jitter: null })).toBe('unknown');
  });

  it('reads the selected pair, inbound audio and whether media is relayed from a stats report', () => {
    const report = new Map<string, Record<string, unknown>>([
      ['p', { type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.031, localCandidateId: 'l1' }],
      ['l1', { type: 'local-candidate', id: 'l1', candidateType: 'relay' }],
      ['a', { type: 'inbound-rtp', kind: 'audio', packetsLost: 10, packetsReceived: 990, jitter: 0.004 }],
    ]);
    const s = readStats(report);
    expect([s.rtt, s.loss, s.jitter, s.relayed]).toEqual([0.031, 0.01, 0.004, true]);
    const next = readStats(new Map([...report, ['a', { type: 'inbound-rtp', kind: 'audio', packetsLost: 10, packetsReceived: 1990, jitter: 0.004 }]]), s);
    expect(next.loss).toBe(0);
  });

  it('gives each copy of a camera or screen less the more people there are, and halves it on a poor link; eight people at most', () => {
    expect(bitrateFor('camera', 2, 'good')).toBe(1_000_000);
    expect(bitrateFor('camera', 8, 'good')).toBe(300_000);
    expect(bitrateFor('camera', 8, 'poor')).toBe(150_000);
    expect(bitrateFor('screen', 8, 'good')).toBe(1_000_000);
    // the uplink of the worst case the call allows: one screen and seven cameras' worth to seven peers stays under 10 Mbit/s
    expect(bitrateFor('screen', CALL_LIMITS.participants, 'good') * 7 + bitrateFor('camera', CALL_LIMITS.participants, 'good') * 7).toBeLessThan(10_000_000);
    expect(bitrateFor('camera', 50, 'good')).toBe(bitrateFor('camera', 8, 'good'));
  });
});

describe('diagnostics keep the four causes apart', () => {
  it('a device permission, a missing or busy device, a peer route, TURN access and output routing each say their own thing', () => {
    expect(captureProblem({ name: 'NotAllowedError' }, 'microphone')).toMatchObject({ kind: 'capture', state: 'bad', words: expect.stringMatching(/not allowed to use the microphone.*Privacy/) });
    expect(captureProblem({ name: 'NotFoundError' }, 'camera').words).toMatch(/No camera was found/);
    expect(captureProblem({ name: 'NotReadableError' }, 'camera').words).toMatch(/in use by another program/);
    expect(captureProblem({ name: 'NotAllowedError' }, 'screen').words).toMatch(/Sharing was cancelled/);
    const failedNoTurn = peerWords('failed', { turnConfigured: false, turnErrors: 0, relayed: false });
    expect([failedNoTurn.peer.kind, failedNoTurn.peer.state, failedNoTurn.turn.state]).toEqual(['peer', 'bad', 'idle']);
    const turnRefused = peerWords('failed', { turnConfigured: true, turnErrors: 2, relayed: false });
    expect([turnRefused.turn.kind, turnRefused.turn.state]).toEqual(['turn', 'bad']);
    expect(turnRefused.turn.words).toMatch(/TURN server refused/);
    expect(peerWords('connected', { turnConfigured: true, turnErrors: 0, relayed: true }).turn.words).toMatch(/through the TURN server/);
    expect(outputWords({ canChoose: true, chosen: 'x', error: new Error('sink') })).toMatchObject({ kind: 'output', state: 'bad' });
    expect(outputWords({ canChoose: false, chosen: null }).words).toMatch(/default speaker/);
    expect(signallingWords('NOT_CONNECTED', 'The host is out of reach.')).toMatchObject({ kind: 'signalling', state: 'warn', words: expect.stringMatching(/Text and project work are not affected/) });
  });
});

describe('agents in a call (the seam\'s pure parts)', () => {
  const offers = [
    { ref: { personId: 'pid1_a', deviceId: 'd1', localAgentId: 'orion' }, label: 'Orion', ownerLabel: 'Robin' },
    { ref: { personId: 'pid1_b', deviceId: 'd2', localAgentId: 'orion' }, label: 'Orion', ownerLabel: 'Sam' },
    { ref: { personId: 'pid1_b', deviceId: 'd2', localAgentId: 'scout' }, label: 'Scout', ownerLabel: 'Sam' },
  ];
  it('tells whose agent is addressed by its owner, and routes nothing while two match', () => {
    expect(addressAgent('scout', offers)).toMatchObject({ kind: 'addressed', ownerLabel: 'Sam' });
    expect(addressAgent('Orion', offers)).toMatchObject({ kind: 'ambiguous', candidates: [{ ownerLabel: 'Robin' }, { ownerLabel: 'Sam' }] });
    expect(addressAgent('Orion', offers, 'Robin')).toMatchObject({ kind: 'addressed', ref: { personId: 'pid1_a' } });
    expect(addressAgent('Nova', offers)).toEqual({ kind: 'unknown' });
  });

  it('plays one utterance once, however often it arrives', () => {
    const once = new UtteranceOnce(2);
    expect([once.first('utt_1'), once.first('utt_1'), once.first('utt_2')]).toEqual([true, false, true]);
  });

  it('room audio never wakes a private assistant, and the call\'s code never reaches the Voice feature', () => {
    expect(mayWakePrivateAssistant({ kind: 'room-ambient' })).toBe(false);
    expect(mayWakePrivateAssistant({ kind: 'room-agent-playback' })).toBe(false);
    expect(mayWakePrivateAssistant({ kind: 'private-voice' })).toBe(true);
    const root = path.resolve(__dirname, '../../../../..');
    const files = [
      ...fs.readdirSync(path.join(root, 'client/src/collab/call')).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(root, 'client/src/collab/call', f)),
      ...fs.readdirSync(path.join(root, 'server/collab/call')).filter((f) => /\.ts$/.test(f)).map((f) => path.join(root, 'server/collab/call', f)),
    ];
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) {
      const imports = [...fs.readFileSync(f, 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]!);
      expect([path.basename(f), imports.filter((i) => /(^|\/)voice(\/|$)|speech|hermes/i.test(i))]).toEqual([path.basename(f), []]);
    }
  });
});
