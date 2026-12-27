import { describe, expect, it } from 'vitest';
import { configFrom, draftOf, draftUnchanged, locationMode, noLocationsReason, stampedFrom } from '../permissions';

describe('permission drafts (2026-10-11)', () => {
  it('states an existing agent exactly: no development tools are proposed into it', () => {
    const stored = { model: 'gpt-5.6-luna', policy: 'review' as const, role: 'review' as const, access: 'restricted' as const, network: 'on' as const, trustRuntime: true as const };
    const draft = draftOf('codex', stored, true);
    expect(draft.tools).toEqual([]);
    // applying the unchanged draft writes no tools
    expect(configFrom('codex', stored, draft).tools).toBeUndefined();
    // an agent stored with tools keeps exactly those
    expect(draftOf('codex', { ...stored, tools: ['git'] }, true).tools).toEqual(['git']);
    // an untouched draft has nothing to apply; checking a tool does
    expect(draftUnchanged('codex', stored, draft)).toBe(true);
    expect(draftUnchanged('codex', stored, { ...draft, tools: ['node'] })).toBe(false);
    const claude = { model: 'claude-sonnet-5-5', policy: 'review' as const, network: 'ask' as const, domains: ['example.com'], trustRuntime: true as const };
    expect(draftOf('claude', claude, true).tools).toBeUndefined();
    expect(draftUnchanged('claude', claude, draftOf('claude', claude, true))).toBe(true);
  });
  it('leaves a new agent\'s tools unset so the editor can propose what this PC offers', () => {
    expect(draftOf('codex').tools).toBeUndefined();
    expect(draftOf('codex', { policy: 'workspace' }).tools).toBeUndefined();
  });
  it('MCP servers (2026-10-13): none unless named, kept exactly, and previewed under contract 4', () => {
    const stored = { model: 'claude-sonnet-5-5', policy: 'workspace' as const, access: 'restricted' as const, mcp: ['maya'], accessContract: 4, trustRuntime: true as const };
    const draft = draftOf('claude', stored, true);
    expect(draft.mcp).toEqual(['maya']);
    expect(draftUnchanged('claude', stored, draft)).toBe(true);
    expect(draftUnchanged('claude', stored, { ...draft, mcp: ['3dsmax', 'maya'] })).toBe(false);
    expect(configFrom('claude', stored, { ...draft, mcp: ['maya', '3dsmax'] }).mcp).toEqual(['3dsmax', 'maya']);
    expect(configFrom('claude', stored, { ...draft, mcp: [] })).not.toHaveProperty('mcp');
    expect(draftOf('claude').mcp).toEqual([]);
    expect(stampedFrom('claude', stored, draft).accessContract).toBe(4);
    expect(stampedFrom('claude', stored, { ...draft, mcp: [] }).accessContract).toBe(2);
  });
});

describe('approved locations in the editor (2026-11-08)', () => {
  it('offers the access this runtime and role take, never a dead read-only choice', () => {
    // Codex Standard Local: reads are not confined, so only writable folders exist; the row\'s first choice was read only
    expect(locationMode(false, true, 'read')).toBe('write');
    expect(locationMode(false, true, 'write')).toBe('write');
    // Claude Project Restricted: both, as chosen
    expect(locationMode(true, true, 'read')).toBe('read');
    expect(locationMode(true, true, 'write')).toBe('write');
    // a role that only reads, where reads are not confined: nothing to add
    expect(locationMode(false, false, 'write')).toBeUndefined();
  });
  it('says why nothing can be added instead of showing a disabled Add', () => {
    const codexStandard = { read: false, write: true, note: 'Extra folders it can write in. In Standard Local it can already read anywhere.' };
    expect(noLocationsReason('review', codexStandard)).toMatch(/Review role doesn't write.*Choose Edit or Test/);
    expect(noLocationsReason('edit', codexStandard)).toBeUndefined();
    expect(noLocationsReason('test', codexStandard)).toBeUndefined();
    const claudeRestricted = { read: true, write: true, note: '' };
    expect(noLocationsReason('review', claudeRestricted)).toBeUndefined();
    const none = { read: false, write: false, note: 'In Project Restricted, Nebula only works in its folder. Standard Local can add folders.' };
    expect(noLocationsReason('edit', none)).toBe(none.note);
  });
  it('Nebula Standard Local (2026-11-08) drafts and stores access, network, approvals and workspace folders', () => {
    const stored = { model: 'gemini-3.8-flash-high', policy: 'workspace' as const, access: 'standard' as const, network: 'on' as const, approvals: 'trusted' as const, locations: [{ path: 'C:\\Dev\\x', write: true }], accessContract: 3, trustRuntime: true as const };
    const draft = draftOf('antigravity', stored, true);
    expect(draft).toMatchObject({ role: 'edit', access: 'standard', network: 'on', approvals: 'trusted', locations: [{ path: 'C:\\Dev\\x', write: true }] });
    expect(draftUnchanged('antigravity', stored, draft)).toBe(true);
    expect(configFrom('antigravity', stored, draft)).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted', locations: [{ path: 'C:\\Dev\\x', write: true }] });
    expect(stampedFrom('antigravity', stored, draft).accessContract).toBe(3);
    // a new Nebula agent still starts in Project Restricted, Within scope
    expect(draftOf('antigravity')).toMatchObject({ access: 'restricted', approvals: 'scoped', network: 'off' });
  });
});
