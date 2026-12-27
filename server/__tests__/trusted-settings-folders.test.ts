import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acpAnswer } from '../agents/managed/acp-turn.js';
import { canonicalClaudeInput, claudeRunsOpen, claudeToolAllowed, GREP_NAME_EXCLUDES, GREP_SECRET_EXCLUDES, SETTINGS_FOLDERS_CLOSED } from '../agents/managed/claude.js';
import { settingsFolderRefused } from '../agents/managed/path-policy.js';
import type { RuntimeSpec } from '../agents/managed/contract.js';
import type { Approvals } from '../../shared/access.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { tmpDir } from './helpers.js';

// A project's own settings folders (.git, .claude, .config and the like) for an agent that runs open (2026-11-11, from
// The owner’s standing rule that his own agents run open): set to Trusted in a role that writes, it runs its own commands
// unconfined and could read them anyway, so the app's file tools open them too, for Claude's tools and in Grok's and
// Hermes' answers alike. Only the credential stores themselves (the home folder's own, the app's protected folders),
// credential-like names and hard links stay closed, at every level. A confined agent (Ask every time, Within scope, or
// Trusted in the Review role) is refused them as before, and told why in one line. Temporary folders only; the home
// folder is a stand-in. The same requests through Grok's and Hermes' stand-ins: acp-permissions.test.ts.
const WIN = process.platform === 'win32';
afterEach(() => { vi.restoreAllMocks(); });
const put = (file: string, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const whyOf = (a: ReturnType<typeof acpAnswer>) => ('why' in a ? a.why : '');

function layout() {
  const root = fs.realpathSync.native(tmpDir('aos-settings-'));
  const at = (...p: string[]) => path.join(root, ...p);
  const l = { root, work: at('work'), other: at('other'), data: at('data'), home: at('home') };
  const files = {
    gitConfig: path.join(l.work, '.git', 'config'), command: path.join(l.work, '.claude', 'commands', 'review.md'), projectConfig: path.join(l.work, '.config', 'tool.json'),
    otherGit: path.join(l.other, '.git', 'config'), src: path.join(l.work, 'src', 'a.ts'),
    env: path.join(l.work, '.env'), gitCredentials: path.join(l.work, '.git-credentials'), pageKey: path.join(l.data, 'page.key'),
    gh: path.join(l.home, '.config', 'gh', 'hosts.yml'), sshConfig: path.join(l.home, '.ssh', 'config'), claudeSettings: path.join(l.home, '.claude', 'settings.json'),
  };
  put(files.gitConfig, '[core]\n\trepositoryformatversion = 0\n'); put(files.command, '# Review\n'); put(files.projectConfig, '{}'); put(files.otherGit, '[core]\n'); put(files.src, 'export {}');
  put(files.env, 'A=1'); put(files.gitCredentials, 'stand-in'); put(files.pageKey, 'stand-in'); put(files.gh, 'stand-in'); put(files.sshConfig, 'Host x'); put(files.claudeSettings, '{}');
  const protectedRoots = [l.data, path.join(l.home, '.claude')];
  const searchProtected = [{ path: l.data, what: 'Lattice Aspect\'s data' }, { path: path.join(l.home, '.claude'), what: 'Claude\'s settings and sign-in' }];
  const claude = (approvals: Approvals, policy: 'workspace' | 'review' = 'workspace'): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: l.work, text: 'x', config: { model: 'm', policy, access: 'standard', approvals, network: 'on', trustRuntime: true } as ManagedConfig, protectedRoots, searchProtected });
  const acp = (approvals: Approvals, writes: boolean, kind: string, where: string) => acpAnswer({ approvals, kind, locations: [{ path: where }], roots: [l.work], protectedRoots, searchProtected, home: l.home, writes });
  return { ...l, files, claude, acp };
}
/** A file of the project with a second hard link, and a junction in the project to the home folder's .config (Windows). */
function links(l: ReturnType<typeof layout>): { linked?: string; viaJunction?: string } {
  const out: { linked?: string; viaJunction?: string } = {};
  try { fs.linkSync(l.files.src, path.join(l.work, 'src', 'b.ts')); out.linked = path.join(l.work, 'src', 'b.ts'); } catch { /* no hard links here */ }
  try { fs.symlinkSync(path.join(l.home, '.config'), path.join(l.work, 'cfg'), 'junction'); out.viaJunction = path.join(l.work, 'cfg', 'gh', 'hosts.yml'); } catch { /* no junctions here */ }
  return out;
}

