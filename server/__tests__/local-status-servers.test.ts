import { describe, expect, it } from 'vitest';
import { profileCard, statusServers } from '../local/agent-tools.js';
import type { ProfileView } from '../../shared/local-profiles.js';

/**
 * local_models_status's servers (2026-11-23, list 3 real use, F8): a real Qwen3.5-4B pinned to Vulkan0 was listed twice (its
 * launch profile and its endpoint) and its card read null.
 */
const view = (devices?: string): ProfileView => ({
  profile: { id: 'c7133e77', name: 'Qwen3.5-4B', backend: 'llama-cpp', executable: 'C:\\llama\\llama-server.exe', model: 'F:\\Starter\\Qwen3.5-4B-Q4_K_M.gguf', port: 9931, contextTokens: 131072, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...(devices ? { devices } : {}) },
  backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'x' }, state: 'running', endpointId: 'profile-c7133e77', servedWindow: 131072,
});
const listed = [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 11264 }];

describe('the servers local_models_status lists', () => {
  it('each server once: a launch profile\'s own endpoint is that profile; another configured endpoint stays', () => {
    const own = { id: 'profile-c7133e77', label: 'Qwen3.5-4B', state: 'running', canStart: false, canStop: true } as never;
    const other = { id: 'strata', label: 'Strata', state: 'stopped', canStart: true, canStop: false } as never;
    const out = statusServers([view('Vulkan0')], [own, other], () => listed);
    expect(out.map((x) => [x.id, x.kind])).toEqual([['c7133e77', 'launch profile'], ['strata', 'configured endpoint']]);
  });

  it('its card: the device it names by the build\'s own name for it, else the device as named, else its label, else null', () => {
    expect(profileCard(view('Vulkan0'), () => listed)).toBe('NVIDIA GeForce RTX 4080 SUPER (Vulkan0)');
    expect(profileCard(view('Vulkan0'))).toBe('Vulkan0');
    expect(profileCard({ profile: { ...view().profile, card: 'R9700' } })).toBe('R9700');
    expect(profileCard(view())).toBeNull();
  });
});
