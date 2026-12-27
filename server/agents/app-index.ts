import fs from 'node:fs';
import path from 'node:path';
import { isInside, isSafeId } from '../lib/paths.js';
import { redactSecrets } from './redact.js';
import { SESSION_ID_RE } from './transcripts.js';

/**
 * The Claude desktop app's own index of the conversations it started, read strictly read-only. Layout inspected on this
 * machine on 2026-10-02 (folder from AgentDirs.claudeApp):
 *   %APPDATA%\Claude\claude-code-sessions\<account uuid>\<org uuid>\local_<uuid>.json
 * Each file is the app's whole record of one conversation, and some of its fields (session settings, enabled tools,
 * remote MCP server configuration) can hold credentials. So:
 *  - Only six fields are kept: sessionId, cliSessionId, priorCliSessionIds, title, isArchived and lastActivityAt. The
 *    parsed file is dropped at once; nothing else reaches the cache, the browser, logs or exports.
 *  - Nothing is ever written there.
 *  - Only plain local_<id>.json files two folders down are read. deleted_<id> tombstones, other names, symlinks and
 *    junctions are skipped, and a file or folder whose real path leaves the index folder is refused.
 *  - A file that is not JSON, or does not name itself and a valid Claude Code session, is skipped. Parse errors are
 *    never logged, because their messages can quote the file.
 *  - A file is read again only when its size or modification time changes.
 */

export interface AppConversation {
  /** The app's id for the conversation: local_<uuid>, as in the file name. */
  sessionId: string;
  /** The Claude Code session (transcript id) the conversation continues in now. */
  cliSessionId: string;
  /** Earlier Claude Code sessions of the same conversation. */
  priorCliSessionIds: string[];
  title?: string;
  archived: boolean;
  lastActivityAt?: string;
}

/** Where a Claude Code session sits in an app conversation: its current session, or an earlier one. */
export interface AppMatch {
  conversation: AppConversation;
  current: boolean;
}

const FILE_RE = /^local_[0-9a-f][0-9a-f-]{7,63}\.json$/;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_PRIOR_IDS = 200;
const cache = new Map<string, { mtimeMs: number; size: number; conversation?: AppConversation }>();

/** Every conversation in the app's index under `root` (see the rules above). A missing folder is an empty index. */
export function readAppIndex(root: string | undefined): AppConversation[] {
  if (!root) return [];
  let base: string;
  try {
    base = fs.realpathSync.native(root);
    if (!fs.statSync(base).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: AppConversation[] = [];
  const seen = new Set<string>();
  for (const account of plainDirs(base, base)) {
    for (const org of plainDirs(base, path.join(base, account))) {
      const dir = path.join(base, account, org);
      for (const ent of entries(dir)) {
        if (!ent.isFile() || !FILE_RE.test(ent.name)) continue;
        const file = path.join(dir, ent.name);
        seen.add(file);
        const conversation = readOne(base, file);
        if (conversation) out.push(conversation);
      }
    }
  }
  for (const file of cache.keys()) if (isInside(base, file) && !seen.has(file)) cache.delete(file);
  return out;
}

/**
 * readAppIndex without blocking the event loop (the agent list reads it on every look): the same rules and the same
 * cache, with every folder, link check and file read through fs.promises (whose realpath is the native one).
 */
export async function readAppIndexAsync(root: string | undefined): Promise<AppConversation[]> {
  if (!root) return [];
  let base: string;
  try {
    base = await fs.promises.realpath(root);
    if (!(await fs.promises.stat(base)).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: AppConversation[] = [];
  const seen = new Set<string>();
  for (const account of await plainDirsAsync(base, base)) {
    for (const org of await plainDirsAsync(base, path.join(base, account))) {
      const dir = path.join(base, account, org);
      for (const ent of await entriesAsync(dir)) {
        if (!ent.isFile() || !FILE_RE.test(ent.name)) continue;
        const file = path.join(dir, ent.name);
        seen.add(file);
        const conversation = await readOneAsync(base, file);
        if (conversation) out.push(conversation);
      }
    }
  }
  for (const file of cache.keys()) if (isInside(base, file) && !seen.has(file)) cache.delete(file);
  return out;
}

/** Claude Code session id → the app conversation that holds it. A current session beats an earlier one; between equals, the conversation active most recently wins. */
export function appSessionMap(conversations: AppConversation[]): Map<string, AppMatch> {
  const out = new Map<string, AppMatch>();
  const newer = (a: AppConversation, b: AppConversation) => (a.lastActivityAt ?? '') > (b.lastActivityAt ?? '');
  for (const conversation of conversations) {
    const hit = out.get(conversation.cliSessionId);
    if (!hit || newer(conversation, hit.conversation)) out.set(conversation.cliSessionId, { conversation, current: true });
  }
  for (const conversation of conversations) {
    for (const id of conversation.priorCliSessionIds) {
      const hit = out.get(id);
      if (!hit || (!hit.current && newer(conversation, hit.conversation))) out.set(id, { conversation, current: false });
    }
  }
  return out;
}

function readOne(base: string, file: string): AppConversation | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES || !isInside(base, fs.realpathSync.native(file))) return undefined;
  } catch {
    return undefined;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.conversation;
  let conversation: AppConversation | undefined;
  try {
    conversation = pick(JSON.parse(fs.readFileSync(file, 'utf8')), path.basename(file, '.json'));
  } catch {
    // Not JSON, or caught while the app rewrites it: keep the last good reading, if any, until it reads cleanly again.
    conversation = hit?.conversation;
  }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, conversation });
  return conversation;
}

