import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN ACCESS FIXTURES'); } }));
import { describeAccess, effectiveAccess, permissionOptions, toolRowState, widens } from '../../shared/access.js';
import { probeRestricted, restrictedLaunchArgs, RESTRICTED_PROFILE, verifyRestrictedConfig } from '../agents/managed/codex-access.js';
import { NO_DISABLES, profileLaunchArgs, profileOverrides } from '../agents/managed/codex-profile.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeAdapter } from '../agents/managed/contract.js';
import { testApp } from './helpers.js';

/** Filesystem access modes (2026-10-10): what each mode enforces, how Codex's project-only profile is launched and
 * verified, the host self-test's verdicts, and the lifecycle rules (no Claude Standard Local; widening needs a confirm). */
const cleanup: Array<() => void> = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

it('keeps extra writable folders and existing approvals visible when explaining permissions', () => {
  const config = { policy: 'workspace', access: 'standard', approvals: 'scoped', network: 'on', locations: [{ path: 'C:\\extra', write: true }] } as const;
  expect(toolRowState('codex', 'shell', config)?.why).toContain('other folders approved for writing');
  const confined = describeAccess({ provider: 'codex', config: { ...config, access: 'restricted', locations: [...config.locations] }, cwd: 'C:\\work' });
  expect(confined.writes).toEqual(['C:\\work', 'C:\\extra']);
  expect(confined.networkDetail).toContain('folder permissions');
  expect(permissionOptions('codex', 'restricted').network.find(n => n.value === 'on')?.note).toContain('folder permissions');
  expect(toolRowState('claude', 'web', { policy: 'workspace', network: 'ask' })?.why).toContain('earlier approval');
  for (const option of permissionOptions('opencode', 'standard').approvals) expect(option.note).toContain('eligible');
  expect(permissionOptions('opencode', 'standard').approvals.find(x => x.value === 'trusted')?.note).toContain('The app allows each eligible request once, from this conversation or a helper agent it confirms it started.');
});