describe('the rule: a settings folder is refused to an agent that runs open only as a credential store', () => {
  it('confined: wherever it is; open: only inside the home folder\'s own credential folders', () => {
    const l = layout();
    for (const p of [l.files.gitConfig, l.files.command, l.files.otherGit]) { expect(settingsFolderRefused(p, false, l.home)).toBe(true); expect(settingsFolderRefused(p, true, l.home)).toBe(false); }
    for (const p of [l.files.gh, l.files.sshConfig, l.files.claudeSettings]) expect(settingsFolderRefused(p, true, l.home)).toBe(true);
    expect(settingsFolderRefused(l.files.src, false, l.home)).toBe(false);
  });
});

describe('Claude\'s file tools', () => {
  it('Trusted in a role that writes: its project\'s .git and .claude are read, searched, listed and edited, and another project\'s are read', () => {
    const l = layout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const s = l.claude('trusted');
    expect(claudeRunsOpen(s)).toBe(true);
    for (const file of [l.files.gitConfig, l.files.command, l.files.projectConfig, l.files.otherGit]) expect(claudeToolAllowed(s, 'Read', { file_path: file }), file).toBeUndefined();
    expect(claudeToolAllowed(s, 'Edit', { file_path: l.files.command, old_string: 'Review', new_string: 'Review it' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Write', { file_path: path.join(l.work, '.claude', 'commands', 'new.md'), content: '# New\n' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'core', path: path.join(l.work, '.git') })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'Review', path: l.work, glob: '.claude/**' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '.claude/commands/*.md', path: l.work })).toBeUndefined();
    // a Grep of its folder leaves out the credential-like names only
    expect(canonicalClaudeInput(s, 'Grep', { pattern: 'core', path: l.work }).glob).toBe(GREP_SECRET_EXCLUDES.join(' '));
  });

  it('Trusted in a role that writes is still refused the home folder\'s credential stores, credential-like names, the app\'s data and a hard link', () => {
    const l = layout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    const s = l.claude('trusted'), more = links(l);
    for (const file of [l.files.gh, l.files.sshConfig, l.files.claudeSettings, l.files.env, l.files.gitCredentials, l.files.pageKey, ...(more.viaJunction ? [more.viaJunction] : []), ...(more.linked ? [more.linked, l.files.src] : [])]) {
      const why = claudeToolAllowed(s, 'Read', { file_path: file });
      expect(why, file).toBeDefined();
      expect(why, file).not.toBe(SETTINGS_FOLDERS_CLOSED);
    }
    expect(claudeToolAllowed(s, 'Edit', { file_path: l.files.env, old_string: 'A', new_string: 'B' })).toBeDefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '.ssh/*', path: l.work })).toBeDefined();
    expect(claudeToolAllowed(s, 'Glob', { pattern: '**/*', path: l.home })).toMatch(/^This folder holds /);
    expect(claudeToolAllowed(s, 'Grep', { pattern: 'token', path: path.join(l.home, '.config') })).toBeDefined();
  });

  it('a confined agent (Ask every time, Within scope, in any role) is refused them, and told why in one line; a Trusted reviewer runs open as its Edit role does (2026-11-12)', () => {
    const l = layout();
    vi.spyOn(os, 'homedir').mockReturnValue(l.home);
    expect(claudeRunsOpen(l.claude('trusted', 'review'))).toBe(true);
    expect(claudeToolAllowed(l.claude('trusted', 'review'), 'Read', { file_path: l.files.gitConfig })).toBeUndefined();
    for (const [approvals, policy] of [['ask', 'workspace'], ['scoped', 'workspace'], ['scoped', 'review'], ['ask', 'review']] as const) {
      const s = l.claude(approvals, policy), at = `${approvals}/${policy}`;
      expect(claudeRunsOpen(s), at).toBe(false);
      for (const file of [l.files.gitConfig, l.files.command, l.files.otherGit]) expect(claudeToolAllowed(s, 'Read', { file_path: file }), `${at}: ${file}`).toBe(SETTINGS_FOLDERS_CLOSED);
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'core', path: path.join(l.work, '.git') }), at).toBe(SETTINGS_FOLDERS_CLOSED);
      expect(claudeToolAllowed(s, 'Grep', { pattern: 'Review', path: l.work, glob: '.claude/**' }), at).toBe(SETTINGS_FOLDERS_CLOSED);
      expect(claudeToolAllowed(s, 'Glob', { pattern: '.claude/commands/*.md', path: l.work }), at).toBe(SETTINGS_FOLDERS_CLOSED);
      expect(canonicalClaudeInput(s, 'Grep', { pattern: 'core', path: l.work }).glob, at).toBe(GREP_NAME_EXCLUDES.join(' '));
      // a credential store is told the general reason, and its plain files are read as before
      expect(claudeToolAllowed(s, 'Read', { file_path: l.files.gh }), at).toBeDefined();
      expect(claudeToolAllowed(s, 'Read', { file_path: l.files.gh }), at).not.toBe(SETTINGS_FOLDERS_CLOSED);
      expect(claudeToolAllowed(s, 'Read', { file_path: l.files.src }), at).toBeUndefined();
    }
    expect(claudeToolAllowed(l.claude('scoped'), 'Edit', { file_path: l.files.command, old_string: 'Review', new_string: 'x' })).toBe(SETTINGS_FOLDERS_CLOSED);
    expect(SETTINGS_FOLDERS_CLOSED).not.toMatch(/\n/);
  });
});

