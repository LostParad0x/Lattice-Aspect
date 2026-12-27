import { ISSUE_IMPORT_LIMITS, ISSUE_IMPORT_SUFFIX, type ImportLinks } from './issue-import.js';

/**
 * The issues drop folder (2026-11-20; the owner, asked whether to build it after being told that any program on this PC could
 * then file issues without a key: "Yes, build it"; docs/DECISIONS.md, docs/issues/MAINTAINERS.md "The issues drop folder").
 *
 * A per-user folder outside the app's data folder (<home>/.agentic-os/issues-inbox, or AOS_ISSUES_INBOX) where any session
 * on this PC that is not inside the app (a Claude Code, Codex or Cursor session in a terminal) leaves a file of new issues
 * in the issue import format (shared/issue-import.ts, `*.aos-issues.json`). The service reads the folder itself, at start,
 * on a slow timer and when the owner asks, and files the new items through the same validator, preview and create as
 * "Import issues from a file…", with the drop folder as the submitting principal and the file's author as the claimed
 * author, kept apart. It only ever files new issues, and the blocking links their items name (`blockedBy`, 2026-11-21); it
 * links only issues it files in the same pass. Nothing else is updated, moved, linked, attached, verified, built, installed
 * or started, and every issue it files says it came through the drop folder.
 *
 * Each file read leaves a result beside it, where the writer can read it: the file is moved to done/ (or refused/ when the
 * whole file cannot be used) under a time-stamped name, beside `<that name minus .aos-issues.json>.result.json`
 * (DropResult below). A writer writes to a temporary name (ending .tmp or .part) and renames it when complete; a file whose
 * size or time still changes is left until it settles. scripts/file-issues.mjs does all of that for an agent.
 *
 * This module is pure: types, limits and the words the page and the helper share.
 */

/** The environment variable that names another folder (a full path): tests, stand-ins and copies of the app. */
export const DROP_FOLDER_ENV = 'AOS_ISSUES_INBOX';
/** The folder's name under <home>/.agentic-os. */
export const DROP_FOLDER_NAME = 'issues-inbox';
/** What the drop folder reads: the issue import format's own name. Anything else is left alone and counted. */
export const DROP_FILE_SUFFIX = ISSUE_IMPORT_SUFFIX;
export const DROP_RESULT_SUFFIX = '.result.json';
/** A name still being written: left alone until it is renamed. */
export const DROP_WRITING_RE = /\.(tmp|part)$/i;
export const DROP_SUBFOLDERS = { done: 'done', refused: 'refused' } as const;
/** The result file's own format. */
export const DROP_RESULT_FORMAT = 'agentic-os-issues-drop-result' as const;
export const DROP_RESULT_VERSION = 1;

/** The submitting principal of every issue the drop folder files: the channel itself, never the file's word. */
export const DROP_FOLDER_PRINCIPAL = { id: 'drop-folder', label: 'the issues drop folder' } as const;

/** How often the running service lists the folder (one directory listing; nothing more when it is empty). */
export const DROP_FOLDER_EVERY_MS = 60_000;
/**
 * A file is taken once it is complete: its size and modified time the same as at the previous pass, or older than this.
 * A pass that leaves a file to settle looks once more just after it would have (one follow-up at a time).
 */
export const DROP_FOLDER_SETTLE_MS = 5_000;

export const DROP_FOLDER_LIMITS = {
  /** One file: the issue import's own limits. */
  fileBytes: ISSUE_IMPORT_LIMITS.fileBytes,
  issuesPerFile: ISSUE_IMPORT_LIMITS.issues,
  /** Files taken in one pass; the rest wait in place for the next one. */
  filesPerPass: 10,
  /** Issues filed through the drop folder in one day (the PC's own calendar day). A file that would pass it waits in place
   * until the next day, whole: a file is never split. At least one file's limit, so a file always fits on a new day. */
  issuesPerDay: 1000,
  /** Result pairs (the file and its .result.json) kept in done/ and in refused/ each; older pairs are deleted. */
  keepResults: 200,
  /** Candidate files looked at in one pass (oldest first); more wait for the passes after. */
  scan: 1000,
  /** Entries listed in a pass's answer. */
  listed: 50,
} as const;

/** What a result says about one item. */
export interface DropResultItem { index?: number; ref?: string; title?: string }

/**
 * The `.result.json` written beside a file once it was read: plain fields an agent can read without the app. `outcome`
 * is `imported` (the file was read; `added` may be empty) or `refused` (the whole file could not be used; nothing changed).
 */
