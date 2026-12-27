import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { climbsOut } from '../../lib/paths.js';

// Under --restricted Claude Code ignores its config folder, settingSources included, so the skills and installed plugins a
// grant promises never load on their own; plugins it is handed by path do (measured 2026-10-31, qa/skills-probe.mts). Handing
// them over this way brings no settings, hooks or allow rules from that folder with them.

/** The plugin the user's own skills arrive in: its skills are named `user-skills:<skill>`. */
export const CLAUDE_USER_SKILLS_PLUGIN = 'user-skills';
const MAX_SKILLS_BYTES = 256 * 1024 * 1024;
/** What a skill's copy leaves out (2026-12-01), and does not count toward the size limit: version control folders (and a `.git`
 * file, as a worktree or submodule keeps), installed packages and the litter Windows and macOS leave in folders. Claude needs the
 * skill's own files only; a skill's `.git` held read-only pack files that no copy of it could be cleared past. */
export const SKILL_COPY_LEFT_OUT = { folders: ['.git', '.hg', '.svn', 'node_modules'], files: ['.git', '.ds_store', 'thumbs.db', 'desktop.ini'] } as const;
const leftOutFolders = new Set<string>(SKILL_COPY_LEFT_OUT.folders), leftOutFiles = new Set<string>(SKILL_COPY_LEFT_OUT.files);
/** How old a half-built copy beside the others must be before it is cleared as rubbish: one being built by another start right
 * now takes seconds, so ten minutes leaves it alone. */
const RUBBISH_AGE_MS = 10 * 60 * 1000;

/** Why a copy could not be made, in words for the owner. */
class CopyProblem extends Error {}
const reason = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? ((error as Error)?.message || String(error));

/** Removes a copy, or a half-built one, inside the app's temp folder, and nothing else: a path that is not inside tempDir is
 * refused. A read-only file or folder has that cleared and is tried again (a skill's git pack files are read-only, and the removal
 * that met them left the copy half-removed); a link is removed as a link, never followed or changed. True when it is gone. */
export function clearPluginCopy(tempDir: string, target: string): boolean {
  if (!inside(path.resolve(tempDir), path.resolve(target))) throw new Error(`Refused to remove ${target}: it is not inside ${tempDir}.`);
  const again = (file: string, act: () => void) => {
    try { act(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM' && (error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
      fs.chmodSync(file, 0o666); act();
    }
  };
  const remove = (file: string) => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) { try { fs.unlinkSync(file); } catch { fs.rmdirSync(file); } return; }
    if (!stat.isDirectory()) { again(file, () => fs.unlinkSync(file)); return; }
    // as much as can go goes, so a folder that stays holds only what could not
    for (const name of fs.readdirSync(file)) { try { remove(path.join(file, name)); } catch { /* the folder's own removal below says so */ } }
    again(file, () => fs.rmdirSync(file));
  };
  try { remove(path.resolve(target)); } catch { /* answered below */ }
  return !present(target);
}
/** Whether anything is at a path, a broken link included. */
const present = (file: string) => { try { fs.lstatSync(file); return true; } catch { return false; } };

/** Clears what earlier failed attempts left in the temp folder, at least RUBBISH_AGE_MS old: half-built copies (`<copy>.<uuid>`), and
 * copies left half-removed (`<copy>` with no plugin.json, which no turn can load: a copy only ever arrives whole). Best effort: one
 * that will not go is left, and never stops a turn. */
function clearRubbish(tempDir: string, prefix: string) {
  const half = new RegExp(`^${prefix}-[0-9a-f]{16}\\.[0-9a-f-]{36}$`, 'i'), named = new RegExp(`^${prefix}-[0-9a-f]{16}$`, 'i');
  let names: string[];
  try { names = fs.readdirSync(tempDir); } catch { return; }
  for (const name of names) {
    if (!half.test(name) && !(named.test(name) && !fs.existsSync(path.join(tempDir, name, '.claude-plugin', 'plugin.json')))) continue;
    try { if (Date.now() - fs.lstatSync(path.join(tempDir, name)).mtimeMs >= RUBBISH_AGE_MS) clearPluginCopy(tempDir, path.join(tempDir, name)); } catch { /* left for a later turn */ }
  }
}

/** Builds a plugin in a fresh folder of its own and moves it into place whole, so nothing ever loads part of one. A copy already in
 * place that is not whole (or was left half-removed) is moved aside and cleared; if it can neither be moved nor cleared, or the
 * build fails, it throws a CopyProblem saying so. */
