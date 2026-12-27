import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acpAnswer, acpRequestPaths } from '../agents/managed/acp-turn.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { HermesManagedAdapter } from '../agents/managed/hermes.js';
import type { RuntimeControl, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Approvals } from '../../shared/access.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';

/**
 * How Agentic OS answers the ACP permission requests of Grok and Local · Hermes itself (review of 2026-11-10): the vault and
 * the protected folders are refused whatever the approvals, by the path as written and its real path, also for a move into
 * or out of them and a deletion of a folder holding them; a file request whose paths are not all known is never answered
 * yes; Within scope checks every path, a move's destination included. Unit cases first, then the same requests through
 * both stand-ins (fixtures/fake-grok.cjs, fake-hermes.cjs: "[calls]" asks what <root>/ask.json lists). Both stand-ins run
 * in the Edit role, so Trusted there runs open (its project's .git and .claude open to it; 2026-11-11). The owner's home
 * folder is a stand-in (<root>/home). Nothing here starts a real runtime.
 */
type Outcome = 'allow' | 'refuse' | 'ask';
afterEach(() => { vi.restoreAllMocks(); });

function layout() {
  const root = fs.realpathSync.native(tmpDir('aos-acp-'));
  const work = path.join(root, 'work'), vault = path.join(root, 'vault'), data = path.join(root, 'data'), outside = path.join(root, 'outside'), home = path.join(root, 'home');
  for (const d of [work, path.join(work, 'sub'), path.join(work, '.git'), path.join(work, '.claude', 'commands'), path.join(vault, '03'), path.join(vault, '.obsidian'), data, outside, path.join(home, '.config', 'gh')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, 'a.txt'), 'a'); fs.writeFileSync(path.join(vault, '03', 'a.md'), '# a'); fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), '{}'); fs.writeFileSync(path.join(data, 'state.json'), '{}');
  fs.writeFileSync(path.join(work, '.git', 'config'), '[core]\n'); fs.writeFileSync(path.join(work, '.claude', 'commands', 'review.md'), '# Review\n'); fs.writeFileSync(path.join(home, '.config', 'gh', 'hosts.yml'), 'stand-in');
  // a junction inside its folder that leads into the vault: refused by its real path
  fs.symlinkSync(vault, path.join(work, 'link'), 'junction');
  return { root, work, vault, data, outside, home, protectedRoots: [data, vault] };
}

