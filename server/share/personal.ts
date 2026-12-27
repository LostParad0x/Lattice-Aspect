import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppContext } from '../app.js';
import { ownerName } from '../lib/owner.js';
import { LoopSlice } from '../lib/loop-yield.js';

/**
 * What a shared file must never carry (upgrade plan, addition D): anything of this PC or of the person, and anything that
 * looks like a secret. The export is built from named fields only (export.ts); this is the second line: every text in a
 * file is checked here before it is offered, and a file that holds any of these is refused with what it is and where,
 * never the value itself.
 *
 * This PC's own values: its name, the signed-in Windows user, the owner's name, the private deny list the repository's
 * own check reads (AOS_PERSONAL_DENY), the gateway clients this app knows, and every folder that is one PC's: the home
 * and data folders, the vault, each project's folder and the project roots. The kinds, as the repository's own check
 * (scripts/check-personal.mjs) names them: a path under a user profile with a real user name, an e-mail address outside the
 * example domains, a tailnet name or address, a home-network address, a computer name of the form Windows gives a new PC.
 * And secrets: private keys, provider keys and tokens, and a key, token, secret or password written as a value.
 *
 * A path under a user profile in a skill's text is the one value that is rewritten rather than refused (to
 * C:\Users\you\...), and the export says how many: a skill often names its own folder that way.
 */
export interface PersonalValues {
  /** Words: matched whole, any case. */
  words: Array<{ value: string; kind: string }>;
  /** Folders: matched anywhere, any case, with either slash. */
  paths: Array<{ value: string; kind: string }>;
}

/** User folder names that are placeholders, not people (as scripts/check-personal.mjs has them). */
const PLACEHOLDER_USERS = ['you', 'me', 'someone', 'user', 'username', 'example', 'owner', 'name', 'private', 'public', 'default', 'all', 'test'];
/** Words too common to refuse a file for: a login of this kind says nothing about anyone. */
const GENERIC = new Set([...PLACEHOLDER_USERS, 'admin', 'administrator', 'guest', 'dev', 'developer', 'root', 'pc', 'desktop', 'laptop', 'local', 'home', 'work', 'agent', 'agents', 'vault', 'notes', 'obsidian', 'documents', 'projects', 'data']);