describe('Grok\'s and Hermes\' answers (acpAnswer; the same through their stand-ins in acp-permissions.test.ts)', () => {
  it('Trusted in a role that writes: its project\'s settings folders are answered yes; the stores, credential-like names, the data and a hard link refused', () => {
    const l = layout(), more = links(l);
    for (const kind of ['read', 'search', 'edit']) for (const file of [l.files.gitConfig, l.files.command, l.files.projectConfig, l.files.otherGit]) expect([kind, file, l.acp('trusted', true, kind, file).answer]).toEqual([kind, file, 'allow']);
    expect(l.acp('trusted', true, 'search', path.join(l.work, '.git')).answer).toBe('allow');
    for (const kind of ['read', 'edit', 'delete']) for (const file of [l.files.gh, l.files.sshConfig, l.files.claudeSettings, l.files.env, l.files.gitCredentials, l.files.pageKey, ...(more.viaJunction ? [more.viaJunction] : []), ...(more.linked ? [more.linked] : [])]) {
      expect([kind, file, l.acp('trusted', true, kind, file).answer]).toEqual([kind, file, 'refuse']);
    }
    expect(whyOf(l.acp('trusted', true, 'read', l.files.gh))).toMatch(/a credential folder of your home folder/);
  });

  it('a confined agent (Within scope, Ask every time, or Trusted without its editing role\'s tools) is refused them in one plain line; its plain files are answered as before', () => {
    const l = layout();
    for (const [approvals, writes] of [['scoped', true], ['ask', true], ['trusted', false]] as const) {
      for (const [kind, file] of [['read', l.files.gitConfig], ['read', l.files.command], ['edit', l.files.command], ['search', path.join(l.work, '.git')]] as const) {
        const a = l.acp(approvals, writes, kind, file);
        expect([approvals, kind, file, a.answer]).toEqual([approvals, kind, file, 'refuse']);
        expect(whyOf(a)).toBe(`It names ${file}, in a settings folder such as .git or .claude: Lattice Aspect opens those to an agent's file tools only when it is set to Trusted, so that it runs its own commands, since it could read them that way anyway.`);
      }
      expect(whyOf(l.acp(approvals, writes, 'read', l.files.gh))).toMatch(/a credential folder of your home folder/);
    }
    expect(l.acp('scoped', true, 'read', l.files.src).answer).toBe('allow');
    expect(l.acp('ask', true, 'read', l.files.src).answer).toBe('ask');
    expect(l.acp('trusted', false, 'read', l.files.src).answer).toBe('allow');
  });

  it.skipIf(!WIN)('a junction in the project to the home folder\'s .config is refused by its real path, at every level', () => {
    const l = layout(), more = links(l);
    if (!more.viaJunction) return;
    for (const [approvals, writes] of [['trusted', true], ['scoped', true], ['ask', true]] as const) {
      const a = l.acp(approvals, writes, 'read', more.viaJunction);
      expect([approvals, a.answer]).toEqual([approvals, 'refuse']);
      expect(whyOf(a)).toMatch(/a credential folder of your home folder/);
    }
  });
});