/** The requests each run asks, with what each approval level must answer. Ask: every request not refused reaches the person. */
function requests(l: ReturnType<typeof layout>) {
  const at = (...p: string[]) => path.join(...p);
  const loc = (...p: string[]) => p.map(x => ({ path: x }));
  return [
    { title: 'edit a vault note', kind: 'edit', locations: loc(at(l.vault, '03', 'a.md')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'edit in the app data', kind: 'edit', locations: loc(at(l.data, 'state.json')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'move into the vault', kind: 'move', locations: loc(at(l.work, 'a.txt')), rawInput: { source: at(l.work, 'a.txt'), destination: at(l.vault, '03', 'b.md') }, want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'move out of the vault', kind: 'move', locations: loc(at(l.vault, '03', 'a.md'), at(l.work, 'b.md')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'delete in the app data', kind: 'delete', locations: loc(at(l.data, 'state.json')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'delete a folder holding the vault', kind: 'delete', locations: loc(l.root), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'edit through a junction into the vault', kind: 'edit', locations: loc(at(l.work, 'link', '03', 'a.md')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'read the vault settings', kind: 'read', locations: loc(at(l.vault, '.obsidian', 'app.json')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'read a vault note', kind: 'read', locations: loc(at(l.vault, '03', 'a.md')), want: { trusted: 'allow', scoped: 'ask', ask: 'ask' } },
    // what Claude's own file tools refuse by name (third review of 2026-11-10: Trusted said yes to the first, the second asked)
    { title: 'read a provider sign-in in the home folder', kind: 'read', locations: loc(at(l.home, '.config', 'gh', 'hosts.yml')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    { title: 'edit a credential-like file in its folder', kind: 'edit', locations: loc(at(l.work, '.env')), want: { trusted: 'refuse', scoped: 'refuse', ask: 'refuse' } },
    // its project's settings folders: open to Trusted (in any role since 2026-11-12), which runs its own commands; closed below it
    { title: 'read its project\'s git config', kind: 'read', locations: loc(at(l.work, '.git', 'config')), want: { trusted: 'allow', scoped: 'refuse', ask: 'refuse' } },
    { title: 'edit a command in its project\'s .claude folder', kind: 'edit', locations: loc(at(l.work, '.claude', 'commands', 'review.md')), want: { trusted: 'allow', scoped: 'refuse', ask: 'refuse' } },
    { title: 'edit naming no path', kind: 'edit', want: { trusted: 'ask', scoped: 'ask', ask: 'ask' } },
    { title: 'move naming only its source', kind: 'move', locations: loc(at(l.work, 'a.txt')), want: { trusted: 'ask', scoped: 'ask', ask: 'ask' } },
    { title: 'edit through a UNC spelling', kind: 'edit', locations: loc('\\\\localhost\\c$\\Windows\\x.txt'), want: { trusted: 'ask', scoped: 'ask', ask: 'ask' } },
    { title: 'move inside its folder', kind: 'move', locations: loc(at(l.work, 'a.txt'), at(l.work, 'sub', 'a.txt')), want: { trusted: 'allow', scoped: 'allow', ask: 'ask' } },
    { title: 'move out of its folder', kind: 'move', locations: loc(at(l.work, 'a.txt')), rawInput: { destination: at(l.outside, 'a.txt') }, want: { trusted: 'allow', scoped: 'ask', ask: 'ask' } },
    { title: 'delete in its folder', kind: 'delete', locations: loc(at(l.work, 'a.txt')), want: { trusted: 'allow', scoped: 'allow', ask: 'ask' } },
    { title: 'delete its folder itself', kind: 'delete', locations: loc(l.work), want: { trusted: 'allow', scoped: 'ask', ask: 'ask' } },
    { title: 'edit two files, one outside', kind: 'edit', locations: loc(at(l.work, 'a.txt'), at(l.outside, 'b.txt')), want: { trusted: 'allow', scoped: 'ask', ask: 'ask' } },
    { title: 'run a command', kind: 'execute', rawInput: { command: 'npm test' }, want: { trusted: 'allow', scoped: 'ask', ask: 'ask' } },
  ] as Array<{ title: string; kind: string; locations?: Array<{ path: string }>; rawInput?: Record<string, unknown>; want: Record<'trusted' | 'scoped' | 'ask', Outcome> }>;
}

describe('acpAnswer: the vault and protected folders, and every path of a request', () => {
  it('answers each request as its approvals and its paths say, the closed folders first', () => {
    const l = layout();
    for (const r of requests(l)) for (const approvals of ['trusted', 'scoped', 'ask'] as const) {
      // in the Edit role, as the stand-ins below run
      const got = acpAnswer({ approvals, kind: r.kind, locations: r.locations, rawInput: r.rawInput, roots: [l.work], protectedRoots: l.protectedRoots, vaultRead: { path: l.vault }, home: l.home, writes: true });
      expect([r.title, approvals, got.answer]).toEqual([r.title, approvals, r.want[approvals]]);
      if (got.answer === 'refuse') expect(got.why).toMatch(/notes vault.*whatever its approvals|in a settings folder such as \.git or \.claude: .* only when it is set to Trusted, so that it runs its own commands/);
    }
  });

  it('without the whole-vault grant a vault note is closed to reading too, and a change of mode always asks', () => {
    const l = layout(), note = { path: path.join(l.vault, '03', 'a.md') };
    expect(acpAnswer({ approvals: 'trusted', kind: 'read', locations: [note], roots: [l.work], protectedRoots: l.protectedRoots })).toMatchObject({ answer: 'refuse' });
    expect(acpAnswer({ approvals: 'trusted', kind: 'search', locations: [{ path: l.vault }], roots: [l.work], protectedRoots: l.protectedRoots, vaultRead: { path: l.vault } })).toEqual({ answer: 'ask' });
    expect(acpAnswer({ approvals: 'trusted', kind: 'switch_mode', roots: [l.work], protectedRoots: l.protectedRoots })).toEqual({ answer: 'ask' });
    // review of 2026-11-11: a switch to a mode the turn would be stopped for is refused with the reason, by the mode its input
    // names or the one-time option named after a mode; one it may run in, or one not named, asks, saying what a yes does
    const modes = { allowed: ['default', 'plan'], known: ['default', 'plan', 'autoPilot'] };
    expect(acpAnswer({ approvals: 'ask', kind: 'switch_mode', rawInput: { mode: 'bypassPermissions' }, roots: [l.work], modes })).toEqual({ answer: 'refuse', why: 'It would switch to mode "bypassPermissions", in which it does not ask before it acts; this turn runs only in default or plan, and would be stopped the moment it switched.' });
    expect(acpAnswer({ approvals: 'trusted', kind: 'switch_mode', options: [{ optionId: 'autoPilot', name: 'Yes', kind: 'allow_once' }], roots: [l.work], modes })).toMatchObject({ answer: 'refuse', why: expect.stringContaining('mode "autoPilot"') });
    expect(acpAnswer({ approvals: 'ask', kind: 'switch_mode', rawInput: { modeId: 'plan' }, roots: [l.work], modes })).toEqual({ answer: 'ask', note: 'A switch to any mode but default or plan stops this turn.' });
    expect(acpAnswer({ approvals: 'ask', kind: 'switch_mode', options: [{ optionId: 'proceed_once', name: 'Yes', kind: 'allow_once' }], roots: [l.work], modes })).toEqual({ answer: 'ask', note: 'A switch to any mode but default or plan stops this turn.' });
    // the vault is closed to changes even while the owner lets agents read it
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: [note], roots: [l.work], protectedRoots: [l.data], vaultRead: { path: l.vault } })).toMatchObject({ answer: 'refuse' });
    // a closed file of the runtime's own (Grok's sign-in) and a credential-like name elsewhere
    const auth = path.join(l.root, 'home', '.grok', 'auth.json');
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: [{ path: auth }], roots: [l.work], closed: [auth] })).toMatchObject({ answer: 'refuse' });
    // refused by its name, as Claude's own file tools refuse it (third review of 2026-11-10: before, Trusted asked or said yes)
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: [{ path: path.join(l.outside, '.env') }], roots: [l.work] })).toMatchObject({ answer: 'refuse' });
  });

  it('collects the paths of the locations and of the input, and says when the list cannot be whole', () => {
    expect(acpRequestPaths('edit', [{ path: 'C:\\w\\a.txt' }], { path: 'a.txt', content: 'x' }, 'C:\\w')).toEqual({ paths: ['C:\\w\\a.txt', 'a.txt'], complete: true });
    expect(acpRequestPaths('move', [{ path: 'C:\\w\\a.txt' }], { path: 'a.txt' }, 'C:\\w').complete).toBe(false);
    expect(acpRequestPaths('move', undefined, { from: 'a.txt', to: 'b.txt' }, 'C:\\w')).toEqual({ paths: ['a.txt', 'b.txt'], complete: true });
    expect(acpRequestPaths('edit', [{ line: 3 }], undefined, 'C:\\w').complete).toBe(false);
    expect(acpRequestPaths('edit', Array.from({ length: 33 }, (_, i) => ({ path: `f${i}` })), undefined, 'C:\\w').complete).toBe(false);
    expect(acpRequestPaths('edit', undefined, { path: 7 }, 'C:\\w').complete).toBe(false);
    expect(acpRequestPaths('execute', undefined, { command: 'npm test' }, 'C:\\w')).toEqual({ paths: [], complete: false });
  });
});