async function readOneAsync(base: string, file: string): Promise<AppConversation | undefined> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES || !isInside(base, await fs.promises.realpath(file))) return undefined;
  } catch {
    return undefined;
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.conversation;
  let conversation: AppConversation | undefined;
  try {
    conversation = pick(JSON.parse(await fs.promises.readFile(file, 'utf8')), path.basename(file, '.json'));
  } catch {
    // Not JSON, or caught while the app rewrites it: keep the last good reading, if any, until it reads cleanly again.
    conversation = hit?.conversation;
  }
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, conversation });
  return conversation;
}

/** The six allowed fields, validated. Everything else in the record is ignored. */
function pick(raw: unknown, stem: string): AppConversation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  // the record must name itself as its file does, and point at a Claude Code session id
  if (r.sessionId !== stem || typeof r.cliSessionId !== 'string' || !SESSION_ID_RE.test(r.cliSessionId)) return undefined;
  const cliSessionId = r.cliSessionId.toLowerCase();
  const prior = Array.isArray(r.priorCliSessionIds) ? r.priorCliSessionIds.filter((x): x is string => typeof x === 'string' && SESSION_ID_RE.test(x)).map((x) => x.toLowerCase()) : [];
  const title = typeof r.title === 'string' ? cleanTitle(r.title) : '';
  const at = typeof r.lastActivityAt === 'number' ? r.lastActivityAt : typeof r.lastActivityAt === 'string' ? Date.parse(r.lastActivityAt) : NaN;
  return {
    sessionId: stem,
    cliSessionId,
    priorCliSessionIds: [...new Set(prior)].filter((x) => x !== cliSessionId).slice(0, MAX_PRIOR_IDS),
    ...(title ? { title } : {}),
    archived: r.isArchived === true,
    ...(Number.isFinite(at) && at > 0 && at < 8.64e15 ? { lastActivityAt: new Date(at).toISOString() } : {}),
  };
}

/** A title as shown in Agentic OS: one line, credential formats redacted, at most 200 characters. */
export function cleanTitle(s: string): string {
  const t = redactSecrets(s.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim());
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

/** Real sub-folders with plain names: links and junctions, and anything resolving outside `base`, are skipped. */
function plainDirs(base: string, dir: string): string[] {
  return entries(dir)
    .filter((e) => e.isDirectory() && isSafeId(e.name))
    .map((e) => e.name)
    .filter((name) => {
      try {
        return isInside(base, fs.realpathSync.native(path.join(dir, name)));
      } catch {
        return false;
      }
    });
}

function entries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function plainDirsAsync(base: string, dir: string): Promise<string[]> {
  const names = (await entriesAsync(dir)).filter((e) => e.isDirectory() && isSafeId(e.name)).map((e) => e.name);
  const inside = await Promise.all(names.map((name) => fs.promises.realpath(path.join(dir, name)).then((real) => isInside(base, real), () => false)));
  return names.filter((_, i) => inside[i]);
}

async function entriesAsync(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