function placePlugin(tempDir: string, root: string, prefix: string, name: string, description: string, fill: (building: string) => void, whole: (dir: string) => boolean): string {
  clearRubbish(tempDir, prefix);
  const building = `${root}.${randomUUID()}`;
  try {
    fill(building);
    fs.mkdirSync(path.join(building, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(building, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0', description }));
  } catch (error) {
    clearPluginCopy(tempDir, building);
    throw error instanceof CopyProblem ? error : new CopyProblem(`the copy could not be built in ${tempDir} (${reason(error)})`);
  }
  // another start may have put the same copy in place meanwhile, and may be using it
  if (whole(root)) { clearPluginCopy(tempDir, building); return root; }
  if (present(root)) {
    const aside = `${root}.${randomUUID()}`;
    let moved = false;
    try { fs.renameSync(root, aside); moved = true; } catch { /* cleared in place below */ }
    if (moved) clearPluginCopy(tempDir, aside);
    else if (!clearPluginCopy(tempDir, root)) {
      clearPluginCopy(tempDir, building);
      throw new CopyProblem(`the previous copy in ${root} could not be replaced`);
    }
  }
  try { fs.renameSync(building, root); } catch (error) {
    clearPluginCopy(tempDir, building);
    throw new CopyProblem(`the new copy could not be put in place at ${root} (${reason(error)})`);
  }
  return root;
}

/** The user's own skills: folders with a SKILL.md directly under <config>/skills, or links (junctions) there to such folders. */
export function claudeUserSkillNames(home: string): string[] {
  try {
    const root = path.join(home, 'skills');
    return fs.readdirSync(root).filter(name => fs.existsSync(path.join(root, name, 'SKILL.md'))).sort();
  } catch { return []; }
}

/** A skill's files as copied, relative to its folder: no links, nothing SKILL_COPY_LEFT_OUT names. */
function skillFiles(root: string, dir = ''): string[] {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap((entry) => {
    const rel = path.join(dir, entry.name), lower = entry.name.toLowerCase();
    if (entry.isSymbolicLink()) return [];
    if (entry.isDirectory()) return leftOutFolders.has(lower) ? [] : skillFiles(root, rel);
    return entry.isFile() && !leftOutFiles.has(lower) ? [rel] : [];
  });
}

/** The skills copy for a turn: its folder and the skills in it, or, when it could not be made, why (the turn then refuses before
 * input with that). No folder and no problem: no skills to copy. */
export interface ClaudeUserSkillsCopy { root?: string; skills: string[]; problem?: string }

/** A plugin folder holding a copy of the user's own skills. A copy, because a link here would let anything clearing the temp folder
 * reach the real skills. It is named by what it holds (each skill's real folder, and the name, size and time of each file copied),
 * so an unchanged set is reused and an edit takes effect on the next turn; old whole copies are left, since a running turn may be
 * using one. A skill whose own folder is a link (a junction to where another tool keeps it) is copied from the folder the link
 * reaches, which must hold a SKILL.md: the owner made that link. Links inside a skill are left out, so nothing else comes along, and
 * so is what SKILL_COPY_LEFT_OUT names. Each SKILL.md is made plain, as a command is: verbatim, its allowed-tools skipped the
 * prompt and ran inline shell (live on a stand-in, 2026-10-31). */
export function claudeUserSkillsCopy(home: string, tempDir: string, only?: readonly string[]): ClaudeUserSkillsCopy {
  // only (Connections, upgrade plan 4b.2): the skills on for this agent; the copy is named by what it holds, so each set has its own
  const names = only ? claudeUserSkillNames(home).filter(name => only.includes(name)) : claudeUserSkillNames(home);
  if (!names.length) return { skills: [] };
  const problem = (text: string): ClaudeUserSkillsCopy => ({ skills: names, problem: `Your skills could not be copied for this turn: ${text}. No message was sent; remove the permission, or check your Claude skills folder.` });
  try {
    const source = path.join(home, 'skills'), hash = createHash('sha256').update(`skills-3\0${path.resolve(home)}`);
    let bytes = 0;
    const skills = names.map((name) => {
      let dir = path.join(source, name);
      try {
        if (fs.lstatSync(dir).isSymbolicLink()) dir = fs.realpathSync(dir);
        if (!fs.statSync(dir).isDirectory() || !fs.statSync(path.join(dir, 'SKILL.md')).isFile()) throw new CopyProblem(`the skill "${name}" links to ${dir}, which is not a folder holding a SKILL.md`);
        hash.update(`${name}\0${dir}\0`);
        const files = skillFiles(dir);
        for (const rel of files) {
          const stat = fs.statSync(path.join(dir, rel));
          bytes += stat.size;
          hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\0`);
        }
        return { name, dir, files };
      } catch (error) { throw error instanceof CopyProblem ? error : new CopyProblem(`the skill "${name}" could not be read (${reason(error)})`); }
    });
    if (bytes > MAX_SKILLS_BYTES) return problem(`they come to ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ${MAX_SKILLS_BYTES / 1024 / 1024} MB limit (version control folders and node_modules are not counted)`);
    const root = path.join(tempDir, `user-skills-${hash.digest('hex').slice(0, 16)}`);
    const whole = (dir: string) => fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json')) && names.every(name => fs.existsSync(path.join(dir, 'skills', name, 'SKILL.md')));
    if (whole(root)) return { root, skills: names };
    return { root: placePlugin(tempDir, root, 'user-skills', CLAUDE_USER_SKILLS_PLUGIN, 'A copy of your own skills.', (building) => {
      for (const { name, dir, files } of skills) {
        try {
          for (const rel of files) {
            const to = path.join(building, 'skills', name, rel);
            fs.mkdirSync(path.dirname(to), { recursive: true });
            if (path.basename(rel).toLowerCase() === 'skill.md') { fs.writeFileSync(to, claudePlainSkill(fs.readFileSync(path.join(dir, rel), 'utf8'))); continue; }
            fs.copyFileSync(path.join(dir, rel), to);
            // a read-only file copies as read-only on Windows; the copy is made writable so it can always be cleared
            const mode = fs.statSync(to).mode;
            if (!(mode & 0o200)) fs.chmodSync(to, mode | 0o200);
          }
        } catch (error) { throw new CopyProblem(`the skill "${name}" could not be copied (${reason(error)})`); }
      }
    }, whole), skills: names };
  } catch (error) { return problem(error instanceof CopyProblem ? error.message : `an unexpected error (${reason(error)})`); }
}

/** The skills copy's folder alone, or undefined with no skills or when it could not be made. */
export function claudeUserSkillsPlugin(home: string, tempDir: string, only?: readonly string[]): string | undefined {
  return claudeUserSkillsCopy(home, tempDir, only).root;
}

/** The plugin the user's own slash commands arrive in: they are named `user-commands:<name>`. */
export const CLAUDE_USER_COMMANDS_PLUGIN = 'user-commands';
// An agent's launch names each command (its exact `skills` list), so the count is bound by the length of a command line.
const MAX_COMMANDS = 300, MAX_COMMANDS_BYTES = 64 * 1024 * 1024;
const COMMAND_FRONTMATTER_KEPT = new Set(['description', 'argument-hint', 'arguments', 'when_to_use', 'disable-model-invocation']);
const SKILL_FRONTMATTER_KEPT = new Set([...COMMAND_FRONTMATTER_KEPT, 'name', 'user-invocable', 'version', 'license']);

/** Markdown files under the commands folder, as relative paths. Left out: links, names starting with a dot, and a folder holding a
 * SKILL.md, which Claude Code reads as one skill rather than as commands. */
function userCommandFiles(root: string, dir = ''): string[] {
  const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1), skill = (name: string) => name.toLowerCase() === 'skill.md';
  if (dir && entries.some(entry => skill(entry.name))) return [];
  return entries.flatMap((entry) => {
    if (entry.name.startsWith('.') || skill(entry.name)) return [];
    const rel = path.join(dir, entry.name);
    return entry.isDirectory() ? userCommandFiles(root, rel) : entry.isFile() && entry.name.endsWith('.md') ? [rel] : [];
  });
}

/** The user's own commands, by the name Claude Code gives each in the plugin: a folder adds a `:`. */
export function claudeUserCommandNames(home: string): string[] {
  try { return userCommandFiles(path.join(home, 'commands')).map(rel => `${CLAUDE_USER_COMMANDS_PLUGIN}:${rel.slice(0, -'.md'.length).split(path.sep).join(':')}`); }
  catch { return []; }
}

/** A command's instructions, without what would act on its own. Measured on the pinned CLI, 2026-10-31 (qa/commands-probe.mts):
 * `allowed-tools: Write` let a write skip the approval prompt, and with the shell on, `allowed-tools: Bash` ran inline shell with no
 * hook and no prompt. So of its frontmatter only what describes it stays (no hooks, model, agent or allow rules), split with Claude
 * Code's own pattern, and a `!` touching a backtick goes, which leaves its inline shell as plain text. */
export function claudePlainCommand(text: string): string { return plainInstructions(text, COMMAND_FRONTMATTER_KEPT); }
/** The same for a skill's SKILL.md, which also keeps its name and what describes it. */
export function claudePlainSkill(text: string): string { return plainInstructions(text, SKILL_FRONTMATTER_KEPT); }
function plainInstructions(text: string, keys: Set<string>): string {
  const match = /^---\s*\n([\s\S]*?)---\s*\n?/.exec(text);
  let keep = false;
  const kept = (match?.[1] ?? '').split(/\r?\n/).filter((line) => {
    if (!/^\s/.test(line)) keep = keys.has(/^([^\s:]+)\s*:/.exec(line)?.[1] ?? '');
    return keep;
  });
  return `${kept.length ? `---\n${kept.join('\n')}\n---\n` : ''}${match ? text.slice(match[0].length) : text}`.replace(/!+(?=`)|(?<=`)!+/g, '');
}

/** The commands copy for a turn: its folder, or, when it could not be made, why (the turn then refuses before input with that). No
 * folder and no problem: no commands to copy. */
export interface ClaudeUserCommandsCopy { root?: string; problem?: string }

/** A plugin folder holding a plain copy of the user's own commands. Named by what it holds, as the skills copy is; `commands-1`
 * covers what claudePlainCommand keeps. Built and put in place as the skills copy is (2026-12-01), so a copy left half-removed or
 * holding a read-only file never blocks the next one. Links under the commands folder stay left out (userCommandFiles). */
export function claudeUserCommandsCopy(home: string, tempDir: string): ClaudeUserCommandsCopy {
  const problem = (text: string): ClaudeUserCommandsCopy => ({ problem: `Your slash commands could not be copied for this turn: ${text}. No message was sent; remove the permission, or check your Claude commands folder.` });
  let files: string[];
  try { files = userCommandFiles(path.join(home, 'commands')); } catch { return {}; }
  if (!files.length) return {};
  if (files.length > MAX_COMMANDS) return problem(`there are ${files.length}, over the ${MAX_COMMANDS} one agent's launch can name`);
  try {
    const source = path.join(home, 'commands'), hash = createHash('sha256').update(`commands-1\0${path.resolve(home)}`);
    let bytes = 0;
    for (const rel of files) {
      const stat = fs.statSync(path.join(source, rel));
      bytes += stat.size;
      hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\0`);
    }
    if (bytes > MAX_COMMANDS_BYTES) return problem(`they come to ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ${MAX_COMMANDS_BYTES / 1024 / 1024} MB limit`);
    const root = path.join(tempDir, `user-commands-${hash.digest('hex').slice(0, 16)}`);
    const whole = (dir: string) => fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json')) && files.every(rel => fs.existsSync(path.join(dir, 'commands', rel)));
    if (whole(root)) return { root };
    return { root: placePlugin(tempDir, root, 'user-commands', CLAUDE_USER_COMMANDS_PLUGIN, 'A copy of your own slash commands, without their allowed-tools, hooks or inline shell.', (building) => {
      for (const rel of files) {
        const target = path.join(building, 'commands', rel);
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, claudePlainCommand(fs.readFileSync(path.join(source, rel), 'utf8')));
        } catch (error) { throw new CopyProblem(`the command ${rel} could not be copied (${reason(error)})`); }
      }
    }, whole) };
  } catch (error) { return problem(error instanceof CopyProblem ? error.message : `an unexpected error (${reason(error)})`); }
}

/** The commands copy's folder alone, or undefined with none or when it could not be made. */
export function claudeUserCommandsPlugin(home: string, tempDir: string): string | undefined {
  return claudeUserCommandsCopy(home, tempDir).root;
}

/** The command a message would run: Claude Code takes a first word of only these characters after a slash as one (/usr/bin/x is text). */
export function claudeTypedCommand(text: string): string | undefined {
  return /^\s*\/([\w:-]+)(?=\s|$)/.exec(text)?.[1];
}

const inside =(root: string, child: string) => { const rel = path.relative(root, child); return !!rel && !climbsOut(rel) && !path.isAbsolute(rel); };

/** The folders of the plugins Claude Code itself would load here: user-scope ones it has enabled, and project-scope ones whose
 * project holds this folder. A record pointing outside <config>/plugins is ignored. Of settings.json it uses only enabledPlugins. */
export function installedClaudePlugins(home: string, cwd: string): string[] {
  try {
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'));
    const installed = read('plugins/installed_plugins.json'), enabled = read('settings.json')?.enabledPlugins ?? {};
    const found = Object.entries(installed.plugins ?? installed).flatMap(([id, value]) => (Array.isArray(value) ? value : [value]).flatMap((entry: any) => {
      if (typeof entry?.installPath !== 'string' || !inside(path.join(home, 'plugins'), path.resolve(entry.installPath)) || !fs.existsSync(entry.installPath)) return [];
      if (entry.scope === 'user') return enabled[id] === true ? [path.resolve(entry.installPath)] : [];
      if (entry.scope !== 'project' || typeof entry.projectPath !== 'string') return [];
      const project = path.resolve(entry.projectPath), here = path.resolve(cwd);
      return project === here || inside(project, here) ? [path.resolve(entry.installPath)] : [];
    }));
    return [...new Set(found)];
  } catch { return []; }
}