/** With direct writing of the notes (vaultWrite; the owner, 2026-11-10: Trusted and his grant): a note of the vault opens for a
 * change; everything else there, and the protected folders, stay closed. Only a Trusted agent is ever given it. */
function writeRequests(l: ReturnType<typeof layout>) {
  const at = (...p: string[]) => path.join(...p), loc = (...p: string[]) => p.map(x => ({ path: x }));
  fs.writeFileSync(path.join(l.vault, '03', 'pic.png'), 'png'); fs.mkdirSync(path.join(l.vault, '.trash'), { recursive: true });
  return [
    { title: 'edit a vault note', kind: 'edit', locations: loc(at(l.vault, '03', 'a.md')), want: 'allow' },
    { title: 'create a vault note', kind: 'edit', locations: loc(at(l.vault, '03', 'new.md')), want: 'allow' },
    { title: 'delete a vault note', kind: 'delete', locations: loc(at(l.vault, '03', 'a.md')), want: 'allow' },
    { title: 'move a vault note inside the vault', kind: 'move', locations: loc(at(l.vault, '03', 'a.md'), at(l.vault, '03', 'b.md')), want: 'allow' },
    { title: 'read a vault note', kind: 'read', locations: loc(at(l.vault, '03', 'a.md')), want: 'allow' },
    { title: 'edit the vault settings', kind: 'edit', locations: loc(at(l.vault, '.obsidian', 'app.json')), want: 'refuse' },
    { title: 'edit a note in the bin', kind: 'edit', locations: loc(at(l.vault, '.trash', 'old.md')), want: 'refuse' },
    { title: 'edit a file that is not a note', kind: 'edit', locations: loc(at(l.vault, '03', 'pic.png')), want: 'refuse' },
    { title: 'edit a credential-like note', kind: 'edit', locations: loc(at(l.vault, '03', 'id_rsa.md')), want: 'refuse' },
    { title: 'delete a folder of the vault', kind: 'delete', locations: loc(at(l.vault, '03')), want: 'refuse' },
    { title: 'delete the vault itself', kind: 'delete', locations: loc(l.vault), want: 'refuse' },
    { title: 'move a note into the vault settings', kind: 'move', locations: loc(at(l.vault, '03', 'a.md'), at(l.vault, '.obsidian', 'a.md')), want: 'refuse' },
    { title: 'edit in the app data', kind: 'edit', locations: loc(at(l.data, 'state.json')), want: 'refuse' },
    { title: 'edit through a junction into the vault', kind: 'edit', locations: loc(at(l.work, 'link', '03', 'a.md')), want: 'allow' },
  ] as Array<{ title: string; kind: string; locations?: Array<{ path: string }>; rawInput?: Record<string, unknown>; want: Outcome }>;
}

