import { describe, expect, it } from 'vitest';
import { NATIVE_ORCHESTRATION_SWITCH, NATIVE_VOICE_SWARM_SWITCH, isVoiceSwarmEnabled, readNativeHostFlags } from '../native-hosts/flags.js';
import { voiceOfferedFor } from '../voice/actions.js';
import { readSwarmNeedsSummary, voiceSwarmOrchestration } from '../voice/swarm-actions.js';
import type { AppContext } from '../app.js';

// The owner’s pick, 2026-12-10 (option 2): the Swarm engine is on by default in v2 only, and Voice-to-Swarm has its own switch
// and stays off. The channel is the one the rest of the app reads: LATTICE_INSTALL_CHANNEL, which the v2 desktop shell,
// launch-v2.ps1 and release.mjs --channel v2 set (shared/install-channel.ts).
const V1 = { LATTICE_INSTALL_CHANNEL: 'v1' };
const V2 = { LATTICE_INSTALL_CHANNEL: 'v2' };

describe('the Swarm engine and Voice-to-Swarm switches', () => {
  it('keep the Swarm engine off by default in v1 and with no channel, and turn it on by default in v2', () => {
    expect(readNativeHostFlags({}).orchestrationV2).toBe(false);
    expect(readNativeHostFlags(V1).orchestrationV2).toBe(false);
    expect(readNativeHostFlags(V2).orchestrationV2).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: ' V2 ' }).orchestrationV2).toBe(true);
  });

  it('let the opt-out turn the engine off in v2, and the opt-in turn it on in v1', () => {
    for (const off of ['off', '0', 'false', 'no']) expect(readNativeHostFlags({ ...V2, [NATIVE_ORCHESTRATION_SWITCH]: off }).orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ ...V1, [NATIVE_ORCHESTRATION_SWITCH]: 'on' }).orchestrationV2).toBe(true);
    // the master switch never toggles the engine
    expect(readNativeHostFlags({ ...V2, LATTICE_NATIVE_HOSTS: 'off' }).orchestrationV2).toBe(true);
  });

  it('keep Voice-to-Swarm off by default in both channels, and the engine switch never turns it on', () => {
    for (const env of [{}, V1, V2]) {
      expect(readNativeHostFlags(env).voiceSwarm).toBe(false);
      expect(isVoiceSwarmEnabled(env)).toBe(false);
    }
    expect(readNativeHostFlags({ ...V1, [NATIVE_ORCHESTRATION_SWITCH]: 'on' }).voiceSwarm).toBe(false);
    expect(readNativeHostFlags({ ...V2, [NATIVE_ORCHESTRATION_SWITCH]: 'on' }).voiceSwarm).toBe(false);
    expect(readNativeHostFlags({ ...V2, LATTICE_NATIVE_HOSTS: 'orchestration' }).voiceSwarm).toBe(false);
    expect(readNativeHostFlags({ ...V2, LATTICE_NATIVE_HOSTS: 'all' }).voiceSwarm).toBe(false);
  });

  it('turn Voice-to-Swarm on only by its own switch, and off again by it', () => {
    expect(readNativeHostFlags({ ...V2, [NATIVE_VOICE_SWARM_SWITCH]: 'on' }).voiceSwarm).toBe(true);
    expect(readNativeHostFlags({ ...V1, [NATIVE_VOICE_SWARM_SWITCH]: 'on' }).voiceSwarm).toBe(true);
    expect(readNativeHostFlags({ ...V2, LATTICE_NATIVE_HOSTS: 'voice-swarm' }).voiceSwarm).toBe(true);
    expect(readNativeHostFlags({ ...V2, LATTICE_NATIVE_HOSTS: 'voice-swarm', [NATIVE_VOICE_SWARM_SWITCH]: 'off' }).voiceSwarm).toBe(false);
    // its switch does not turn the engine on
    expect(readNativeHostFlags({ ...V1, [NATIVE_VOICE_SWARM_SWITCH]: 'on' }).orchestrationV2).toBe(false);
  });
});

describe('Voice reaches the Swarm only with Voice-to-Swarm on as well as the engine', () => {
  const facade = { runs: { listRuns: () => [] }, decisions: { listDecisionRequests: () => [] } } as unknown;
  const ctxWith = (flags: { orchestrationV2: boolean; voiceSwarm: boolean }) => ({
    modules: { on: () => true },
    nativeHosts: { flags, orchestrationV2: flags.orchestrationV2 ? facade : undefined },
  }) as unknown as AppContext;

  it('offers no swarm actions and reads no Swarm summary while Voice-to-Swarm is off, even with the engine on (the v2 default)', () => {
    const ctx = ctxWith({ orchestrationV2: true, voiceSwarm: false });
    expect(voiceSwarmOrchestration(ctx)).toBeUndefined();
    expect(voiceOfferedFor(ctx).swarm).toBe(false);
    expect(readSwarmNeedsSummary(ctx)).toBeUndefined();
  });

  it('offers them once Voice-to-Swarm is on and the engine is on, and never without the engine', () => {
    expect(voiceSwarmOrchestration(ctxWith({ orchestrationV2: true, voiceSwarm: true }))).toBe(facade);
    expect(voiceOfferedFor(ctxWith({ orchestrationV2: true, voiceSwarm: true })).swarm).toBe(true);
    expect(voiceSwarmOrchestration(ctxWith({ orchestrationV2: false, voiceSwarm: true }))).toBeUndefined();
    expect(voiceOfferedFor(ctxWith({ orchestrationV2: false, voiceSwarm: true })).swarm).toBe(false);
  });
});