export interface DropResult {
  format: typeof DROP_RESULT_FORMAT; version: number;
  /** When the file was read (ISO time). */
  at: string;
  /** The name it was dropped as, and where it is now (relative to the drop folder). */
  file: string; movedTo: string;
  outcome: 'imported' | 'refused';
  /** The author the file names: a claim, kept apart from the drop folder, which submitted it. */
  author?: string;
  /** The project the issues went to (none when the file named no project that resolved). */
  project?: { id: string; name: string };
  /** One line: what happened. */
  summary: string;
  counts: { added: number; alreadyImported: number; likelyDuplicates: number; invalid: number; failed: number };
  /** Filed now: each item's ref and the new issue's key (AOS-12) and id. */
  added: Array<{ ref: string; key: string; issueId: string }>;
  /** Filed by an earlier import of the same project and ref: nothing was added for them. */
  alreadyImported: Array<{ ref: string; key: string }>;
  /** Not filed: an open issue already has the same title. The owner can still import the file by hand to accept them. */
  likelyDuplicates: Array<DropResultItem & { ref: string; of: Array<{ key: string; title: string }> }>;
  /** Not filed: what is wrong with each. */
  invalid: Array<DropResultItem & { reasons: string[] }>;
  /** Valid but not filed this time, and why (an interrupted create is finished by dropping the file again). */
  failed: Array<{ ref: string; reason: string }>;
  /** Why the whole file was refused (outcome refused). */
  refused?: { reasons: string[] };
  /** Fields of the file that are not read (head and items): ignored, never an error. */
  ignored?: { head: string[]; items: number };
  /** The blocking links the items name (`blockedBy`, 2026-11-21), when any do: how many were made in this pass (it links
   * only issues it files in the same pass), and each entry not made with why. */
  links?: ImportLinks;
}

/** One file a pass took. */
export interface DropPassFile {
  file: string; movedTo: string; outcome: DropResult['outcome'];
  projectId?: string; projectName?: string; author?: string;
  counts: DropResult['counts'];
  /** The first reason, for a refused file. */
  reason?: string;
}

export interface DropFolderPass {
  id: string;
  /** start: the service's start; timer: the slow timer, or the follow-up for a file that was still settling; request: the
   * owner asked (POST /api/issues/drop-folder). */
  trigger: 'start' | 'timer' | 'request';
  startedAt: string; endedAt: string;
  /** Taken this pass: moved to done/ or refused/ beside a result. */
  files: DropPassFile[];
  /** Issues filed this pass. */
  created: number;
  /** Files left in place this pass, by why: still being written or settling, past the files a pass takes, past today's
   * limit (they wait until tomorrow), or locked by another program (read again next pass). */
  waiting: { settling: number; perPass: number; dailyLimit: number; locked: number };
  /** Names ending .tmp or .part: still being written, left alone. */
  writing: number;
  /** Files of another kind, left alone. */
  unknown: number;
  /** Folders, links and junctions in the folder: never followed, left alone. */
  notRegular: number;
  /** Plain sentences about anything that went wrong (at most DROP_FOLDER_LIMITS.listed). */
  problems: string[];
}

export interface DropFolderStatus {
  /** The switch (Settings › Issues and Releases; "issues": { "dropFolder": false } in data/config.json turns it off). */
  on: boolean;
  /** Whether this service reads the folder: the switch is on and the folder is this copy's (why, when not). */
  reads: boolean;
  why?: string;
  folder: string; done: string; refused: string;
  /** Where the folder's path came from: the default under the home folder, or AOS_ISSUES_INBOX. */
  from: 'default' | 'environment';
  /** How often it is listed while it reads; null when no timer runs (switched off, tests and stand-ins). */
  everyMs: number | null;
  settleMs: number;
  limits: { filesPerPass: number; issuesPerDay: number; issuesPerFile: number; fileBytes: number; keepResults: number };
  /** Issues filed through the drop folder today, against the day's limit. */
  today: { day: string; created: number; limit: number };
  running: boolean;
  lastPass?: DropFolderPass;
  /** The last pass that took a file (kept across restarts). */
  lastTaken?: DropFolderPass;
}

/** The whole last pass in plain words, for Settings and the helper. */
export function describeDropPass(p: DropFolderPass | undefined): string {
  if (!p) return 'Not read yet since Lattice Aspect started.';
  const parts: string[] = [];
  const filed = p.files.filter((f) => f.outcome === 'imported'), refused = p.files.filter((f) => f.outcome === 'refused');
  if (filed.length) parts.push(`read ${filed.length} file${filed.length === 1 ? '' : 's'} and filed ${p.created} issue${p.created === 1 ? '' : 's'}`);
  if (refused.length) parts.push(`refused ${refused.length} file${refused.length === 1 ? '' : 's'}`);
  const w = p.waiting;
  if (w.settling) parts.push(`left ${w.settling} still being written`);
  if (w.perPass) parts.push(`left ${w.perPass} for the next pass`);
  if (w.dailyLimit) parts.push(`left ${w.dailyLimit} until tomorrow (today's limit)`);
  if (w.locked) parts.push(`left ${w.locked} another program still holds`);
  if (p.writing) parts.push(`${p.writing} temporary file${p.writing === 1 ? '' : 's'} still being written`);
  if (p.unknown) parts.push(`${p.unknown} other file${p.unknown === 1 ? '' : 's'} left alone`);
  if (p.notRegular) parts.push(`${p.notRegular} folder${p.notRegular === 1 ? '' : 's'} or link${p.notRegular === 1 ? '' : 's'} left alone`);
  const what = parts.length ? parts.join('; ') : 'found nothing to read';
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}.${p.problems.length ? ` ${p.problems.length} problem${p.problems.length === 1 ? '' : 's'}: ${p.problems[0]}` : ''}`;
}