/** This PC's own values, read now (tests pass their own). Nothing is stored. */
export function personalValuesOf(ctx: Pick<AppContext, 'config' | 'store' | 'connections'>, extra: Partial<PersonalValues> = {}): PersonalValues {
  const words: PersonalValues['words'] = [];
  const word = (value: string | null | undefined, kind: string) => { const v = value?.trim(); if (v && v.length >= 3 && !GENERIC.has(v.toLowerCase())) words.push({ value: v, kind }); };
  try { word(os.hostname(), 'this PC\'s name'); } catch { /* no name */ }
  try { word(os.userInfo().username, 'your Windows user name'); } catch { /* no user */ }
  word(ownerName(), 'your name');
  const deny = process.env.AOS_PERSONAL_DENY;
  if (deny) { try { for (const l of fs.readFileSync(deny, 'utf8').split(/\r?\n/)) if (l.trim() && !l.trim().startsWith('#')) word(l, 'a value from your private deny list'); } catch { /* unreadable: none */ } }
  for (const r of ctx.connections.list()) if (r.id.startsWith('assistant:')) word(r.id.slice('assistant:'.length), 'a gateway client\'s name');
  const paths: PersonalValues['paths'] = [];
  const folder = (value: string | null | undefined, kind: string) => { if (value && value.length >= 4 && path.isAbsolute(value)) paths.push({ value: path.resolve(value), kind }); };
  folder(os.homedir(), 'your home folder');
  folder(ctx.config.dataDir, 'the app\'s data folder');
  folder(ctx.config.vaultPath, 'your vault\'s folder');
  if (ctx.config.vaultPath) word(path.basename(ctx.config.vaultPath), 'your vault\'s name');
  for (const r of ctx.config.roots ?? []) folder(r, 'a project root');
  for (const p of ctx.store.state.projects) folder(p.rootPath, 'a project\'s folder');
  return { words: [...words, ...(extra.words ?? [])], paths: [...paths, ...(extra.paths ?? [])] };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = String.raw`(?:\\{1,2}|/)`;

/**
 * The kinds of personal and secret value, each with the words a refusal uses. Every pattern is bounded (no unbounded run
 * before the part that must match), and the costly ones run only when the text holds what they need (`needs`): the
 * review's text of 64,000 short dotted words took 11.5 s through the earlier patterns, and a 512 KB skill minutes.
 */
const KINDS: Array<{ kind: string; re: RegExp; needs?: RegExp; allow?: (m: RegExpMatchArray) => boolean }> = [
  { kind: 'a path under a user profile with a real user name', needs: /users/i, re: new RegExp(String.raw`(?:\b[A-Za-z]:|(?<![\w.])/[a-z])${SEP}Users${SEP}([A-Za-z0-9._-]{1,64})`, 'gi'), allow: (m) => m[1]!.length < 2 || PLACEHOLDER_USERS.includes(m[1]!.toLowerCase()) },
  { kind: 'a home folder path with a real user name', needs: /\/home\//, re: /(?<![\w.])\/home\/([A-Za-z0-9._-]{1,64})/g, allow: (m) => PLACEHOLDER_USERS.includes(m[1]!.toLowerCase()) },
  { kind: 'an e-mail address', needs: /@/, re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@((?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24})(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g, allow: (m) => /(?:^|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com)$/i.test(m[1]!) || /\.(?:example|invalid|test|localhost)$/i.test(m[1]!) },
  { kind: 'a tailnet name', needs: /ts\.net/i, re: /(?<![a-z0-9-])(?:[a-z0-9-]{1,63}\.){1,10}ts\.net(?!\.?[a-z0-9-])/gi, allow: (m) => /(?:^|\.)(?:example|tailnet)\.ts\.net$/i.test(m[0]) },
  { kind: 'a tailnet address', needs: /\b100\./, re: /\b100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}\b/g },
  { kind: 'a home-network address', re: /(?<![\d.])(?:192\.168|10\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}(?![.\d])/g },
  { kind: 'a computer name', re: /\b(?:DESKTOP|LAPTOP)-[A-Z0-9]{7}\b/g },
  { kind: 'a private key', re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g },
  { kind: 'what looks like a provider key or token', re: /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})/g },
  { kind: 'a webhook address with its secret', re: /hooks\.slack\.com\/services\/[A-Za-z0-9/]{10,}|discord(?:app)?\.com\/api\/webhooks\/[0-9]{5,}\/[A-Za-z0-9_-]{10,}/gi },
  { kind: 'a password inside an address', needs: /:\/\//, re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'<>]{1,64}:[^\s/@"'<>]{1,128}@/gi },
  { kind: 'what looks like a sign-in written as Basic', re: /\bBasic\s+(?=[A-Za-z0-9+/]{0,200}[0-9+/=])[A-Za-z0-9+/]{12,}={0,2}/g },
  // any name holding KEY, TOKEN, SECRET, PASSWORD, PASSWD, PWD or CREDENTIAL(S), then : or =, then a value of 8 or more
  // (AWS_SECRET_ACCESS_KEY=, DB_PASSWORD=, HF_TOKEN=, "apiKey":), placeholders left alone
  { kind: 'what looks like a key, token, secret or password written as a value', re: /(?:key|token|secret|passw(?:or)?d|pwd|credentials?)[A-Za-z0-9_.-]{0,64}["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?!<|\$\{|\$[A-Za-z_]|%[A-Za-z_]{1,40}%|your|xxx|\.\.\.|example|changeme|placeholder|\*{3})[^\s"'`,;]{8,}/gi },
  { kind: 'what looks like a bearer token', re: /\bBearer\s+(?!<|\$|your)[A-Za-z0-9._~+/-]{24,}=*/g },
];
/** The most text one check reads: a shared file is at most 2 MB, and nothing is offered that was not read whole. */
export const CHECK_BUDGET = 3 * 1024 * 1024;

/** Every string in a value, with where it is (field names joined), so a refusal can say which field holds what. */
function strings(v: unknown, at: string, out: Array<{ at: string; text: string }>, depth = 0): void {
  if (depth > 12) return;
  if (typeof v === 'string') out.push({ at, text: v });
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${at}[${i}]`, out, depth + 1));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) strings(x, at ? `${at}.${k}` : k, out, depth + 1);
}

/**
 * What in a file is personal or secret: one line per finding, saying what kind and in which field, never the value. It
 * reads at most CHECK_BUDGET characters (more is refused, unread), and gives the service's event loop a turn whenever a
 * slice of work has run (server/lib/loop-yield.ts), so no export holds the app.
 */
export async function personalProblems(file: unknown, values: PersonalValues): Promise<string[]> {
  const found: string[] = [];
  const list: Array<{ at: string; text: string }> = [];
  strings(file, '', list);
  if (list.reduce((n, s) => n + s.text.length, 0) > CHECK_BUDGET) return [`the file holds more text than can be checked (${Math.round(CHECK_BUDGET / 1024 / 1024)} MB), so it is not offered`];
  const say = (kind: string, at: string) => { const line = `${at || 'the file'} holds ${kind}`; if (!found.includes(line)) found.push(line); };
  const words = values.words.map((w) => ({ kind: w.kind, re: new RegExp(`(?<![A-Za-z0-9])${escape(w.value)}(?![A-Za-z0-9])`, 'i') }));
  const paths = values.paths.map((p) => ({ kind: p.kind, value: p.value.replace(/\//g, '\\').toLowerCase() }));
  const slice = new LoopSlice();
  for (const { at, text } of list) {
    for (const { kind, re, needs, allow } of KINDS) {
      if (needs && !needs.test(text)) continue;
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) if (!allow?.(m)) { say(kind, at); break; }
      await slice.pauseIfDue();
    }
    for (const w of words) if (w.re.test(text)) say(w.kind, at);
    const plain = text.replace(/\\\\/g, '\\').replace(/\//g, '\\').toLowerCase();
    for (const p of paths) if (plain.includes(p.value)) say(p.kind, at);
    await slice.pauseIfDue();
  }
  return found;
}

/** A skill's text with each path under a real user's profile written as C:\Users\you (a placeholder), and how many. */
export function withoutProfilePaths(text: string): { text: string; count: number } {
  let count = 0;
  const re = new RegExp(String.raw`(\b[A-Za-z]:|(?<![\w.])/[a-z])(${SEP})Users(${SEP})([A-Za-z0-9._-]+)`, 'gi');
  const out = text.replace(re, (m, drive: string, s1: string, s2: string, user: string) => {
    if (user.length < 2 || PLACEHOLDER_USERS.includes(user.toLowerCase())) return m;
    count++;
    return `${drive}${s1}Users${s2}you`;
  }).replace(/(?<![\w.])\/home\/([A-Za-z0-9._-]+)/g, (m, user: string) => {
    if (PLACEHOLDER_USERS.includes(user.toLowerCase())) return m;
    count++;
    return '/home/you';
  });
  return { text: out, count };
}