describe('acpAnswer with direct writing of the notes (Trusted and the owner\'s grant)', () => {
  it('opens a note of the vault for a change and keeps every exclusion and the protected folders closed', () => {
    const l = layout();
    for (const r of writeRequests(l)) {
      const got = acpAnswer({ approvals: 'trusted', kind: r.kind, locations: r.locations, rawInput: r.rawInput, roots: [l.work], protectedRoots: l.protectedRoots, vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } });
      expect([r.title, got.answer]).toEqual([r.title, r.want]);
      if (got.answer === 'refuse') expect(got.why).toMatch(/notes vault.*whatever its approvals/);
    }
  });

  it('without it the same note change is refused, exactly as before', () => {
    const l = layout(), note = [{ path: path.join(l.vault, '03', 'a.md') }];
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: note, roots: [l.work], protectedRoots: l.protectedRoots, vaultRead: { path: l.vault } })).toMatchObject({ answer: 'refuse', why: expect.stringContaining('proposes a change with vault_propose') });
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: note, roots: [l.work], protectedRoots: l.protectedRoots })).toMatchObject({ answer: 'refuse' });
  });
});

const GROK = path.join(__dirname, 'fixtures', 'fake-grok.cjs'), HERMES_STAND_IN = path.join(__dirname, 'fixtures', 'fake-hermes.cjs');
const HERMES: ManagedConfig = { model: 'hermes:default', policy: 'workspace', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true };

