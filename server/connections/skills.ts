import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coded } from '../lib/http.js';
import { systemTool } from '../lib/git-safety.js';
import { climbsOut } from '../lib/paths.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { attachChildProcessCustody } from '../process/child-custody.js';
import type { ProcessHost } from '../process/contract.js';
import type { ConnectionsRegistry } from './registry.js';
import { validateManifest, SCAN_NOTE, type ConnectionManifest, type ConnectionOrigin, type ConnectionRecord, type ConnectionRow, type InstallRecord, type SkillFacts, type SkillFile, type SkillLook, type SkillRuntimeSupport, type SkillScan } from '../../shared/connections.js';

/**
 * Skills (upgrade plan 4b.2, 2026-11-10): the first kind of connection. A skill is a folder holding SKILL.md (its
 * instructions, with a name and description in its front matter) and whatever files it brings: references, templates,
 * scripts.
 *
 * Which tools' skills are read, and how that was confirmed:
 *   Claude Code: <config>/skills/<name>/SKILL.md (CLAUDE_CONFIG_DIR, else ~/.claude), the folder the customizations
 *     reader already copies for the app's own agents (agents/managed/claude-customizations.ts), and a project's
 *     .claude/skills/<name>/SKILL.md.
 *   Codex: $CODEX_HOME/skills/<name>/SKILL.md (else ~/.codex/skills), as Codex's own preinstalled skill-installer skill
 *     states ("Installs into `$CODEX_HOME/skills/<skill-name>`"); its preinstalled skills are in skills/.system and are
 *     listed as built in, never installed over or removed. No project folder for Codex could be confirmed.
 *   Gemini (agy), Grok, Cursor and Local: no skill folder convention could be confirmed from their files on this PC, so
 *     they are listed as not supported yet.
 *
 * Everything here reads, except install and remove, which come only through approved routes. Discovery and the look
 * before installing read files and never run one. A look at a git address fetches into a temporary folder with a time
 * limit and a size cap, with the user's and the system's git configuration, hooks, credential helpers and every protocol
 * but https switched off, and deletes the folder afterwards. Install copies a skill into place whole and records where it
 * came from and its content hash; remove deletes only a skill Agentic OS installed whose files still match that hash.
 * Nothing edits a skill in place.
 */
export type SkillRuntime = 'claude' | 'codex';
export interface SkillPlaces { claudeHome: string; codexHome: string }
export function skillPlaces(env: NodeJS.ProcessEnv = process.env): SkillPlaces {
  return { claudeHome: path.resolve(env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude')), codexHome: path.resolve(env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')) };
}
export interface SkillProject { id: string; name: string; rootPath?: string }

export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
/** Skills shared with the owner in a file (addition D) are recorded under this prefix and kept in the data folder. */
export const SHARED_SKILL_PREFIX = 'skill:shared:';
export const skillId = (runtime: SkillRuntime, level: 'user' | 'built-in', name: string): string => `skill:${runtime}:${level}:${name}`;
export const projectSkillId = (runtime: SkillRuntime, projectId: string, name: string): string => `skill:${runtime}:project:${projectId}:${name}`;

