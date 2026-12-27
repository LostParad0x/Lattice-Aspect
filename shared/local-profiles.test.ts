import { describe, expect, it } from 'vitest';
import { WINDOW_REQUIRED, aliasFor, buildCommand, settingsArgs, settingsFromCatalog } from './local-profiles.js';

/** Server settings in depth (cockpit plan C2, 2026-11-21): the pure parts the page and the service share. */

describe('aliasFor: the model\'s name on the server', () => {
  it('is the profile\'s own, else made from its name: lower case, letters, digits, dots, dashes, underscores, 64 at most', () => {
    expect(aliasFor({ name: 'Qwen 3.8 27B · MTP' })).toBe('qwen-3.8-27b-mtp');
    expect(aliasFor({ name: 'LFM2.5_1.2B (Q2_K)' })).toBe('lfm2.5_1.2b-q2_k');
    expect(aliasFor({ name: '-.-leading and trailing-.-' })).toBe('leading-and-trailing');
    expect(aliasFor({ name: 'x'.repeat(100) })).toBe('x'.repeat(64));
    expect(aliasFor({ name: '日本語' })).toBe('local-model');
    expect(aliasFor({ name: '' })).toBe('local-model');
    expect(aliasFor({ alias: 'My-Model', name: 'other' })).toBe('My-Model');
    for (const n of ['A b C', 'C:\\Models\\q.gguf', 'a,b', 'tab\there']) expect(aliasFor({ name: n }), n).toMatch(/^[a-z0-9._-]{1,64}$/);
  });

  it('is always sent, first of the settings, so a model is never listed by its path', () => {
    expect(settingsArgs({ name: 'Qwen' })).toEqual(['--alias', 'qwen']);
    const c = buildCommand({ backend: 'llama-cpp', name: 'D:\\Models\\q.gguf', executable: 'C:\\l\\llama-server.exe', model: 'D:\\Models\\q.gguf', port: 9100, contextTokens: 8192, extraArgs: [] });
    expect(c.args.slice(-2)).toEqual(['--alias', 'd-models-q.gguf']);
    expect(() => buildCommand({ backend: 'llama-cpp', name: 'x', executable: 'C:\\l\\llama-server.exe', model: 'D:\\Models\\q.gguf', port: 9100, extraArgs: [] })).toThrow(WINDOW_REQUIRED);
    expect(buildCommand({ backend: 'ollama', name: 'x', executable: 'C:\\o\\ollama.exe', model: 'qwen3:8b', port: 11434, extraArgs: [] })).toEqual({ command: 'C:\\o\\ollama.exe', args: ['serve'], env: { OLLAMA_HOST: '127.0.0.1:11434' }, line: 'OLLAMA_HOST=127.0.0.1:11434 C:\\o\\ollama.exe serve' });
  });
});

describe('settingsFromCatalog: a catalog profile\'s settings as a launch profile\'s fields', () => {
  it('maps every setting, and the speculative methods onto the build\'s names', () => {
    expect(settingsFromCatalog({ contextTokens: 32768, gpuLayers: 99, kvCacheType: 'q8_0', flashAttention: 'on', batch: 2048, ubatch: 512, concurrentRequests: 1, speculative: { method: 'mtp', draftTokens: 3 }, projector: true, extraArgs: ['--jinja'] }))
      .toEqual({ contextTokens: 32768, gpuLayers: 99, kvCacheType: 'q8_0', flashAttention: 'on', batch: 2048, ubatch: 512, concurrentRequests: 1, speculative: { method: 'draft-mtp', draftTokens: 3 }, extraArgs: ['--jinja'] });
    expect(settingsFromCatalog({ speculative: { method: 'draft', draftTokens: 8 } })).toEqual({ speculative: { method: 'draft-simple', draftTokens: 8 } });
    expect(settingsFromCatalog({ speculative: { method: 'none' } })).toEqual({ speculative: { method: 'none' } });
  });

  it('a projector cannot be named by the catalog, so nothing is mapped for it; a figure a profile does not take is left out', () => {
    expect(settingsFromCatalog({ projector: true })).toEqual({});
    expect(settingsFromCatalog({ projector: false })).toEqual({});
    expect(settingsFromCatalog({ contextTokens: 100, concurrentRequests: 128 })).toEqual({});
    expect(settingsFromCatalog({ contextTokens: 8_388_608 })).toEqual({});
    expect(settingsFromCatalog({})).toEqual({});
  });
});