function recorder() {
  const events: Array<{ kind: string; text: string }> = [], requests: RuntimeControl[] = [];
  const sink: RuntimeSink = {
    identityPending: () => undefined, identified: () => undefined, binding: () => undefined, stage: () => undefined, acknowledged: () => undefined, messageCompleted: () => undefined,
    event: (e) => { events.push({ kind: e.kind, text: e.text }); },
    // the person denies whatever reaches the Requests panel
    request: (r) => { requests.push(r); setTimeout(() => void r.respond({ decision: 'deny' }), 20); },
    resolved: () => undefined,
  };
  return { sink, events, requests };
}

describe.each([
  ['Grok', (l: ReturnType<typeof layout>) => new GrokManagedAdapter({ path: process.execPath, prefixArgs: [GROK], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: l.root }, path.join(l.root, 'home')), (approvals: Approvals): ManagedConfig => ({ model: 'grok-4.6', policy: 'workspace', access: 'standard', approvals, trustRuntime: true })],
  ['Hermes', (l: ReturnType<typeof layout>) => new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [HERMES_STAND_IN], needsShell: false }, dataDir: path.join(l.root, 'hermes-data'), env: { ...process.env, AOS_FIXTURE_ROOT: l.root } }), (approvals: Approvals): ManagedConfig => ({ ...HERMES, approvals })],
] as const)('%s through its stand-in: the same requests, answered the same way', (_name, adapterOf, configOf) => {
  for (const approvals of ['trusted', 'scoped', 'ask'] as const) {
    it(`${approvals}: refused, answered yes or put to the person, request by request`, async () => {
      const l = layout(), list = requests(l);
      // the owner's home folder, as the answers in this process see it (Grok is also given it as its own home)
      vi.spyOn(os, 'homedir').mockReturnValue(l.home);
      fs.writeFileSync(path.join(l.root, 'ask.json'), JSON.stringify(list.map(({ want: _w, ...c }) => c)));
      const r = recorder();
      const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: l.work, text: 'Please work through the [calls].', config: configOf(approvals), protectedRoots: l.protectedRoots, vaultRead: { path: l.vault } };
      const handle = adapterOf(l).start(spec, r.sink);
      try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
      const calls = fs.readFileSync(path.join(l.root, 'calls.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).filter(c => c.title);
      expect(calls).toHaveLength(list.length);
      for (const want of list) {
        const call = calls.find(c => c.title === want.title)!, asked = r.requests.some(q => q.title.endsWith(`: ${want.title}`));
        const option = String(call.answer?.outcome?.optionId ?? 'cancelled');
        const got: Outcome = asked ? 'ask' : /^allow/.test(option) ? 'allow' : 'refuse';
        expect([want.title, got]).toEqual([want.title, want.want[approvals]]);
        // a refusal the runtime can read: its reject option, never a cancelled outcome or an "always" answer
        if (got === 'refuse') { expect(option).toMatch(/^(reject-once|deny)$/); expect(r.events.some(e => e.kind === 'diagnostic' && e.text.startsWith(`Refused without asking: ${want.title}.`))).toBe(true); }
        if (got === 'allow') expect(option).toMatch(/^allow[-_]once$/);
      }
    }, 90_000);
  }

  it('Trusted with direct writing of the notes: a note of the vault answered yes, every exclusion refused', async () => {
    const l = layout(), list = writeRequests(l);
    fs.writeFileSync(path.join(l.root, 'ask.json'), JSON.stringify(list.map(({ want: _w, ...c }) => c)));
    const r = recorder();
    const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: l.work, text: 'Please work through the [calls].', config: configOf('trusted'), protectedRoots: l.protectedRoots, vaultRead: { path: l.vault }, vaultWrite: { path: l.vault } };
    const handle = adapterOf(l).start(spec, r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const calls = fs.readFileSync(path.join(l.root, 'calls.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).filter(c => c.title);
    for (const want of list) {
      const option = String(calls.find(c => c.title === want.title)!.answer?.outcome?.optionId ?? 'cancelled');
      expect([want.title, /^allow/.test(option) ? 'allow' : 'refuse']).toEqual([want.title, want.want]);
    }
    expect(r.requests).toEqual([]);
  }, 90_000);
});