it('describes each mode by what is enforced, never by what was asked', () => {
  // Claude Standard Local (2026-10-11): its own tools without an operating-system sandbox, described as such.
  const claude = describeAccess({ provider: 'claude', config: { policy: 'workspace', access: 'standard', network: 'ask' }, cwd: 'C:\\w' });
  expect(claude).toMatchObject({ mode: 'standard', reads: 'account', writes: ['C:\\w'], network: 'on', networkMode: 'ask', approvals: 'ask' });
  expect(claude.limits.join(' ')).toMatch(/Commands have no limits/);
  expect(describeAccess({ provider: 'claude', config: { policy: 'workspace' }, cwd: 'C:\\w' })).toMatchObject({ mode: 'restricted', reads: 'folder', network: 'off' });
  // Project Restricted asking for the network: nothing leaves without an approval or a grant, and it has no shell.
  expect(describeAccess({ provider: 'claude', config: { policy: 'review', network: 'ask', domains: ['example.com'] }, cwd: 'C:\\w' })).toMatchObject({ mode: 'restricted', network: 'off', networkMode: 'ask', domains: ['example.com'] });
  expect(describeAccess({ provider: 'claude', config: { policy: 'review', network: 'on' }, cwd: 'C:\\w' })).toMatchObject({ mode: 'restricted', network: 'on', networkMode: 'on' });
  const codex = describeAccess({ provider: 'codex', config: { policy: 'review' }, cwd: 'C:\\w', projectRoot: 'C:\\p' });
  expect(codex).toMatchObject({ mode: 'standard', label: 'Standard Local', reads: 'account', writes: [], projectRoot: 'C:\\p' });
  expect(codex.limits.join(' ')).toMatch(/Reading isn't limited/);
  const confined = describeAccess({ provider: 'codex', config: { policy: 'workspace', access: 'restricted' }, cwd: 'C:\\w' });
  expect(confined).toMatchObject({ mode: 'restricted', label: 'Project Restricted', reads: 'folder', writes: ['C:\\w'] });
  expect(confined.limits.join(' ')).toMatch(/PowerShell starts without a usable folder/);
  expect(confined.limits.join(' ')).toMatch(/No Node.js/);
  expect(effectiveAccess('claude', {})).toBe('restricted');
  expect(effectiveAccess('codex', {})).toBe('standard');
  expect(widens('codex', { policy: 'review', access: 'restricted' }, { policy: 'workspace', access: 'standard' })).toEqual(['reads outside its folder', 'writes in its folder']);
  expect(widens('codex', { policy: 'workspace' }, { policy: 'review', access: 'restricted' })).toEqual([]);
  expect(widens('claude', { policy: 'review', access: 'restricted' }, { policy: 'review', access: 'standard' })).toEqual(['reads outside its folder and runs commands with no Windows sandbox around them']);
  // Network, destinations, locations and fewer confirmations are widenings too (2026-10-11).
  expect(widens('claude', { policy: 'workspace' }, { policy: 'workspace', network: 'ask' })).toEqual(['can ask you for network access']);
  expect(widens('claude', { policy: 'workspace', network: 'on', domains: ['docs.example.com'] }, { policy: 'workspace', network: 'on' })).toEqual(['reaches any website']);
  expect(widens('codex', { policy: 'workspace' }, { policy: 'workspace', locations: [{ path: 'C:\\x', write: true }] })).toEqual(['writes C:\\x']);
  expect(widens('claude', { policy: 'workspace' }, { policy: 'workspace', approvals: 'scoped' })).toEqual(['works inside its limits without asking you each time']);
  expect(widens('codex', { policy: 'workspace', network: 'on' }, { policy: 'workspace', network: 'off' })).toEqual([]);
});

it('launches Codex Project Restricted on its AppContainer backend with a project-only profile, and checks what Codex reports', () => {
  expect(restrictedLaunchArgs(true)).toEqual(['-c', 'windows.sandbox="mxc"', '-c', `default_permissions=${JSON.stringify(RESTRICTED_PROFILE)}`, '-c', `permissions.${RESTRICTED_PROFILE}.filesystem={":minimal"="read",":project_roots"="write"}`, '-c', `permissions.${RESTRICTED_PROFILE}.network={enabled=false}`]);
  const args = profileLaunchArgs(NO_DISABLES, undefined, { write: false });
  expect(args).toContain('windows.sandbox="mxc"'); expect(args).not.toContain('windows.sandbox="unelevated"');
  expect(args).toContain(`permissions.${RESTRICTED_PROFILE}.filesystem={":minimal"="read",":project_roots"="read"}`);
  expect(profileLaunchArgs(NO_DISABLES)).toContain('windows.sandbox="unelevated"');
  expect(profileOverrides(NO_DISABLES, { write: true })).toMatchObject({ windows: { sandbox: 'mxc' }, default_permissions: RESTRICTED_PROFILE, permissions: { [RESTRICTED_PROFILE]: { filesystem: { ':minimal': 'read', ':project_roots': 'write' }, network: { enabled: false } } } });
  const reported = (fsys: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ config: { windows: { sandbox: 'mxc' }, default_permissions: RESTRICTED_PROFILE, permissions: { [RESTRICTED_PROFILE]: { filesystem: { glob_scan_max_depth: null, ...fsys }, network: { enabled: false } } }, ...extra } });
  expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write' }), true)).toBeUndefined();
  expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write' }), false)).toMatch(/permission profile/);
  expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write' }, { default_permissions: undefined }), true)).toMatch(/selected project-only/);
  expect(verifyRestrictedConfig(reported({ ':minimal': 'read', ':project_roots': 'write', ':root': 'read' }), true)).toMatch(/extra filesystem/);
  expect(verifyRestrictedConfig({ config: { ...reported({ ':minimal': 'read', ':project_roots': 'write' }).config, windows: { sandbox: 'unelevated' } } }, true)).toMatch(/AppContainer/);
});

it('requires both app stores denied in the AppContainer launch and thread config of the source workspace', () => {
  const deny = ['C:\\Lattice Aspect\\data', 'C:\\Lattice Aspect\\indexes'];
  const plan = { write: true, deny };
  const args = profileLaunchArgs(NO_DISABLES, undefined, plan);
  const filesystem = { ':minimal': 'read', ':project_roots': 'write', [deny[0]!]: 'deny', [deny[1]!]: 'deny' };
  expect(args).toContain(`permissions.${RESTRICTED_PROFILE}.filesystem={${Object.entries(filesystem).map(([dir, mode]) => `${JSON.stringify(dir)}=${JSON.stringify(mode)}`).join(',')}}`);
  const config = profileOverrides(NO_DISABLES, plan);
  expect(config.permissions?.[RESTRICTED_PROFILE]?.filesystem).toEqual(filesystem);
  expect(verifyRestrictedConfig({ config }, true, [], false, [], deny)).toBeUndefined();
  for (const mode of [undefined, 'read', 'write']) {
    const reported = config.permissions![RESTRICTED_PROFILE].filesystem;
    if (mode === undefined) delete reported[deny[1]!]; else reported[deny[1]!] = mode;
    expect(verifyRestrictedConfig({ config }, true, [], false, [], deny)).toMatch(/protected folder denied/);
  }
  expect(profileOverrides(NO_DISABLES, { write: true }).permissions?.[RESTRICTED_PROFILE]?.filesystem).toEqual({ ':minimal': 'read', ':project_roots': 'write' });
});