const MAX_FILES_LISTED = 300, MAX_WALK = 5000, MAX_SCAN_BYTES = 512 * 1024, MAX_LINES = 20;
export const MAX_SKILL_BYTES = 64 * 1024 * 1024;
const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd', '.vbs', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb', '.pl', '.php', '.lua', '.exe', '.dll', '.so', '.dylib', '.jar', '.msi', '.com', '.scr']);
const TEXT_EXT = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.xml', '.html', '.ini', '.cfg', '']);
export const NETWORK_RE = /(https?:\/\/|\bcurl\b|\bwget\b|\bfetch\s*\(|Invoke-WebRequest|Invoke-RestMethod|\brequests\.(get|post|put)|\burllib\b|\baxios\b|WebSocket|\bnpm (install|i)\b|\bpip3? install\b|\bgit clone\b|\bnetwork\b|\bdownload)/i;
export const SHELL_RE = /(\bbash\b|\bsh -c\b|\bpowershell\b|\bpwsh\b|\bcmd(\.exe)? \/c\b|\bsubprocess\b|child_process|\bexecSync\b|\bexec\s*\(|\bspawn\s*\(|os\.system|Start-Process|!`|\brun (this|the) (command|script)|\bin a terminal\b|^\s*\$ \S)/i;

const isInside = (root: string, child: string) => { const rel = path.relative(root, child); return !!rel && !climbsOut(rel) && !path.isAbsolute(rel); };

/** Every regular file under a folder, as relative paths with sizes, links and .git left out, sorted. */
function walk(root: string): { files: Array<{ rel: string; bytes: number }>; truncated: boolean } {
  const files: Array<{ rel: string; bytes: number }> = [];
  let truncated = false;
  const visit = (dir: string, depth: number) => {
    if (depth > 12) { truncated = true; return; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return; }
    for (const e of entries) {
      if (files.length >= MAX_WALK) { truncated = true; return; }
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (e.name !== '.git') visit(abs, depth + 1); continue; }
      if (!e.isFile()) continue;
      try { files.push({ rel: path.relative(root, abs).split(path.sep).join('/'), bytes: fs.statSync(abs).size }); } catch { /* gone while reading */ }
    }
  };
  visit(root, 0);
  return { files, truncated };
}

/** sha256 over each file's relative path and bytes, in order: what install records and remove matches. */
export function skillHash(folder: string): string {
  const hash = createHash('sha256').update('skill-1\0');
  for (const f of walk(folder).files) hash.update(`${f.rel}\0${f.bytes}\0`).update(fs.readFileSync(path.join(folder, f.rel))).update('\0');
  return hash.digest('hex');
}

function frontMatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  const fields: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { fields, body: m ? text.slice(m[0].length) : text };
}

const isScript = (rel: string, abs: string, bytes: number): boolean => {
  if (SCRIPT_EXT.has(path.extname(rel).toLowerCase())) return true;
  if (bytes < 2 || bytes > MAX_SCAN_BYTES) return false;
  try { const fd = fs.openSync(abs, 'r'); const b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, 0); fs.closeSync(fd); return b.toString('latin1') === '#!' || b.toString('latin1') === 'MZ'; } catch { return false; }
};

/** What a skill folder holds, and what a plain scan of its files found. Reads files; runs none. */
export function readSkillFolder(folder: string, where: Pick<SkillFacts, 'runtime' | 'level' | 'projectId'> & { shownFolder?: string }): { facts: SkillFacts; name?: string; description: string; version?: string } {
  const { files: all, truncated } = walk(folder);
  const scan: SkillScan = { scripts: [], network: [], shell: [] };
  const files: SkillFile[] = [];
  let bytes = 0;
  for (const f of all) {
    const abs = path.join(folder, f.rel), script = isScript(f.rel, abs, f.bytes);
    bytes += f.bytes;
    if (files.length < MAX_FILES_LISTED) files.push({ path: f.rel, bytes: f.bytes, script });
    if (script) scan.scripts.push(f.rel);
    const ext = path.extname(f.rel).toLowerCase();
    if (f.bytes > MAX_SCAN_BYTES || (!script && !TEXT_EXT.has(ext)) || ['.exe', '.dll', '.so', '.dylib', '.jar', '.msi', '.com', '.scr'].includes(ext)) continue;
    let text: string;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    if (text.includes('\u0000')) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      const shown = `${f.rel}:${i + 1}: ${line.trim().slice(0, 160)}`;
      if (NETWORK_RE.test(line) && scan.network.length < MAX_LINES) scan.network.push(shown);
      if (SHELL_RE.test(line) && scan.shell.length < MAX_LINES) scan.shell.push(shown);
    });
  }
  let fm: ReturnType<typeof frontMatter> = { fields: {}, body: '' };
  try { fm = frontMatter(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')); } catch { /* no instructions */ }
  const firstLines = fm.body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 8).map((l) => l.slice(0, 200));
  return {
    facts: { runtime: where.runtime, level: where.level, ...(where.projectId ? { projectId: where.projectId } : {}), folder: where.shownFolder ?? folder, files, moreFiles: Math.max(0, all.length - files.length) + (truncated ? 1 : 0), bytes, scan, firstLines },
    name: fm.fields.name?.slice(0, 120),
    description: (fm.fields.description ?? '').slice(0, 300),
    version: fm.fields.version?.slice(0, 40),
  };
}

/** A skill's manifest, derived: scripts and network from the scan; what it reads and whether it acts are never declared
 * by a skill, so they are assumed, cautiously. */
export function skillManifest(id: string, read: ReturnType<typeof readSkillFolder>, fallbackName: string, origin: ConnectionOrigin): ConnectionManifest {
  const scan = read.facts.scan;
  return validateManifest({ schema: 1, id, kind: 'skill', name: read.name || fallbackName, description: read.description, version: read.version, origin, needs: { runtimes: [read.facts.runtime] }, may: { scripts: scan.scripts.length > 0 || scan.shell.length > 0, network: scan.network.length > 0 } }).manifest!;
}

const RUNTIME_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Gemini (agy)', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };

export interface SkillsOptions {
  places: SkillPlaces;
  registry: ConnectionsRegistry;
  dataDir: string;
  projects: () => SkillProject[];
  /** git protocols a look may fetch over: https only, unless a test names file for a local fixture. */
  gitProtocols?: string[];
  gitTimeoutMs?: number;
  gitMaxBytes?: number;
  gitBinary?: string;
  /** Optional unified ProcessHost getter (A8): routes bounded git tree kills through the Win32 broker with safe fallback. */
  processHost?: () => ProcessHost | undefined;
}

export type SkillSource = { folder: string } | { git: { url: string; path?: string; ref?: string } };
interface Found { id: string; manifest: ConnectionManifest; facts: SkillFacts }

export class SkillsService {
  constructor(private readonly opts: SkillsOptions) {}

  /** Per tool: whether its skills are read and placed, where, and whether Agentic OS chooses them per session. */
  support(): SkillRuntimeSupport[] {
    const { claudeHome, codexHome } = this.opts.places;
    const no = (runtime: string): SkillRuntimeSupport => ({ runtime, label: RUNTIME_LABEL[runtime] ?? runtime, supported: false, how: 'No skill folder convention could be confirmed from its own files on this PC.', perSession: false, perSessionNote: '' });
    return [
      { runtime: 'claude', label: RUNTIME_LABEL.claude!, supported: true, how: 'Claude Code reads <config>/skills/<name>/SKILL.md (the folder Lattice Aspect already copies for its own agents) and a project\'s .claude/skills.', userFolder: path.join(claudeHome, 'skills'), projectFolder: path.join('<project>', '.claude', 'skills'), perSession: true,
        perSessionNote: 'Lattice Aspect hands its own Claude agents that have the skills permission only your skills that are on for them. Claude Code sessions outside Lattice Aspect load every skill in the folder, and a project\'s skills load for every session in that project.' },
      { runtime: 'codex', label: RUNTIME_LABEL.codex!, supported: true, how: 'Codex\'s own preinstalled skill-installer installs into $CODEX_HOME/skills/<name>; its preinstalled skills are in skills/.system.', userFolder: path.join(codexHome, 'skills'), perSession: false,
        perSessionNote: 'A Codex skill is on for every Codex session (for agents Lattice Aspect runs, every one with the skills permission); Lattice Aspect does not choose them per session yet, so only install and remove are offered.' },
      no('antigravity'), no('grok'),
      { ...no('opencode'), how: 'OpenCode manages its native skills in the private runtime. Lattice Aspect does not inventory or install them through Connections.' },
      no('local'),
    ];
  }

  private roots(): Array<{ runtime: SkillRuntime; level: 'user' | 'project' | 'built-in'; root: string; project?: SkillProject }> {
    const { claudeHome, codexHome } = this.opts.places;
    return [
      { runtime: 'claude', level: 'user', root: path.join(claudeHome, 'skills') },
      ...this.opts.projects().filter((p) => p.rootPath).map((p) => ({ runtime: 'claude' as const, level: 'project' as const, root: path.join(p.rootPath!, '.claude', 'skills'), project: p })),
      { runtime: 'codex', level: 'user', root: path.join(codexHome, 'skills') },
      { runtime: 'codex', level: 'built-in', root: path.join(codexHome, 'skills', '.system') },
    ];
  }

  /** Every skill the supported tools have, read-only. A folder counts when it holds SKILL.md; dot-folders and links are left out. */
  discover(): Found[] {
    const found: Found[] = [];
    for (const r of this.roots()) {
      let names: string[];
      try { names = fs.readdirSync(r.root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && SKILL_NAME_RE.test(e.name) && fs.existsSync(path.join(r.root, e.name, 'SKILL.md'))).map((e) => e.name).sort(); } catch { continue; }
      for (const name of names.slice(0, 500)) {
        const folder = path.join(r.root, name), id = r.level === 'project' ? projectSkillId(r.runtime, r.project!.id, name) : skillId(r.runtime, r.level, name);
        const read = readSkillFolder(folder, { runtime: r.runtime, level: r.level, ...(r.project ? { projectId: r.project.id } : {}) });
        found.push({ id, facts: read.facts, manifest: skillManifest(id, read, name, r.level === 'built-in' ? { type: 'built-in', note: `preinstalled with ${RUNTIME_LABEL[r.runtime]}` } : { type: 'folder', path: folder }) });
      }
    }
    return found;
  }

  /** What a row may offer: choosing per session only for Claude's own user-level skills; remove only for what this app installed. */
  private can(facts: SkillFacts | undefined, installed: boolean): { can: ConnectionRow['can']; note?: string } {
    const perSession = !!facts && facts.runtime === 'claude' && facts.level === 'user';
    const note = !facts ? 'Its folder is gone.' : facts.level === 'built-in' ? `Preinstalled with ${RUNTIME_LABEL[facts.runtime]}: shown only.` : perSession ? undefined : facts.runtime === 'codex' ? 'On for every Codex session; Lattice Aspect does not choose Codex skills per session yet.' : 'A project\'s skill is on for every session in that project; Lattice Aspect cannot choose it per session.';
    return { can: { toggle: perSession, scope: perSession, remove: installed }, ...(note ? { note } : {}) };
  }

  /**
   * Skills shared with the owner in a file (upgrade plan, addition D; server/share/import.ts): kept whole in the app's own
   * data folder, recorded off, in no tool's skill folder. Their row can be looked at, installed for a tool from its folder
   * (the owner's act, after the look) and removed; it is never switched on where it is.
   */
  sharedFolder(name: string): string { return path.join(this.opts.dataDir, 'connections', 'shared', name); }
  private sharedRow(r: ConnectionRecord): ConnectionRow {
    const name = r.id.slice(SHARED_SKILL_PREFIX.length), folder = this.sharedFolder(name);
    const facts = fs.existsSync(path.join(folder, 'SKILL.md')) ? readSkillFolder(folder, { runtime: 'shared', level: 'user' }).facts : undefined;
    return { ...r, recorded: true, ...(facts ? { skill: facts } : {}), shared: { folder }, can: { toggle: false, scope: false, remove: true }, note: facts ? 'Shared with you, and off: it is in no AI tool\'s skill folder, so no agent has it. Look at it first, then install it for a tool to use it.' : 'Its folder is gone.' };
  }

  /** The skill rows for the Connections report: each discovered skill, with its record where there is one. */
  rows(): ConnectionRow[] {
    const found = this.discover(), byId = new Map(found.map((f) => [f.id, f])), now = new Date().toISOString();
    const recorded = this.opts.registry.list().filter((r) => r.manifest.kind === 'skill').map((r): ConnectionRow => {
      if (r.id.startsWith(SHARED_SKILL_PREFIX)) return this.sharedRow(r);
      const f = byId.get(r.id);
      return { ...r, recorded: true, ...(f ? { skill: f.facts } : {}), ...this.can(f?.facts, !!r.installed) };
    });
    const ids = new Set(recorded.map((r) => r.id));
    const fresh = found.filter((f) => !ids.has(f.id)).map((f): ConnectionRow => ({ id: f.id, manifest: f.manifest, on: true, scope: { everyone: true, agents: [], teams: [], projects: [] }, updatedAt: now, recorded: false, skill: f.facts, ...this.can(f.facts, false) }));
    return [...recorded, ...fresh];
  }

  /** A discovered skill that can be chosen per session, recorded as the tool has it (on for everyone) so it can be changed. */
  ensureRecorded(id: string, by: string): void {
    if (this.opts.registry.get(id)) return;
    const f = this.discover().find((x) => x.id === id);
    if (!f) return;
    if (!this.can(f.facts, false).can.toggle) throw coded('This skill cannot be chosen per session: install and remove are what apply to it.', 'UNSUPPORTED');
    this.opts.registry.add(f.manifest, by, { on: true, summary: `${f.manifest.name} recorded as found in ${f.facts.folder}, on for everyone as Claude Code has it.` });
  }

  // ---------- the look before installing, install and remove ----------

  /** A folder to read a skill from: an absolute local path (never a network share) holding SKILL.md. */
  private localFolder(raw: string): string {
    const p = raw.trim();
    if (!p || /^[\\/]{2}/.test(p) || !path.isAbsolute(p)) throw coded('Give the skill\'s folder as a full path on this PC (not a network share).', 'BAD_REQUEST');
    const abs = path.resolve(p);
    let st: fs.Stats;
    try { st = fs.lstatSync(abs); } catch { throw coded('That folder does not exist.', 'NOT_FOUND'); }
    if (!st.isDirectory()) throw coded('That path is not a folder (links are not followed).', 'BAD_REQUEST');
    if (!fs.existsSync(path.join(abs, 'SKILL.md'))) throw coded('That folder holds no SKILL.md, so it is not a skill.', 'BAD_REQUEST');
    return abs;
  }

  private gitAddress(input: { url: string; path?: string; ref?: string }): { url: string; sub?: string; ref?: string; name: string } {
    let u: URL;
    try { u = new URL(input.url.trim()); } catch { throw coded('That is not a git address. Give an https:// address.', 'BAD_REQUEST'); }
    const protocols = this.opts.gitProtocols ?? ['https'];
    if (!protocols.includes(u.protocol.replace(/:$/, ''))) throw coded('Only https:// git addresses are fetched.', 'BAD_REQUEST');
    // link, never take: a sign-in in the address is refused, and no stored sign-in is used to fetch
    if (u.username || u.password) throw coded('A git address with a sign-in in it is refused: Lattice Aspect fetches only public addresses and never uses a stored sign-in.', 'BAD_REQUEST');
    const sub = input.path?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (sub && (sub.split('/').some((s) => s === '..' || s === '.' || !s) || sub.length > 300)) throw coded('The path inside the repository must be a plain relative path.', 'BAD_REQUEST');
    const ref = input.ref?.trim();
    if (ref && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref)) throw coded('The branch or tag name has characters git does not take here.', 'BAD_REQUEST');
    const name = (sub ? sub.split('/').pop()! : u.pathname.split('/').filter(Boolean).pop() ?? '').replace(/\.git$/i, '');
    return { url: u.toString(), ...(sub ? { sub } : {}), ...(ref ? { ref } : {}), name };
  }

  /** Fetches a git address into a new temporary folder, runs `use` on it, and deletes the folder whatever happens. */
  private async withClone<T>(input: { url: string; path?: string; ref?: string }, use: (folder: string, where: ReturnType<SkillsService['gitAddress']>) => T | Promise<T>): Promise<T> {
    const where = this.gitAddress(input);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-skill-look-'));
    try {
      const dest = path.join(temp, 'repo'), hooks = path.join(temp, 'no-hooks'), emptyConfig = path.join(temp, 'empty.gitconfig');
      fs.mkdirSync(hooks); fs.writeFileSync(emptyConfig, '');
      const protocols = (this.opts.gitProtocols ?? ['https']).flatMap((p) => ['-c', `protocol.${p}.allow=always`]);
      const args = ['-c', 'protocol.allow=never', ...protocols, '-c', `core.hooksPath=${hooks}`, '-c', 'credential.helper=', '-c', 'core.symlinks=false', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'core.askPass=',
        'clone', '--depth', '1', '--single-branch', '--no-tags', '--quiet', ...(where.ref ? ['--branch', where.ref] : []), '--', where.url, dest];
      await this.runGit(args, temp, emptyConfig, dest);
      const folder = where.sub ? path.join(dest, ...where.sub.split('/')) : dest;
      if (!isInside(temp, folder) && folder !== dest) throw coded('That path is outside the repository.', 'BAD_REQUEST');
      if (!fs.existsSync(path.join(folder, 'SKILL.md'))) throw coded(where.sub ? `There is no SKILL.md at ${where.sub} in that repository.` : 'There is no SKILL.md at the top of that repository. Name the skill\'s folder inside it.', 'BAD_REQUEST');
      return await use(folder, where);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  /** git with a time limit and a size cap on what it writes; ended by its own PID (and its children) when either is passed. */
  private runGit(args: string[], cwd: string, emptyConfig: string, dest: string): Promise<void> {
    const limit = this.opts.gitTimeoutMs ?? 60_000, cap = this.opts.gitMaxBytes ?? 50 * 1024 * 1024;
    // without the service's own keys (security review 6.3, L3)
    const env: NodeJS.ProcessEnv = { ...withoutServiceSecrets(process.env), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_LFS_SKIP_SMUDGE: '1', GIT_ALLOW_PROTOCOL: (this.opts.gitProtocols ?? ['https']).join(':') };
    for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|SSH|SSH_COMMAND|PROXY_COMMAND|EXEC_PATH)$/.test(k)) delete env[k];
    return new Promise((resolve, reject) => {
      const gitBin = this.opts.gitBinary ?? 'git';
      const child = spawn(gitBin, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      const custody = attachChildProcessCustody({
        host: this.opts.processHost?.(),
        key: `skills-git:${randomUUID()}`,
        child,
        executablePath: gitBin,
        activeProcessLimit: 16,
      });
      let stderr = '', ended: string | undefined, stopUnresolved: string | undefined;
      let settled = false;
      let stopWork: Promise<void> | undefined;
      let closeDeadline: NodeJS.Timeout | undefined;
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(sizer);
        if (closeDeadline) clearTimeout(closeDeadline);
        void custody?.release();
        reject(err);
      };
      const fallbackKill = (): Promise<boolean> => {
        if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(false);
        if (process.platform === 'win32' && child.pid) {
          return new Promise<boolean>((done) => {
            execFile(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (err) => done(!err));
          });
        }
        try {
          return Promise.resolve(child.kill('SIGKILL'));
        } catch {
          return Promise.resolve(false);
        }
      };
      const stop = (why: string) => {
        if (ended) return;
        ended = why;
        clearTimeout(timer);
        clearInterval(sizer);
        stopWork = (async () => {
          let treeEnded = false;
          if (custody) {
            treeEnded = await custody.terminateViaHost({ adopt: true }).catch(() => false);
          }
          if (!treeEnded) {
            const attached = custody?.isJobAttached() ?? false;
            const remaining = custody?.lastTreeRemaining();
            const childAlive = child.exitCode === null && child.signalCode === null;
            if (childAlive) {
              const fallbackOk = await fallbackKill();
              if (fallbackOk && !(attached && remaining !== undefined && remaining > 0)) {
                treeEnded = true;
              } else {
                stopUnresolved = `${why} Stopping git and its descendant processes could not be confirmed${remaining && remaining > 0 ? ` (${remaining} remaining in job)` : ''}.`;
              }
            } else if (attached && (remaining === undefined || remaining > 0)) {
              stopUnresolved = `${why} Stopping git and its descendant processes could not be confirmed${remaining && remaining > 0 ? ` (${remaining} remaining in job)` : ''}.`;
            } else {
              treeEnded = true;
            }
          }
          if (stopUnresolved) {
            child.stderr?.destroy();
            finishReject(coded(`Not fetched. ${stopUnresolved}`, 'UNAVAILABLE'));
            return;
          }
          if (!settled) {
            closeDeadline = setTimeout(() => {
              child.stderr?.destroy();
              finishReject(coded(`Not fetched. ${why} git did not close in time; process and descendant cleanup is unresolved.`, 'UNAVAILABLE'));
            }, 5_000);
            closeDeadline.unref?.();
          }
        })();
      };
      const timer = setTimeout(() => stop(`It took longer than ${Math.round(limit / 1000)} s, so the fetch was stopped.`), limit);
      const sizer = setInterval(() => { if (folderBytes(dest, cap) > cap) stop(`It is larger than ${Math.round(cap / 1024 / 1024)} MB, so the fetch was stopped.`); }, 300);
      child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
      child.on('exit', () => { if (ended) child.stderr?.destroy(); });
      child.on('error', (error) => { finishReject(coded(`git could not be started here (${error.message}). Looking at a folder works without it.`, 'UNAVAILABLE')); });
      child.on('close', (code) => {
        clearTimeout(timer); clearInterval(sizer);
        if (closeDeadline) clearTimeout(closeDeadline);
        if (ended) {
          const endedWhy = ended;
          void Promise.resolve(stopWork).finally(() => {
            if (settled) return;
            if (stopUnresolved) {
              finishReject(coded(`Not fetched. ${stopUnresolved}`, 'UNAVAILABLE'));
              return;
            }
            finishReject(coded(`Not fetched. ${endedWhy}`, /longer than/.test(endedWhy) ? 'UNAVAILABLE' : 'TOO_LARGE'));
          });
          return;
        }
        if (settled) return;
        settled = true;
        void custody?.release();
        if (code !== 0) return reject(coded(`git could not fetch that address: ${stderr.trim().split(/\r?\n/).pop()?.slice(0, 300) || `it ended with code ${code}`}`, 'BAD_REQUEST'));
        if (folderBytes(dest, cap) > cap) return reject(coded(`Not fetched. It is larger than ${Math.round(cap / 1024 / 1024)} MB.`, 'TOO_LARGE'));
        resolve();
      });
    });
  }

  /** What a skill contains, from a folder or a git address, without installing or running anything. */
  async look(source: SkillSource, runtime: SkillRuntime = 'claude'): Promise<SkillLook> {
    if ('folder' in source) {
      const folder = this.localFolder(source.folder), name = path.basename(folder);
      return this.lookAt(folder, { type: 'folder', path: folder }, name, runtime, 'Read from the folder; nothing was copied or run.');
    }
    return this.withClone(source.git, (folder, where) => this.lookAt(folder, { type: 'git', url: where.url, ...(where.ref ? { ref: where.ref } : {}) }, where.name, runtime, `Fetched into a temporary folder (depth 1, no hooks, no stored sign-in, no git settings of yours), read, and deleted. Nothing was run.`, `${where.url}${where.sub ? ` › ${where.sub}` : ''}`));
  }

  private lookAt(folder: string, origin: ConnectionOrigin, fallback: string, runtime: SkillRuntime, how: string, shownFolder?: string): SkillLook {
    const read = readSkillFolder(folder, { runtime, level: 'user', ...(shownFolder ? { shownFolder } : {}) });
    const manifest = skillManifest(skillId(runtime, 'user', fallback || 'skill'), read, fallback, origin);
    return { source: origin, name: manifest.name, description: manifest.description, manifest, facts: read.facts, how: `${how} ${SCAN_NOTE}` };
  }

  private target(runtime: SkillRuntime, level: 'user' | 'project', projectId?: string): { root: string; project?: SkillProject } {
    if (level === 'user') return { root: path.join(runtime === 'claude' ? this.opts.places.claudeHome : this.opts.places.codexHome, 'skills') };
    if (runtime !== 'claude') throw coded('Codex has no project skill folder Lattice Aspect could confirm; install it for your user instead.', 'UNSUPPORTED');
    const project = this.opts.projects().find((p) => p.id === projectId);
    if (!project?.rootPath || !fs.existsSync(project.rootPath)) throw coded('That project is not registered here, or its folder is gone.', 'NOT_FOUND');
    return { root: path.join(project.rootPath, '.claude', 'skills'), project };
  }

  /**
   * Copies a skill into a tool's skill folder, whole: built beside the folder, then moved into place. An existing skill of
   * the same name is never replaced without `replace` (the second confirmation); when it is, a copy of it is kept in the
   * data folder first. The record holds where it came from and its content hash.
   */
  async install(input: { source: SkillSource; runtime: SkillRuntime; level: 'user' | 'project'; projectId?: string; name?: string; replace?: boolean }, by: string): Promise<{ id: string; folder: string; hash: string; replaced?: string }> {
    const { root, project } = this.target(input.runtime, input.level, input.projectId);
    const place = (from: string, origin: ConnectionOrigin, fallback: string) => {
      const name = (input.name ?? fallback).trim();
      if (!SKILL_NAME_RE.test(name)) throw coded('A skill\'s name must be letters, digits, spaces and . _ -, up to 128 characters.', 'BAD_REQUEST');
      const size = walk(from).files.reduce((n, f) => n + f.bytes, 0);
      if (size > MAX_SKILL_BYTES) throw coded(`That skill is larger than ${MAX_SKILL_BYTES / 1024 / 1024} MB, so it is not installed.`, 'TOO_LARGE');
      const folder = path.join(root, name);
      if (!isInside(root, folder)) throw coded('That name would place the skill outside the skill folder.', 'BAD_REQUEST');
      const id = project ? projectSkillId(input.runtime, project.id, name) : skillId(input.runtime, 'user', name);
      let replaced: string | undefined;
      if (fs.existsSync(folder)) {
        if (!input.replace) throw coded(`A skill named "${name}" is already in ${root}. Installing would replace it; confirm a second time to replace it (a copy of it is kept first).`, 'CONFIRM_REQUIRED');
        if (fs.lstatSync(folder).isSymbolicLink()) throw coded(`"${name}" in ${root} is a link; Lattice Aspect does not replace a link.`, 'CONFLICT');
        replaced = path.join(this.opts.dataDir, 'connections', 'replaced', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        fs.mkdirSync(path.dirname(replaced), { recursive: true });
        fs.cpSync(folder, replaced, { recursive: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() });
      }
      const building = path.join(path.dirname(root), `.aos-skill-${randomUUID()}`);
      try {
        for (const f of walk(from).files) { const to = path.join(building, ...f.rel.split('/')); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(from, f.rel), to); }
        fs.mkdirSync(root, { recursive: true });
        if (replaced) fs.rmSync(folder, { recursive: true, force: true });
        fs.renameSync(building, folder);
      } catch (error) {
        fs.rmSync(building, { recursive: true, force: true });
        throw error;
      }
      const hash = skillHash(folder), read = readSkillFolder(folder, { runtime: input.runtime, level: input.level, ...(project ? { projectId: project.id } : {}) });
      const installed: InstallRecord = { runtime: input.runtime, level: input.level, ...(project ? { projectId: project.id } : {}), folder, hash, at: new Date().toISOString(), by };
      const manifest = skillManifest(id, read, name, origin);
      const summary = `${manifest.name} installed for ${RUNTIME_LABEL[input.runtime]} in ${folder} from ${origin.type === 'git' ? origin.url : origin.type === 'folder' ? origin.path : 'a built-in'} (sha256 ${hash.slice(0, 12)})${replaced ? `, replacing the skill there (kept in ${replaced})` : ''}.`;
      this.opts.registry.install(manifest, installed, by, summary);
      return { id, folder, hash, ...(replaced ? { replaced } : {}) };
    };
    if ('folder' in input.source) { const from = this.localFolder(input.source.folder); return place(from, { type: 'folder', path: from }, path.basename(from)); }
    return this.withClone(input.source.git, (from, where) => place(from, { type: 'git', url: where.url, ...(where.ref ? { ref: where.ref } : {}) }, where.name));
  }

  /** Removes a skill Agentic OS installed, only while its folder still matches what was installed. Anything else is refused. */
  remove(id: string, by: string): { removed: string } {
    const record = this.opts.registry.get(id);
    // a skill shared with the owner (addition D): its copy in the app's own data folder, and its record
    if (record && record.manifest.kind === 'skill' && id.startsWith(SHARED_SKILL_PREFIX)) {
      const name = id.slice(SHARED_SKILL_PREFIX.length), root = path.join(this.opts.dataDir, 'connections', 'shared'), folder = this.sharedFolder(name);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || path.dirname(path.resolve(folder)) !== path.resolve(root)) throw coded('Its folder is not where shared skills are kept, so nothing was removed.', 'CONFLICT');
      if (fs.existsSync(folder)) {
        if (fs.lstatSync(folder).isSymbolicLink()) throw coded('Its folder is now a link, so nothing was removed.', 'CONFLICT');
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      this.opts.registry.remove(id, by, `${record.manifest.name}, shared with you, removed (its copy in the app's data folder deleted; no tool had it).`);
      return { removed: folder };
    }
    if (!record || record.manifest.kind !== 'skill' || !record.installed) throw coded('Lattice Aspect did not install this skill, so it does not remove it. Remove it in its own tool, or delete its folder yourself.', 'CONFLICT');
    const { folder, hash, runtime, level, projectId } = record.installed;
    const root = level === 'user' ? path.join(runtime === 'claude' ? this.opts.places.claudeHome : this.opts.places.codexHome, 'skills') : path.join(this.opts.projects().find((p) => p.id === projectId)?.rootPath ?? '\0', '.claude', 'skills');
    if (!isInside(root, path.resolve(folder)) || path.dirname(path.resolve(folder)) !== path.resolve(root)) throw coded('Its recorded folder is not directly in that tool\'s skill folder, so nothing was removed.', 'CONFLICT');
    if (!fs.existsSync(folder)) { this.opts.registry.remove(id, by, `${record.manifest.name}: its folder ${folder} was already gone; the record is removed.`); return { removed: folder }; }
    if (fs.lstatSync(folder).isSymbolicLink()) throw coded('Its folder is now a link, so nothing was removed.', 'CONFLICT');
    if (skillHash(folder) !== hash) throw coded(`${record.manifest.name} has changed since Lattice Aspect installed it, so nothing was removed. Remove it yourself if you mean to.`, 'CONFLICT');
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    this.opts.registry.remove(id, by, `${record.manifest.name} removed from ${folder} (it matched what was installed).`);
    return { removed: folder };
  }
}

/** Bytes under a folder, stopping once past the cap. */
function folderBytes(dir: string, cap: number): number {
  let total = 0;
  const visit = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (total > cap) return;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) visit(abs);
      else if (e.isFile()) { try { total += fs.statSync(abs).size; } catch { /* written meanwhile */ } }
    }
  };
  visit(dir);
  return total;
}
