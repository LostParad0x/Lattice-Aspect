import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { NO_DISABLES, profileLaunchArgs, readDisables, subscriptionProfile } from '../agents/managed/codex-profile.js';
import { bundledClaudeBinary, claudeSubscriptionProfile, selectedClaudeEnvironment, validateClaudeRuntimeProfile } from '../agents/managed/claude-preflight.js';

/** The everyday subscription profiles (2026-10-10): the user's own homes and sign-ins, restricted per session. */
it('Codex discovery keeps names only and switches the user\'s MCP servers, plugins and skills off for the session', () => {
  const config = { config: { mcp_servers: { blender: { command: 'python', env: { TOKEN: 'never-kept' } }, 'fusion_360': { url: 'http://127.0.0.1:27182/mcp' } }, model: 'x' } };
  const plugins = { marketplaces: [{ name: 'openai-curated', plugins: [{ name: 'github', installed: true, enabled: true }, { name: 'idle', installed: true, enabled: false }] }, { name: 'local', plugins: [{ id: 'tools@local', installed: true, enabled: true }] }], marketplaceLoadErrors: [] };
  const skills = { data: [{ cwd: 'C:\\work', skills: [{ name: 'hatch-pet', enabled: true }, { name: 'find-skills', enabled: true }, { name: 'off', enabled: false }], errors: [] }] };
  const d = readDisables(config, plugins, skills);
  expect(d).toEqual({ mcp: ['blender', 'fusion_360'], plugins: ['github@openai-curated', 'tools@local'], skills: ['find-skills', 'hatch-pet'] });
  expect(JSON.stringify(d)).not.toContain('never-kept');
  const args = profileLaunchArgs(d).join(' ');
  expect(args).toContain('windows.sandbox="unelevated"');
  expect(args).toContain('notify=[]');
  expect(args).toContain('forced_login_method="chatgpt"');
  expect(args).toContain('features.code_mode_host=true');
  expect(args).toContain('features.plugins=false');
  expect(args).toContain('mcp_servers.blender.enabled=false');
  expect(args).toContain('plugins.github@openai-curated.enabled=false');
  expect(args).toContain('skills.config=[{name="find-skills",enabled=false},{name="hatch-pet",enabled=false}]');
  // The user's own sign-in store and project instructions are left as Codex normally uses them.
  expect(args).not.toContain('cli_auth_credentials_store');
  expect(args).not.toContain('project_doc_max_bytes');
  expect(profileLaunchArgs(NO_DISABLES).at(-3)).toBe('app-server');
  expect(() => readDisables({ config: { mcp_servers: { 'bad name': {} } } }, plugins, skills)).toThrow(/cannot switch off safely/);
});

it('the profiles use the user\'s own homes, never an artificial one, and Claude prefers the CLI bundled with the SDK', () => {
  expect(subscriptionProfile({}).home).toBe(path.resolve(path.join(os.homedir(), '.codex')));
  expect(subscriptionProfile({ CODEX_HOME: 'D:\\codex-home' }).home).toBe(path.resolve('D:\\codex-home'));
  const claude = claudeSubscriptionProfile({});
  expect(claude).toMatchObject({ home: path.resolve(path.join(os.homedir(), '.claude')), userHome: path.resolve(os.homedir()) });
  expect(claude.executableSha256).toBeUndefined();
  const bundled = bundledClaudeBinary();
  if (bundled) { expect(fs.existsSync(bundled.path)).toBe(true); expect(bundled.needsShell).toBe(false); }
  const env = selectedClaudeEnvironment({ PATH: 'x', ANTHROPIC_API_KEY: 'never' }, { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' }, { ...claude, home: os.tmpdir(), userHome: os.tmpdir() });
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CONFIG_DIR).toBe(os.tmpdir());
});

it('Claude catalog keeps the named model the "Default" alias resolves to', async () => {
  const { claudeCatalog } = await import('../agents/managed/claude.js');
  const rows = [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: '' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '' },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: '' },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1 again', description: '' },
  ];
  expect(claudeCatalog(rows).map(m => [m.id, m.label])).toEqual([['claude-opus-5-5', 'Opus 5.5 (default)'], ['claude-fable-5-1', 'Fable 5.1']]);
});

/** A folder's short form (JOHNSM~1), where the drive still makes them. */
function shortFormOf(dir: string): string | undefined {
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${dir}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 10_000 });
  const s = r.stdout?.trim();
  return s && /~\d/.test(s) && fs.existsSync(s) ? s : undefined;
}
it.runIf(process.platform === 'win32')('a temporary folder Windows spells in its short form, as for a long account name or one with a space, is accepted by its real name (2026-12-23)', () => {
  const temp = path.join(tmpDir('aos-short-'), 'John Smithson', 'Temp');
  fs.mkdirSync(temp, { recursive: true });
  const short = shortFormOf(temp), was = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  if (!short) return; // short names are switched off on this drive, so Windows never writes one here
  try {
    process.env.TEMP = process.env.TMP = short;
    expect(os.tmpdir()).toMatch(/~\d/);
    const profile = claudeSubscriptionProfile({ CLAUDE_CONFIG_DIR: temp });
    expect(profile.tempDir).toBe(path.join(fs.realpathSync.native(temp), 'agentic-os-claude'));
    expect(() => validateClaudeRuntimeProfile(profile)).not.toThrow();
    // a spelling that reaches the check some other way is still refused, and the message names the folder
    expect(() => validateClaudeRuntimeProfile({ ...profile, tempDir: path.join(short, 'agentic-os-claude') })).toThrow(/can’t use the folder .*~\d/);
  } finally { Object.assign(process.env, was); }
});