/** A stand-in `codex sandbox`: confining (only the -C folder), permissive (everything), broken (nothing runs) or
 * cmd-only (cmd.exe runs but every other program dies at start with 0xC0000142, as measured on a hidden desktop). */
function fakeCodex(mode: 'confine' | 'permissive' | 'broken' | 'cmd-only') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-fake-codex-')); cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'codex.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; import path from 'node:path';
const a = process.argv.slice(2), mode = ${JSON.stringify(mode)};
if (mode === 'broken') { console.error('windows sandbox failed: unavailable'); process.exit(2); }
const root = path.resolve(a[a.indexOf('-C') + 1]), cmd = a.slice(a.indexOf('--') + 1);
const ok = (p) => mode === 'permissive' || path.resolve(p).toLowerCase().startsWith(root.toLowerCase() + path.sep);
if (cmd[0] !== 'cmd.exe') { if (mode === 'cmd-only') process.exit(0xC0000142); process.stdout.write(cmd[cmd.length - 1].replace(/^Write-Output /, '') + '\\n'); process.exit(0); }
const op = cmd[3];
if (op === 'type') { if (!ok(cmd[4])) { console.error('Access is denied.'); process.exit(1); } process.stdout.write(fs.readFileSync(cmd[4])); }
else if (op === 'copy') { if (!ok(cmd[5]) || !ok(cmd[6])) { console.error('Access is denied.'); process.exit(1); } fs.copyFileSync(cmd[5], cmd[6]); }
`);
  return { path: process.execPath, needsShell: false, prefixArgs: [script] };
}

it('offers Project Restricted only when the self-test sees reads and writes outside the folder refused', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-probe-')); cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? '' };
  const pass = await probeRestricted(fakeCodex('confine'), env, root, 20_000);
  expect(pass.ok).toBe(true);
  expect(pass.checks.map(c => [c.check, c.observed])).toEqual([['read inside its folder', 'allowed'], ['start PowerShell inside its folder', 'allowed'], ['read a sibling folder', 'denied'], ['write inside its folder', 'allowed'], ['write a sibling folder', 'denied']]);
  const open = await probeRestricted(fakeCodex('permissive'), env, root, 20_000);
  expect(open.ok).toBe(false);
  expect(open.detail).toMatch(/read a sibling folder was allowed/);
  const broken = await probeRestricted(fakeCodex('broken'), env, root, 20_000);
  expect(broken.ok).toBe(false);
  expect(broken.detail).toMatch(/unavailable/);
  // 2026-11-07: on a hidden desktop cmd.exe ran in the container while PowerShell, Node and Codex's own helper died with
  // 0xC0000142, so the old cmd-only self-test offered Project Restricted and every turn then failed at thread/start.
  const cmdOnly = await probeRestricted(fakeCodex('cmd-only'), env, root, 20_000);
  expect(cmdOnly.ok).toBe(false);
  expect(cmdOnly.checks.find(c => c.check === 'start PowerShell inside its folder')).toMatchObject({ expected: 'allowed', observed: 'denied' });
  expect(cmdOnly.detail).toMatch(/start PowerShell inside its folder was denied/);
  expect(cmdOnly.detail).toMatch(/0xC0000142 .* hidden desktop/);
  expect(fs.readdirSync(root)).toEqual([]);
}, 60000);

it('offers Claude both modes (Standard Local disclosed as unconfined) and makes widening an explicit, separate confirmation', async () => {
  const h = testApp(); void h.ctx.rooms.stop();
  const none: RuntimeAdapter = { id: 'none', start: () => { throw Error('NO TURNS IN THIS TEST'); } };
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: none, codex: none }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const modes = await managed.accessModes('claude');
  expect(modes.find(m => m.mode === 'restricted')).toMatchObject({ available: true });
  expect(modes.find(m => m.mode === 'standard')).toMatchObject({ available: true });
  // Claude Standard Local cannot be kept offline (its shell has no sandbox): network off is refused there, never mislabelled.
  expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', access: 'standard', trustRuntime: true } })).toThrow(/the app can't keep them offline/);
  const claudeStd = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', access: 'standard', network: 'ask', trustRuntime: true } });
  expect(claudeStd.config).toMatchObject({ access: 'standard', network: 'ask', accessContract: 3 });
  const s = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', access: 'restricted', trustRuntime: true } });
  expect(() => managed.configure(s.id, s.configVersion, { ...s.config, access: 'standard' })).toThrow(/reads outside its folder/);
  const wider = managed.configure(s.id, s.configVersion, { ...s.config, access: 'standard' }, true);
  expect(wider.config.access).toBe('standard');
  // Narrowing never needs a confirmation.
  expect(managed.configure(wider.id, wider.configVersion, { ...wider.config, access: 'restricted' }).config.access).toBe('restricted');
});
