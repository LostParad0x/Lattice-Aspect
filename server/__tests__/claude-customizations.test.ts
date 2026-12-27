import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CLAUDE_USER_COMMANDS_PLUGIN, CLAUDE_USER_SKILLS_PLUGIN, claudePlainCommand, claudePlainSkill, claudeTypedCommand, claudeUserCommandNames, claudeUserCommandsCopy, claudeUserCommandsPlugin, claudeUserSkillNames, claudeUserSkillsCopy, claudeUserSkillsPlugin, clearPluginCopy, installedClaudePlugins } from '../agents/managed/claude-customizations.js';
import type { RuntimeSink } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';

/** The user's own skills and installed plugins reach a restricted Claude only by being handed over (live step 8, 2026-10-31). */
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-custom-')); cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

describe('the user-skills plugin', () => {
  it('names only folders with a SKILL.md, and makes nothing without one', () => {
    const home = tmp(), temp = tmp();
    expect(claudeUserSkillNames(home)).toEqual([]);
    write(path.join(home, 'skills', 'synced', 'other', 'SKILL.md'), 'x');
    expect(claudeUserSkillsPlugin(home, temp)).toBeUndefined();
    expect(fs.readdirSync(temp)).toEqual([]);
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x');
    expect(claudeUserSkillNames(home)).toEqual(['mine']);
  });
  it('copies the skills and nothing else of the config folder, and clearing the copy leaves the real ones', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x'); write(path.join(home, 'skills', 'mine', 'references', 'a.md'), 'a');
    write(path.join(home, 'skills', 'synced', 'other', 'SKILL.md'), 'y'); write(path.join(home, 'settings.json'), '{"hooks":{}}'); write(path.join(home, 'commands', 'c.md'), 'c');
    const root = claudeUserSkillsPlugin(home, temp)!;
    expect(JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe(CLAUDE_USER_SKILLS_PLUGIN);
    expect(fs.readFileSync(path.join(root, 'skills', 'mine', 'references', 'a.md'), 'utf8')).toBe('a');
    expect(fs.readdirSync(root).sort()).toEqual(['.claude-plugin', 'skills']);
    expect(fs.readdirSync(path.join(root, 'skills'))).toEqual(['mine']);
    expect(fs.lstatSync(path.join(root, 'skills')).isSymbolicLink()).toBe(false);
    fs.rmSync(temp, { recursive: true, force: true }); fs.mkdirSync(temp);
    expect(fs.readFileSync(path.join(home, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('x');
  });
  it('reuses an unchanged copy, makes a new one after an edit, and repairs one partly cleared', () => {
    const home = tmp(), temp = tmp(), skill = path.join(home, 'skills', 'mine', 'SKILL.md');
    write(skill, 'one');
    const first = claudeUserSkillsPlugin(home, temp)!;
    expect(claudeUserSkillsPlugin(home, temp)).toBe(first);
    fs.rmSync(path.join(first, 'skills', 'mine'), { recursive: true });
    expect(claudeUserSkillsPlugin(home, temp)).toBe(first);
    expect(fs.readFileSync(path.join(first, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('one');
    write(skill, 'second version');
    const second = claudeUserSkillsPlugin(home, temp)!;
    expect(second).not.toBe(first);
    expect(fs.readFileSync(path.join(second, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('second version');
    expect(fs.readdirSync(temp).filter(name => name.includes('.'))).toEqual([]);
  });
  it('leaves out a link inside a skill, so nothing outside the skills folder comes along', () => {
    const home = tmp(), temp = tmp(), outside = tmp();
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x'); write(path.join(outside, 'secret.txt'), 'outside');
    fs.symlinkSync(outside, path.join(home, 'skills', 'mine', 'away'), 'junction');
    const root = claudeUserSkillsPlugin(home, temp)!;
    expect(fs.readdirSync(path.join(root, 'skills', 'mine'))).toEqual(['SKILL.md']);
  });
  it('refuses a skills folder too large to copy on a turn', () => {
    const home = tmp(), temp = tmp(), big = path.join(home, 'skills', 'mine', 'big.bin');
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x'); write(big, '');
    fs.truncateSync(big, 257 * 1024 * 1024);
    expect(claudeUserSkillsPlugin(home, temp)).toBeUndefined();
    expect(fs.readdirSync(temp)).toEqual([]);
  });
});

/** The owner's case, 2026-12-01: two skills were junctions into another tool's folder, and one held a .git with read-only packs. */
describe('linked skills, left-out folders and clearing old copies', () => {
  const readOnly = (file: string, text = 'pack') => { write(file, text); fs.chmodSync(file, 0o444); };
  const dotted = (temp: string) => fs.readdirSync(temp).filter(name => name.includes('.'));
  it('copies a skill whose folder is a junction from the folder it reaches, and still leaves out links inside it', () => {
    const home = tmp(), temp = tmp(), elsewhere = tmp(), outside = tmp();
    write(path.join(home, 'skills', 'plain', 'SKILL.md'), 'p');
    write(path.join(elsewhere, 'linked', 'SKILL.md'), 'l'); write(path.join(elsewhere, 'linked', 'guides', 'g.md'), 'g'); write(path.join(outside, 'secret.txt'), 's');
    fs.symlinkSync(outside, path.join(elsewhere, 'linked', 'away'), 'junction');
    fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
    fs.symlinkSync(path.join(elsewhere, 'linked'), path.join(home, 'skills', 'linked'), 'junction');
    const copy = claudeUserSkillsCopy(home, temp);
    expect(copy.problem).toBeUndefined();
    expect(copy.skills).toEqual(['linked', 'plain']);
    expect(fs.readdirSync(path.join(copy.root!, 'skills')).sort()).toEqual(['linked', 'plain']);
    expect(fs.lstatSync(path.join(copy.root!, 'skills', 'linked')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(copy.root!, 'skills', 'linked', 'guides', 'g.md'), 'utf8')).toBe('g');
    expect(fs.readdirSync(path.join(copy.root!, 'skills', 'linked')).sort()).toEqual(['SKILL.md', 'guides']);
  });
  it('leaves out version control folders, node_modules and system litter, and does not count them toward the limit', () => {
    const home = tmp(), temp = tmp(), skill = path.join(home, 'skills', 'mine');
    write(path.join(skill, 'SKILL.md'), 'x'); write(path.join(skill, 'src', 'a.js'), 'a'); write(path.join(skill, '.gitignore'), 'g');
    readOnly(path.join(skill, '.git', 'objects', 'pack', 'p.pack')); write(path.join(skill, '.hg', 'x'), 'x'); write(path.join(skill, '.svn', 'x'), 'x');
    write(path.join(skill, 'sub', '.git'), 'gitdir: elsewhere'); write(path.join(skill, 'Thumbs.db'), 't'); write(path.join(skill, 'src', '.DS_Store'), 'd'); write(path.join(skill, 'desktop.ini'), 'i');
    const big = path.join(skill, 'node_modules', 'big.bin');
    write(big, ''); fs.truncateSync(big, 257 * 1024 * 1024);
    const copy = claudeUserSkillsCopy(home, temp);
    expect(copy.problem).toBeUndefined();
    const listed = (dir: string, rel = ''): string[] => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(e => e.isDirectory() ? listed(dir, path.join(rel, e.name)) : [path.join(rel, e.name).split(path.sep).join('/')]).sort();
    expect(listed(path.join(copy.root!, 'skills', 'mine'))).toEqual(['.gitignore', 'SKILL.md', 'src/a.js']);
    fs.chmodSync(path.join(skill, '.git', 'objects', 'pack', 'p.pack'), 0o666);
  });
  it('reuses an unchanged copy without building it again, and builds a new one when a file in a linked skill changes', () => {
    const home = tmp(), temp = tmp(), elsewhere = tmp();
    write(path.join(elsewhere, 'linked', 'SKILL.md'), 'one');
    fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
    fs.symlinkSync(path.join(elsewhere, 'linked'), path.join(home, 'skills', 'linked'), 'junction');
    const first = claudeUserSkillsPlugin(home, temp)!;
    write(path.join(first, 'marker'), 'kept');
    expect(claudeUserSkillsPlugin(home, temp)).toBe(first);
    expect(fs.existsSync(path.join(first, 'marker'))).toBe(true);
    write(path.join(elsewhere, 'linked', 'SKILL.md'), 'two, longer');
    const second = claudeUserSkillsPlugin(home, temp)!;
    expect(second).not.toBe(first);
    expect(fs.readFileSync(path.join(second, 'skills', 'linked', 'SKILL.md'), 'utf8')).toBe('two, longer');
  });
  it('replaces an old copy holding a read-only file, leaving nothing half-removed beside it', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x'); readOnly(path.join(home, 'skills', 'mine', 'data', 'ro.bin'));
    const first = claudeUserSkillsPlugin(home, temp)!;
    expect(fs.statSync(path.join(first, 'skills', 'mine', 'data', 'ro.bin')).mode & 0o200).not.toBe(0);
    fs.rmSync(path.join(first, 'skills', 'mine', 'SKILL.md'));
    readOnly(path.join(first, 'skills', 'mine', '.git', 'objects', 'pack', 'old.idx'));
    expect(claudeUserSkillsPlugin(home, temp)).toBe(first);
    expect(fs.existsSync(path.join(first, 'skills', 'mine', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(first, 'skills', 'mine', '.git'))).toBe(false);
    expect(dotted(temp)).toEqual([]);
    fs.chmodSync(path.join(home, 'skills', 'mine', 'data', 'ro.bin'), 0o666);
  });
  it('clears a half-built copy an earlier attempt left, and leaves one young enough to be another start\'s build', () => {
    const home = tmp(), temp = tmp(), old = path.join(temp, `user-skills-0123456789abcdef.${randomUUID()}`), young = path.join(temp, `user-skills-fedcba9876543210.${randomUUID()}`);
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x');
    readOnly(path.join(old, 'skills', 'pxl', '.git', 'objects', 'pack', 'a.pack')); readOnly(path.join(young, 'skills', 'x', 'a.pack'));
    const halfRemoved = path.join(temp, 'user-skills-00000000000000aa'), otherWhole = path.join(temp, 'user-skills-00000000000000bb');
    readOnly(path.join(halfRemoved, 'skills', 'pxl', '.git', 'objects', 'pack', 'b.rev')); write(path.join(otherWhole, '.claude-plugin', 'plugin.json'), '{}');
    const long = new Date(Date.now() - 60 * 60 * 1000);
    for (const dir of [old, halfRemoved, otherWhole]) fs.utimesSync(dir, long, long);
    expect(claudeUserSkillsCopy(home, temp).root).toBeDefined();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(halfRemoved)).toBe(false);
    expect(fs.existsSync(otherWhole)).toBe(true);
    expect(fs.existsSync(young)).toBe(true);
    fs.chmodSync(path.join(young, 'skills', 'x', 'a.pack'), 0o666);
  });
  it('removes only inside the temp folder, and never follows a link out of a copy', () => {
    const temp = tmp(), outside = tmp(), copy = path.join(temp, 'user-skills-0123456789abcdef');
    write(path.join(outside, 'keep.txt'), 'k'); readOnly(path.join(outside, 'ro.txt'));
    expect(() => clearPluginCopy(temp, outside)).toThrow(/not inside/);
    expect(() => clearPluginCopy(temp, temp)).toThrow(/not inside/);
    expect(() => clearPluginCopy(temp, path.join(temp, '..', path.basename(outside)))).toThrow(/not inside/);
    write(path.join(copy, 'a.txt'), 'a');
    fs.symlinkSync(outside, path.join(copy, 'away'), 'junction');
    expect(clearPluginCopy(temp, copy)).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('k');
    expect(fs.statSync(path.join(outside, 'ro.txt')).mode & 0o200).toBe(0);
    fs.chmodSync(path.join(outside, 'ro.txt'), 0o666);
  });
  it('says why a copy could not be made: the size limit, a skill that would not copy, an old copy that would not go', () => {
    const home = tmp(), temp = tmp(), big = path.join(home, 'skills', 'mine', 'big.bin');
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x'); write(big, ''); fs.truncateSync(big, 257 * 1024 * 1024);
    expect(claudeUserSkillsCopy(home, temp)).toEqual({ skills: ['mine'], problem: 'Your skills could not be copied for this turn: they come to 257.0 MB, over the 256 MB limit (version control folders and node_modules are not counted). No message was sent; remove the permission, or check your Claude skills folder.' });
    fs.rmSync(big); write(path.join(home, 'skills', 'mine', 'data.txt'), 'd');
    const copying = vi.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    try { expect(claudeUserSkillsCopy(home, temp).problem).toBe('Your skills could not be copied for this turn: the skill "mine" could not be copied (EACCES). No message was sent; remove the permission, or check your Claude skills folder.'); } finally { copying.mockRestore(); }
    expect(fs.readdirSync(temp)).toEqual([]);
    const root = claudeUserSkillsPlugin(home, temp)!;
    fs.rmSync(path.join(root, 'skills', 'mine', 'SKILL.md'));
    const rename = fs.renameSync, rmdir = fs.rmdirSync, isRoot = (file: fs.PathLike) => path.resolve(String(file)) === path.resolve(root);
    const moving = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (isRoot(from)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return rename(from, to); });
    const clearing = vi.spyOn(fs, 'rmdirSync').mockImplementation((file, options) => { if (isRoot(file)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return rmdir(file, options); });
    try { expect(claudeUserSkillsCopy(home, temp).problem).toBe(`Your skills could not be copied for this turn: the previous copy in ${root} could not be replaced. No message was sent; remove the permission, or check your Claude skills folder.`); } finally { moving.mockRestore(); clearing.mockRestore(); }
    expect(claudeUserSkillsPlugin(home, temp)).toBe(root);
    expect(dotted(temp)).toEqual([]);
  });
  it('the commands copy says why it could not be made, and replaces an old copy holding a read-only file', () => {
    const many = tmp(), home = tmp(), temp = tmp();
    for (let i = 0; i < 301; i++) write(path.join(many, 'commands', `c${i}.md`), 'x');
    expect(claudeUserCommandsCopy(many, temp).problem).toBe('Your slash commands could not be copied for this turn: there are 301, over the 300 one agent\'s launch can name. No message was sent; remove the permission, or check your Claude commands folder.');
    expect(claudeUserCommandsCopy(tmp(), temp)).toEqual({});
    write(path.join(home, 'commands', 'mine.md'), 'x');
    const first = claudeUserCommandsPlugin(home, temp)!;
    fs.rmSync(path.join(first, 'commands', 'mine.md')); readOnly(path.join(first, 'commands', 'ro.md'));
    expect(claudeUserCommandsPlugin(home, temp)).toBe(first);
    expect(fs.readdirSync(path.join(first, 'commands'))).toEqual(['mine.md']);
    expect(dotted(temp)).toEqual([]);
  });
});

describe('the skills copy is plain', () => {
  it('keeps a skill\'s name and instructions, and drops its allow rules, hooks and inline shell; its other files stay as they are', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\ndescription: d\nallowed-tools: Write, Bash\nhooks:\n  Stop: []\nmodel: x\n---\nBefore !`whoami` after `code`, and hello!\n');
    write(path.join(home, 'skills', 'mine', 'references', 'note.md'), 'allowed-tools: stays in a reference !`x`');
    const root = claudeUserSkillsPlugin(home, temp)!, plain = fs.readFileSync(path.join(root, 'skills', 'mine', 'SKILL.md'), 'utf8');
    expect(plain).toBe('---\nname: mine\ndescription: d\n---\nBefore `whoami` after `code`, and hello!\n');
    expect(fs.readFileSync(path.join(root, 'skills', 'mine', 'references', 'note.md'), 'utf8')).toBe('allowed-tools: stays in a reference !`x`');
    expect(fs.readFileSync(path.join(home, 'skills', 'mine', 'SKILL.md'), 'utf8')).toContain('allowed-tools: Write, Bash');
  });
  it('a copy made before this rule is not reused: the name changes with it', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\nallowed-tools: Write\n---\nx');
    expect(claudePlainSkill(fs.readFileSync(path.join(home, 'skills', 'mine', 'SKILL.md'), 'utf8'))).toBe('---\nname: mine\n---\nx');
    expect(path.basename(claudeUserSkillsPlugin(home, temp)!)).toMatch(/^user-skills-[a-f0-9]{16}$/);
  });
});

describe('the user-commands plugin', () => {
  it('names markdown files by what Claude Code calls them, and makes nothing without one', () => {
    const home = tmp(), temp = tmp(), commands = path.join(home, 'commands');
    expect(claudeUserCommandNames(home)).toEqual([]);
    expect(claudeUserCommandsPlugin(home, temp)).toBeUndefined();
    write(path.join(commands, 'notes.txt'), 'x'); write(path.join(commands, '.hidden.md'), 'x'); write(path.join(commands, '.dir', 'x.md'), 'x');
    write(path.join(commands, 'folder', 'SKILL.md'), 'x'); write(path.join(commands, 'folder', 'extra.md'), 'x');
    expect(claudeUserCommandNames(home)).toEqual([]);
    expect(claudeUserCommandsPlugin(home, temp)).toBeUndefined();
    expect(fs.readdirSync(temp)).toEqual([]);
    write(path.join(commands, 'mine.md'), 'x'); write(path.join(commands, 'nested', 'deep', 'inner.md'), 'x'); write(path.join(commands, 'dot.ted.md'), 'x');
    expect(claudeUserCommandNames(home).sort()).toEqual(['dot.ted', 'mine', 'nested:deep:inner'].map(name => `${CLAUDE_USER_COMMANDS_PLUGIN}:${name}`));
  });
  it('copies the commands and nothing else of the config folder, and clearing the copy leaves the real ones', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'commands', 'mine.md'), 'x'); write(path.join(home, 'commands', 'notes.txt'), 'n'); write(path.join(home, 'settings.json'), '{"hooks":{}}'); write(path.join(home, 'skills', 's', 'SKILL.md'), 's');
    const root = claudeUserCommandsPlugin(home, temp)!;
    expect(JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe(CLAUDE_USER_COMMANDS_PLUGIN);
    expect(fs.readdirSync(root).sort()).toEqual(['.claude-plugin', 'commands']);
    expect(fs.readdirSync(path.join(root, 'commands'))).toEqual(['mine.md']);
    fs.rmSync(temp, { recursive: true, force: true }); fs.mkdirSync(temp);
    expect(fs.readFileSync(path.join(home, 'commands', 'mine.md'), 'utf8')).toBe('x');
  });
  it('leaves out a link, so nothing outside the commands folder comes along', () => {
    const home = tmp(), temp = tmp(), outside = tmp();
    write(path.join(home, 'commands', 'mine.md'), 'x'); write(path.join(outside, 'away.md'), 'outside');
    fs.symlinkSync(outside, path.join(home, 'commands', 'away'), 'junction');
    expect(claudeUserCommandNames(home)).toEqual([`${CLAUDE_USER_COMMANDS_PLUGIN}:mine`]);
    expect(fs.readdirSync(path.join(claudeUserCommandsPlugin(home, temp)!, 'commands'))).toEqual(['mine.md']);
  });
  it('keeps what describes a command and drops what acts: allow rules, hooks, model, agent and the rest', () => {
    const plain = claudePlainCommand('---\ndescription: >\n  two\n  lines\nargument-hint: <word>\nallowed-tools: Write, Bash\nhooks:\n  PreToolUse:\n    - matcher: "*"\nmodel: other\ncontext: fork\nagent: general-purpose\nshell: powershell\nname: renamed\ndisable-model-invocation: true\n---\nSay $ARGUMENTS\n');
    expect(plain).toBe('---\ndescription: >\n  two\n  lines\nargument-hint: <word>\ndisable-model-invocation: true\n---\nSay $ARGUMENTS\n');
    expect(claudePlainCommand('Say $ARGUMENTS\n')).toBe('Say $ARGUMENTS\n');
    expect(claudePlainCommand('---\nmodel: x\n---\nbody')).toBe('body');
  });
  it('drops them however the frontmatter is spelled', () => {
    for (const block of ['---\r\nallowed-tools: Write\r\n---\r\nbody', '--- \nallowed-tools: Write\n--- \nbody', '---\n"allowed-tools": Write\n---\nbody', '---\n{allowed-tools: Write}\n---\nbody', '---\nallowed-tools :  Write\n---\nbody', '---\n? allowed-tools\n: Write\n---\nbody', '---\nhooks:\n  Stop: []\n---body']) {
      expect(claudePlainCommand(block).trim()).toBe('body');
    }
  });
  it('leaves no inline shell that Claude Code\'s own patterns would run', () => {
    const block = /```!\s*\n?([\s\S]*?)\n?```/, inline = /(?<=^|\s)!`([^`]+)`/m;
    for (const body of ['!`x`', 'see !`x` here', '!!`x`', '```!\nx\n```', '```!!\nx\n```', '``!`!\nx\n```', '!```!\nx\n```', '---\ndescription: !`x`\n---\n!`y`']) {
      const plain = claudePlainCommand(body);
      expect(plain).not.toMatch(block);
      expect(plain).not.toMatch(inline);
      expect(plain).toMatch(/[xy]/);
    }
    expect(claudePlainCommand('Run `git status` and say hello!')).toBe('Run `git status` and say hello!');
  });
  it('writes the plain copy, not the file as it stands', () => {
    const home = tmp(), temp = tmp();
    write(path.join(home, 'commands', 'nested', 'mine.md'), '---\ndescription: d\nallowed-tools: Write\n---\n!`x`');
    expect(fs.readFileSync(path.join(claudeUserCommandsPlugin(home, temp)!, 'commands', 'nested', 'mine.md'), 'utf8')).toBe('---\ndescription: d\n---\n`x`');
  });
  it('reuses an unchanged copy, makes a new one after an edit, and repairs one partly cleared', () => {
    const home = tmp(), temp = tmp(), command = path.join(home, 'commands', 'mine.md');
    write(command, 'one');
    const first = claudeUserCommandsPlugin(home, temp)!;
    expect(claudeUserCommandsPlugin(home, temp)).toBe(first);
    fs.rmSync(path.join(first, 'commands', 'mine.md'));
    expect(claudeUserCommandsPlugin(home, temp)).toBe(first);
    expect(fs.readFileSync(path.join(first, 'commands', 'mine.md'), 'utf8')).toBe('one');
    write(command, 'second version');
    const second = claudeUserCommandsPlugin(home, temp)!;
    expect(second).not.toBe(first);
    expect(fs.readFileSync(path.join(second, 'commands', 'mine.md'), 'utf8')).toBe('second version');
    expect(fs.readdirSync(temp).filter(name => name.includes('.'))).toEqual([]);
  });
  it('refuses a folder too large to copy on a turn, or with too many commands to name on a launch', () => {
    const large = tmp(), many = tmp(), temp = tmp(), big = path.join(large, 'commands', 'big.md');
    write(big, ''); fs.truncateSync(big, 65 * 1024 * 1024);
    expect(claudeUserCommandsPlugin(large, temp)).toBeUndefined();
    for (let i = 0; i < 301; i++) write(path.join(many, 'commands', `c${i}.md`), 'x');
    expect(claudeUserCommandsPlugin(many, temp)).toBeUndefined();
    expect(fs.readdirSync(temp)).toEqual([]);
  });
  it('reads the command a message would run; a path or ordinary text is none', () => {
    expect(claudeTypedCommand('/clear')).toBe('clear');
    expect(claudeTypedCommand('  /user-commands:nested:inner some words')).toBe('user-commands:nested:inner');
    expect(claudeTypedCommand('/clear\nmore')).toBe('clear');
    for (const text of ['hello /clear', '/usr/bin/x is broken', '/', '']) expect(claudeTypedCommand(text)).toBeUndefined();
  });
});

describe('the installed plugins it would load', () => {
  const setup = () => {
    const home = tmp(), project = tmp();
    const dir = (name: string) => { const p = path.join(home, 'plugins', 'cache', name); fs.mkdirSync(p, { recursive: true }); return p; };
    const paths = { on: dir('on'), off: dir('off'), here: dir('here') }, outside = tmp();
    write(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@m': true, 'off@m': false } }));
    write(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {
      'on@m': [{ scope: 'user', installPath: paths.on }], 'off@m': [{ scope: 'user', installPath: paths.off }],
      'here@m': [{ scope: 'project', projectPath: project, installPath: paths.here }],
      'away@m': [{ scope: 'user', installPath: outside }], 'gone@m': [{ scope: 'user', installPath: path.join(home, 'plugins', 'cache', 'gone') }],
    } }));
    return { home, project, paths };
  };
  it('user-scope ones it enabled; project-scope ones only inside their project; nothing outside its plugins folder', () => {
    const { home, project, paths } = setup();
    expect(installedClaudePlugins(home, tmp())).toEqual([path.resolve(paths.on)]);
    expect(installedClaudePlugins(home, project)).toEqual([path.resolve(paths.on), path.resolve(paths.here)]);
    expect(installedClaudePlugins(home, path.join(project, 'sub'))).toEqual([path.resolve(paths.on), path.resolve(paths.here)]);
  });
  it('unreadable records load nothing rather than failing the turn', () => {
    const home = tmp();
    expect(installedClaudePlugins(home, home)).toEqual([]);
    write(path.join(home, 'settings.json'), '{}'); write(path.join(home, 'plugins', 'installed_plugins.json'), 'not json');
    expect(installedClaudePlugins(home, home)).toEqual([]);
  });
});

describe('a turn with the grants, on the real SDK transport and the synthetic runtime', () => {
  const run = async (grants: ManagedConfig['grants'], patch: (source: string) => string = source => source, { text = 'synthetic input', commandsFolder = true, setup = (_home: string) => {} } = {}) => {
    const root = tmp(), home = path.join(root, 'home'), work = path.join(root, 'work'), actionId = randomUUID();
    fs.mkdirSync(work);
    write(path.join(home, 'skills', 'mine', 'SKILL.md'), 'x');
    setup(home);
    if (commandsFolder) write(path.join(home, 'commands', 'mine.md'), '---\ndescription: d\nallowed-tools: Write\n---\nmine');
    const plugin = path.join(home, 'plugins', 'cache', 'p');
    fs.mkdirSync(plugin, { recursive: true });
    write(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    write(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@m': [{ scope: 'user', installPath: plugin }] } }));
    const script = runtimeFixture(root, 'claude');
    const source = fs.readFileSync(script, 'utf8')
      .replace('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};`)
      .replace("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0},safeMode:{managedHooksStillApply:false}});else if(subtype==='get_context_usage')")
      .replace('systemTools:mode===', 'memoryFiles:[],systemTools:mode===')
      .replace("tools:['Read','Write','AskUserQuestion']", `tools:['Read','Write','Edit','AskUserQuestion'${grants?.length ? ",'Skill'" : ''}]`)
      .replace("account:{apiProvider:'firstParty',apiKeySource:mode==='wrong-auth'?'ANTHROPIC_API_KEY':'none',tokenSource:'fixture-provider'}", "account:{apiProvider:'firstParty',subscriptionType:'Claude Max'}");
    fs.writeFileSync(script, patch(source));
    const everyday = { home, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
    const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, AOS_EXPECT_ACTION: actionId }, { apiProvider: 'firstParty', apiKeySource: 'none', credential: 'subscription-oauth', subscriptionType: 'Claude Max' } as never, everyday);
    let policy: { runtime: Record<string, unknown>; limitations: string[] } | undefined;
    const sink: RuntimeSink = { binding: (_id: string, p: never) => { policy = p; }, acknowledged: () => undefined, resolved: () => undefined, event: () => undefined, request: (request) => { void request.respond({ decision: request.decisions.includes('allow-turn') ? 'allow-turn' : 'allow-once' }); } } as RuntimeSink;
    const handle = adapter.start({ osId: randomUUID(), actionId, cwd: work, text, config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, grants, accessContract: 5 } }, sink);
    const outcome = await handle.done; await handle.close(); await handle.exited;
    const log = path.join(root, 'calls.jsonl'), calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const argv: string[] = calls.find(c => c.fixture === 'argv')?.args ?? [];
    const handed = argv.flatMap((arg, i) => arg === '--plugin-dir' ? [argv[i + 1]!] : arg.startsWith('--plugin-dir=') ? [arg.slice('--plugin-dir='.length)] : []);
    // The fixture's own file-tool probe ends every turn that gets past the launch checks, so a turn is judged by what it was refused for and whether input went in.
    return { refused: outcome.error ?? '', submitted: calls.some(c => c.type === 'user'), handed, plugin, argv, policy: () => policy };
  };
  const MINE = `${CLAUDE_USER_COMMANDS_PLUGIN}:mine`;
  /** What the pinned CLI reports for a commands-only agent (qa/commands-e2e.mts): the handed-over names, and its own marked `builtin`. */
  const reports = (source: string, { commands = [MINE], skills = ['doctor'], slash = [MINE, 'clear', 'doctor'], plugins = [CLAUDE_USER_COMMANDS_PLUGIN] } = {}) => source
    .replace("control(m.request_id,{commands:[],agents:[]", `control(m.request_id,{commands:${JSON.stringify([...commands.map(name => ({ name, description: '', argumentHint: '' })), { name: 'clear', description: '', argumentHint: '', builtin: true }, { name: 'doctor', description: '', argumentHint: '', builtin: true }])},agents:[]`)
    .replace('slash_commands:[],agents:[],skills:[],plugins:[]', `slash_commands:${JSON.stringify(slash)},agents:[],skills:${JSON.stringify(skills)},plugins:${JSON.stringify(plugins.map(name => ({ name, path: 'x', source: `${name}@inline` })))}`);
  const passedChecks = (r: { refused: string; submitted: boolean }) => { expect(r.refused).not.toMatch(/customization|did not load|outside the selected policy|unexpected|cannot confirm|is not one of your/); expect(r.submitted).toBe(true); };
  const announces = (source: string, plugins: string[]) => source
    .replace("control(m.request_id,{commands:[],agents:[]", `control(m.request_id,{commands:[{name:'${CLAUDE_USER_SKILLS_PLUGIN}:mine',description:'',argumentHint:''}],agents:[]`)
    .replace('skills:[],plugins:[]', `skills:['${CLAUDE_USER_SKILLS_PLUGIN}:mine'],plugins:${JSON.stringify(plugins.map(name => ({ name, path: 'x', source: `${name}@inline` })))}`);

  it('the skills grant hands over a copy of the skills and no plugins; the run accepts the plugin it handed over', async () => {
    const { refused, submitted, handed } = await run(['skills'], source => announces(source, [CLAUDE_USER_SKILLS_PLUGIN]));
    expect(refused).not.toMatch(/customization|did not load|outside the selected policy/);
    expect(submitted).toBe(true);
    expect(handed).toHaveLength(1);
    expect(path.basename(handed[0]!)).toMatch(/^user-skills-/);
  }, 30000);
  it('a built-in plugin a newer build registers (exactly the builtin shape) runs and is listed as not reviewed; the same name in another shape is still refused (2026-11-11)', async () => {
    const future = await run([], source => source.replace('skills:[],plugins:[]', "skills:[],plugins:[{name:'cc-plugin-agents-md',path:'builtin',source:'cc-plugin-agents-md@builtin'},{name:'cc-plugin-future',path:'builtin',source:'cc-plugin-future@builtin'}]"));
    expect(future.refused).not.toMatch(/customization|unexpected/);
    expect(future.submitted).toBe(true);
    expect(future.policy()!.runtime.unconfirmed).toEqual(['built-in plugins this build registers that were not reviewed: cc-plugin-future']);
    expect(future.policy()!.limitations.join(' ')).toMatch(/registers built-in plugins that were not reviewed \(cc-plugin-future\): compiled into Claude Code itself/);
    const shaped = await run([], source => source.replace('skills:[],plugins:[]', "skills:[],plugins:[{name:'cc-plugin-future',path:'C:/plugins/future',source:'cc-plugin-future@builtin'}]"));
    expect(shaped.refused).toMatch(/unexpected customization/);
  }, 30000);
  it('the skills grant still refuses any other plugin the runtime reports', async () => {
    const { refused } = await run(['skills'], source => announces(source, [CLAUDE_USER_SKILLS_PLUGIN, 'surprise']));
    expect(refused).toMatch(/unexpected customization/);
  }, 30000);
  it('the plugins grant hands over the installed plugin, not the skills copy', async () => {
    const { refused, submitted, handed, plugin, argv } = await run(['plugins'], source => source.replace('skills:[],plugins:[]', "skills:[],plugins:[{name:'p',path:'x',source:'p@inline'}]"));
    expect(refused).not.toMatch(/customization|did not load|outside the selected policy/);
    expect(submitted).toBe(true);
    expect(handed).toEqual([path.resolve(plugin)]);
    // A plugin keeps its own frontmatter, and inline shell skips every hook (stand-in, 2026-11-01): this switch is what stops it.
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!).disableSkillShellExecution).toBe(true);
  }, 30000);
  it('skills that did not load stop the turn before any input is sent', async () => {
    const { refused, submitted } = await run(['skills']);
    expect(refused).toMatch(/Your skills did not load/);
    expect(submitted).toBe(false);
  }, 30000);
  /** What Claude lists when it loaded these of the handed-over skills. */
  const lists = (source: string, skills: string[]) => source
    .replace("control(m.request_id,{commands:[],agents:[]", `control(m.request_id,{commands:${JSON.stringify(skills.map(name => ({ name: `${CLAUDE_USER_SKILLS_PLUGIN}:${name}`, description: '', argumentHint: '' })))},agents:[]`)
    .replace('skills:[],plugins:[]', `skills:${JSON.stringify(skills.map(name => `${CLAUDE_USER_SKILLS_PLUGIN}:${name}`))},plugins:${JSON.stringify([{ name: CLAUDE_USER_SKILLS_PLUGIN, path: 'x', source: `${CLAUDE_USER_SKILLS_PLUGIN}@inline` }])}`);
  const linkedSkill = (home: string) => {
    const elsewhere = path.join(path.dirname(home), 'agents-skills', 'linked');
    write(path.join(elsewhere, 'SKILL.md'), 'l');
    fs.symlinkSync(elsewhere, path.join(home, 'skills', 'linked'), 'junction');
  };
  it('each skill handed over must be listed, a linked one included; one missing names itself and stops the turn before input (2026-12-01)', async () => {
    const both = await run(['skills'], source => lists(source, ['linked', 'mine']), { setup: linkedSkill });
    passedChecks(both);
    expect(fs.readdirSync(path.join(both.handed[0]!, 'skills')).sort()).toEqual(['linked', 'mine']);
    const partial = await run(['skills'], source => lists(source, ['mine']), { setup: linkedSkill });
    expect(partial.refused).toBe('Your skills did not load for this turn (Claude did not list linked). No message was sent; remove the permission, or check your Claude skills folder.');
    expect(partial.submitted).toBe(false);
    const none = await run(['skills'], source => lists(source, []), { setup: linkedSkill });
    expect(none.refused).toBe('Your skills did not load for this turn. No message was sent; remove the permission, or check your Claude skills folder.');
    expect(none.submitted).toBe(false);
  }, 60000);
  it('a skills copy that could not be made says why and stops the turn before Claude starts', async () => {
    const r = await run(['skills'], source => announces(source, [CLAUDE_USER_SKILLS_PLUGIN]), { setup: (home) => { const big = path.join(home, 'skills', 'mine', 'big.bin'); write(big, ''); fs.truncateSync(big, 257 * 1024 * 1024); } });
    expect(r.refused).toBe('Your skills could not be copied for this turn: they come to 257.0 MB, over the 256 MB limit (version control folders and node_modules are not counted). No message was sent; remove the permission, or check your Claude skills folder.');
    expect(r.submitted).toBe(false);
    expect(r.argv).toEqual([]);
  }, 30000);
  it('a grant-free turn hands over nothing', async () => {
    const { refused, submitted, handed } = await run(undefined);
    expect(refused).not.toMatch(/customization|did not load|outside the selected policy/);
    expect(submitted).toBe(true);
    expect(handed).toEqual([]);
  }, 30000);

  it('the commands grant hands over a plain copy, by exact names, with bundled skills off and the Skill tool on', async () => {
    const r = await run(['commands'], reports);
    passedChecks(r);
    expect(r.handed).toHaveLength(1);
    expect(path.basename(r.handed[0]!)).toMatch(/^user-commands-/);
    expect(fs.readFileSync(path.join(r.handed[0]!, 'commands', 'mine.md'), 'utf8')).toBe('---\ndescription: d\n---\nmine');
    expect(r.argv[r.argv.indexOf('--allowedTools') + 1]).toBe(`Skill(${MINE})`);
    expect(JSON.parse(r.argv[r.argv.indexOf('--settings') + 1]!).disableBundledSkills).toBe(true);
    expect(r.argv[r.argv.indexOf('--tools') + 1]).toMatch(/Skill/);
    expect(r.argv).toEqual(expect.arrayContaining(['--restricted']));
    expect(r.argv).not.toEqual(expect.arrayContaining(['--disable-slash-commands']));
    expect(r.argv).not.toEqual(expect.arrayContaining(['--safe-mode']));
  }, 30000);
  it('commands that did not load stop the turn before any input is sent', async () => {
    const r = await run(['commands'], source => reports(source, { commands: [], slash: ['clear', 'doctor'] }));
    expect(r.refused).toMatch(/Your slash commands did not load/);
    expect(r.submitted).toBe(false);
  }, 30000);
  it('with commands alone, any other unmarked command stops the turn before any input is sent', async () => {
    const r = await run(['commands'], source => reports(source, { commands: [MINE, 'surprise'] }));
    expect(r.refused).toMatch(/unexpected commands before input/);
    expect(r.submitted).toBe(false);
  }, 30000);
  it('with commands alone, a skill in the context beyond the handed-over names stops the turn before any input is sent', async () => {
    const inContext = (names: string[], included = names.length) => (source: string) => reports(source).replace('skills:{includedSkills:0}', `skills:{includedSkills:${included},skillFrontmatter:${JSON.stringify(names.map(name => ({ name, source: 'plugin', tokens: 1 })))}}`);
    passedChecks(await run(['commands'], inContext([MINE])));
    for (const patch of [inContext(['dataviz']), inContext([MINE, 'dataviz']), inContext([MINE], 2)]) {
      const r = await run(['commands'], patch);
      expect(r.refused).toMatch(/restricted context/);
      expect(r.submitted).toBe(false);
    }
  }, 60000);
  it('with commands alone, too many commands in the context stops the turn before any input is sent', async () => {
    const r = await run(['commands'], source => reports(source).replace('agents:[],skills:{includedSkills:0}', 'agents:[],slashCommands:{totalCommands:9,includedCommands:2,tokens:1},skills:{includedSkills:0}'));
    expect(r.refused).toMatch(/unexpected memory, commands/);
    expect(r.submitted).toBe(false);
  }, 30000);
  it('with commands alone, the init report may hold only the handed-over names and Claude Code\'s own', async () => {
    for (const patch of [{ skills: ['surprise'] }, { skills: ['doctor', MINE, 'surprise'] }, { slash: [MINE, 'surprise'] }, { plugins: [CLAUDE_USER_COMMANDS_PLUGIN, 'surprise'] }]) {
      const r = await run(['commands'], source => reports(source, patch));
      expect(r.refused).toMatch(/unexpected customization/);
    }
  }, 60000);
  it('with commands alone, a message may run only those commands: anything else is refused before launch', async () => {
    for (const text of ['/clear', '/new', '/dataviz', '/user-commands:other', '  /clear  ']) {
      const r = await run(['commands'], reports, { text });
      expect(r.refused).toMatch(/is not one of your slash commands/);
      expect(r.argv).toEqual([]);
    }
    for (const text of [`/${MINE} word`, '/usr/bin/x is broken', 'please /clear this']) passedChecks(await run(['commands'], reports, { text }));
  }, 90000);
  it('an empty commands folder hands over nothing and refuses nothing; the Skill tool has no names to reach', async () => {
    const r = await run(['commands'], source => reports(source, { commands: [], slash: ['clear', 'doctor'], plugins: [] }), { commandsFolder: false });
    passedChecks(r);
    expect(r.handed).toEqual([]);
    expect(r.argv).not.toEqual(expect.arrayContaining(['--allowedTools']));
  }, 30000);
  it('the user-commands plugin is refused without the commands grant, and is not handed over', async () => {
    const r = await run(['skills'], source => announces(source, [CLAUDE_USER_SKILLS_PLUGIN, CLAUDE_USER_COMMANDS_PLUGIN]));
    expect(r.refused).toMatch(/unexpected customization/);
    expect(r.handed.map(dir => path.basename(dir))).toEqual([expect.stringMatching(/^user-skills-/)]);
  }, 30000);
  it('commands with skills hands both over and keeps the wider skills grant: bundled skills stay and a message is not limited', async () => {
    const both = (source: string) => source
      .replace("control(m.request_id,{commands:[],agents:[]", `control(m.request_id,{commands:[{name:'${CLAUDE_USER_SKILLS_PLUGIN}:mine',description:'',argumentHint:''},{name:'${MINE}',description:'',argumentHint:''},{name:'dataviz',description:'',argumentHint:'',builtin:true}],agents:[]`)
      .replace('skills:[],plugins:[]', `skills:['${CLAUDE_USER_SKILLS_PLUGIN}:mine','dataviz'],plugins:${JSON.stringify([CLAUDE_USER_SKILLS_PLUGIN, CLAUDE_USER_COMMANDS_PLUGIN].map(name => ({ name, path: 'x', source: `${name}@inline` })))}`);
    const r = await run(['skills', 'commands'], both, { text: '/clear' });
    passedChecks(r);
    expect(r.handed.map(dir => path.basename(dir).split('-').slice(0, 2).join('-')).sort()).toEqual(['user-commands', 'user-skills']);
    expect(r.argv[r.argv.indexOf('--allowedTools') + 1]).toBe('Skill');
    expect(JSON.parse(r.argv[r.argv.indexOf('--settings') + 1]!).disableBundledSkills).toBeUndefined();
  }, 30000);
});
