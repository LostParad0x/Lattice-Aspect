import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { supportedManagedPath } from '../../agents/managed/path-policy.js';

/**
 * Usage read with the sign-in a tool already holds (the owner, 2026-11-10, then "Yes replace both"; docs/DECISIONS.md;
 * AGENTS.md rule 3's exception). This file is the whole of that exception. Everything that touches a stored sign-in goes
 * through it, and it is written so that the code using it cannot do more than the decision allows:
 *
 * - It never submits a login and never refreshes or exchanges a token: a lapsed sign-in is reported as lapsed, and the
 *   tool itself renews it the next time the user opens it. (From 2026-11-12 to 2026-12-27 Antigravity's was renewed here
 *   with Google's own client values; the owner had them taken out before the source became public.)
 * - The sign-in never leaves this module. A caller gets a handle whose `get` and `request` send the request; it is never
 *   handed the token, and nothing here returns, logs or stores it. Text that comes back (an error, a body) is scrubbed of it.
 * - A request goes only to the provider's own named hosts, over https, as a GET or a POST with a small JSON body the spec
 *   names, without following a redirect, with this app's own User-Agent unless the spec names the one its provider's
 *   usage route is known to be asked with (Antigravity's, as OpenQuota sends it). A caller cannot set Authorization,
 *   Cookie or User-Agent. For a provider whose spec names the tool's client mark (Antigravity, 2026-11-24), a caller may
 *   ask for a request that names it: this app's own name, then the mark with the version the installed tool reported
 *   (`clientMark`, `identified`). The words are made here, from the spec and that version alone.
 * - A provider's reading is off until the user turns it on: `allowed` is asked before anything is opened.
 * - Reads are bounded and read-only: a small JSON file under the user's home (or the folder an environment variable of
 *   the tool's names), named rows of a SQLite file opened read-only (Cursor's settings database), or one Windows generic
 *   credential (Antigravity's, in Windows Credential Manager); a response of bounded size, a time limit. Nothing of
 *   another tool's is ever written. A spec may also name the tool's settings file, searched only for whether a company
 *   sign-in is set (the reading is then skipped); nothing of that file is kept.
 * - The two stores that are not a plain file are read by readers the caller hands in (`stores`; the real ones are in
 *   stores.ts, passed by the real service only). Without one, that store is not read at all, so a stand-in or a test that
 *   leaves them out can never reach this PC's Credential Manager or a real database.
 *
 * What it does not decide: which providers exist and what their answers mean. Those are data (specs.ts) and parsers.
 */
export interface StoredSignInSpec {
  /** The provider's id in the usage readings: 'claude', 'codex', … */
  id: string;
  /** The tool as the user knows it, for the messages. */
  tool: string;
  /** Where that tool keeps its sign-in, in the order looked at. The first sign-in found that has not lapsed is used. */
  stores: StoredSignInStore[];
  /** The provider's own hosts, exact names. A request to any other host is refused. */
  hosts: string[];
  /** What the user does when the provider refuses the sign-in or it has lapsed, as the tool's own documentation says;
   * by default, open the tool once so it renews it. */
  renew?: string;
  /** The User-Agent the provider's usage route is asked with, when it is not this app's own (a plain word). */
  userAgent?: string;
  /**
   * The tool's own client mark, for a provider whose usage route answers in full only to a client it knows (Antigravity,
   * 2026-11-24: asked without it, Google leaves the Gemini pools out of the answer). It is sent only on a request that
   * asks for it (`identified`), after this app's own name, completed with the version the installed tool itself last
   * reported here: `AgenticOS/<this app> (antigravity/cli/<agy's version>)`. This app is never passed off as the tool
   * (its own name comes first), and a version is never made up: with none known, no request can be identified.
   */
  clientMark?: string;
  /**
   * The tool's own settings for a company sign-in: an environment variable of its own that is set, or a key set in one of
   * its own settings files (TOML), each with a few words that say which (`says`). With any of them the reading is skipped
   * with a plain reason, before the sign-in is opened: this app does not read the usage of a company sign-in. A settings
   * file is only searched for whether it sets the key; nothing of it is kept, returned or logged.
   */
  companySignIn?: { env?: string[]; files?: Array<StoreLocation & { keys: Array<{ key: string; says: string }> }> };
}

/** Where a value is in a JSON document, as keys. A first key '*' stands for each entry at the document's top, in order. */
export type JsonPlace = readonly string[];

export interface StoreLocation {
  /** An environment variable that names the folder (the tool's own, CLAUDE_CONFIG_DIR; or the system's, APPDATA). */
  env?: string;
  /** The folder under the one `env` names, as path segments; none for that folder itself. */
  under?: string[];
  /** Otherwise the folder under the user's home, as path segments: ['.claude']. */
  home: string[];
  /** The file's name in that folder. */
  name: string;
}

/** A small JSON file. */
export interface StoredSignInFile extends StoreLocation {
  kind?: 'json-file';
  /** Where the access token is: ['claudeAiOauth', 'accessToken'], or ['*', 'key'] for the `key` of any top entry. */
  token: JsonPlace;
  /** Where its expiry is, if the file says: epoch milliseconds, epoch seconds or an ISO time. The first place that holds
   * one is used; a '*' is the entry the token came from. */
  expiresAt?: JsonPlace | readonly JsonPlace[];
  /** The token is a JWT whose `exp` says when it lapses; it is read before `expiresAt`. */
  jwtExpiry?: boolean;
  /** Facts beside the token that are not secret and that a request or a reading needs (an account id, a plan name).
   * Only what is named here is ever read out of the file. */
  facts?: Record<string, JsonPlace>;
}

/** Named rows of one table of a SQLite file, opened read-only (VS Code's state.vscdb: ItemTable, key, value). */
export interface StoredSignInRow extends StoreLocation {
  kind: 'sqlite-row';
  table: string;
  keyColumn: string;
  valueColumn: string;
  /** The key of the row whose value is the access token. */
  token: string;
  jwtExpiry?: boolean;
  /** Facts beside the token that are not secret, each the key of its row. Only these rows are ever read. */
  facts?: Record<string, string>;
}

/** One Windows generic credential, by its target name, holding JSON (or a bare token). */
export interface StoredSignInCredential {
  kind: 'windows-credential';
  target: string;
  /** Where the token is in the credential's JSON; the first place that holds one is used. */
  token: readonly JsonPlace[];
  expiresAt?: readonly JsonPlace[];
}

export type StoredSignInStore = StoredSignInFile | StoredSignInRow | StoredSignInCredential;

/** The readers of the two stores that are not a plain file. Each throws when its store cannot be read just now. */
export interface SignInStores {
  /** The values of the named rows (key → value) of one table of a SQLite file opened read-only; absent rows are left out. */
  sqliteRows?(file: string, query: { table: string; keyColumn: string; valueColumn: string; keys: string[] }): Promise<Map<string, string>>;
  /** A Windows generic credential's blob, or undefined when there is none by that name. */
  windowsCredential?(target: string): Promise<Uint8Array | undefined>;
}

export interface SignInDeps {
  /** Whether the user has turned this provider's reading on. Asked first; nothing is opened when it says no. */
  allowed(id: string): boolean;
  home?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  /** This app's version, for its User-Agent. */
  version?: string;
  /** The readers of a SQLite row and a Windows credential. None by default: such a store is then not read. */
  stores?: SignInStores;
  /** The version the installed tool last reported on this PC ("1.5.14"), for a spec with a `clientMark`; none when it is
   * not known. Never a guess and never a fixed one. */
  toolVersion?(id: string): string | undefined | Promise<string | undefined>;
}

/**
 * off: switched off, nothing opened. none: no sign-in on this PC. unreadable: one was found and cannot be used, or the
 * store could not be read. expired: it has lapsed. company: set up for a company sign-in, so not read. unsupported: kept
 * where this service does not read (another system's store, or a stand-in service). ready: the request can be sent.
 */
export type SignInState = 'off' | 'none' | 'unreadable' | 'expired' | 'company' | 'unsupported' | 'ready';

export interface SignInRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  /** A POST's JSON body, as the spec names it: a small plain object, never anything of the sign-in. */
  body?: Record<string, unknown>;
  /** Name the tool's client mark beside this app's own name (the spec's `clientMark`). Only when the handle says it can
   * (`identifies`); refused otherwise. The caller chooses between the two ways the spec names, never the words sent. */
  identified?: boolean;
}

export interface SignInHandle {
  state: SignInState;
  /** One plain sentence when the state is not 'ready': what is wrong and what the user can do. Never a secret. */
  reason?: string;
  /** A few words for the usage row's own line, when the state is no fault ('none', 'company', 'unsupported'). */
  brief?: string;
  /** The non-secret facts the spec named, when the state is 'ready' or 'expired'. */
  facts: Record<string, string>;
  /** When the sign-in lapses, if the store or the token says. */
  expiresAt?: number;
  /** Whether a request can name the tool's client mark: the spec has one and the tool's version is known. */
  identifies?: boolean;
  /** Ask the provider with a GET. Only when the state is 'ready'; refused otherwise. */
  get(url: string, headers?: Record<string, string>): Promise<SignInAnswer>;
  /** Ask the provider with a GET or a POST. Only when the state is 'ready'; refused otherwise. */
  request(url: string, req?: SignInRequest): Promise<SignInAnswer>;
}

export interface SignInAnswer {
  ok: boolean;
  status: number;
  /** The parsed JSON body when there was one. */
  json?: unknown;
  /** One plain sentence when it did not work. Never a secret. */
  error?: string;
}

export const SIGNIN_LIMITS = { fileBytes: 1024 * 1024, tokenChars: 16 * 1024, answerBytes: 512 * 1024, timeoutMs: 10_000, factChars: 400, bodyChars: 4096 } as const;
const REFUSED_HEADERS = new Set(['authorization', 'cookie', 'user-agent', 'proxy-authorization', 'host', 'content-length']);
/** The words for each kind of store, for the messages (never a path). */
const STORE_WORDS: Record<NonNullable<StoredSignInStore['kind']>, string> = { 'json-file': 'sign-in file', 'sqlite-row': 'settings database', 'windows-credential': 'Windows Credential Manager entry' };

const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const at = (doc: unknown, keys: readonly string[]): unknown => {
  let v = doc;
  for (const k of keys) {
    const o = obj(v);
    if (!o || !Object.prototype.hasOwnProperty.call(o, k)) return undefined;
    v = o[k];
  }
  return v;
};
/** One place, or several: always several. */
const placesOf = (p: JsonPlace | readonly JsonPlace[] | undefined): readonly JsonPlace[] => (!p || !p.length ? [] : typeof p[0] === 'string' ? [p as JsonPlace] : (p as readonly JsonPlace[]));
/** A place with its '*' read as one entry's name. */
const inEntry = (place: JsonPlace, entry: string | undefined): JsonPlace => (place[0] === '*' ? (entry === undefined ? [] : [entry, ...place.slice(1)]) : place);

/** Epoch milliseconds from what a store holds: milliseconds, seconds, or an ISO time. A zero time (Go's) is none. */
function expiry(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n;
    const t = Date.parse(v);
    if (Number.isFinite(t) && t > 0) return t;
  }
  return undefined;
}

/** When a JWT says it lapses (its `exp`), read from its middle part; nothing else of it is kept. */
function jwtExpiry(token: string): number | undefined {
  const middle = token.split('.')[1];
  if (!middle || middle.length > SIGNIN_LIMITS.tokenChars || !/^[A-Za-z0-9_-]+=*$/.test(middle)) return undefined;
  try {
    return expiry(obj(JSON.parse(Buffer.from(middle, 'base64url').toString('utf8')))?.exp);
  } catch {
    return undefined;
  }
}

/** A token as it can go in a header: printable, no spaces, of a sane length. */
const usableToken = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t && t.length <= SIGNIN_LIMITS.tokenChars && /^[\x21-\x7e]+$/.test(t) ? t : undefined;
};

/** A folder segment or file name must be a plain name: no separators, no drive, no parent step. */
const plainName = (s: string): boolean => !!s && s !== '.' && s !== '..' && !/[\\/:\0]/.test(s);
/** A SQLite table or column name as this reader accepts one: a plain identifier. */
const plainIdentifier = (s: string): boolean => /^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(s);

/**
 * Whether a TOML text sets a key of that name, in any spelling: bare or quoted, alone, dotted (auth.auth_provider_command),
 * in an inline table (auth = { auth_provider_command = … }), or as a table's name ([grok_com_config.oidc]). Lines that are
 * wholly comments are left out; anything else that looks like it counts, since a near miss only skips a reading.
 */
export function tomlSetsKey(text: string, key: string): boolean {
  if (!/^[A-Za-z0-9_]{1,60}$/.test(key)) return false;
  const body = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
  return new RegExp(`(?:^|[\\s{,.\\[])["']?${key}["']?[ \\t]*[=.\\]]`, 'm').test(body);
}

/** The folder a tool's environment variable names, when it names one: '' when it is not set, or undefined when it is not a
 * plain local path this app reads from (a network or device path, among others: path-policy.ts, supportedManagedPath). */
function namedFolder(env: Record<string, string | undefined>, name: string | undefined): string | undefined {
  const v = name ? env[name]?.trim() : undefined;
  if (!v) return '';
  return supportedManagedPath(v, true) ? v : undefined;
}

/** The file a location names, or undefined when it is not made of plain names. */
function fileAt(loc: StoreLocation, home: string, env: Record<string, string | undefined>): string | undefined {
  if (!loc.home.every(plainName) || !(loc.under ?? []).every(plainName) || !plainName(loc.name)) return undefined;
  const named = namedFolder(env, loc.env);
  const dir = named && path.isAbsolute(named) ? path.resolve(named, ...(loc.under ?? [])) : path.resolve(home, ...loc.home);
  return path.join(dir, loc.name);
}

/** The company sign-in setting the spec names that is in place, in a few words ("X is set"), or undefined. */
async function companySetting(spec: StoredSignInSpec, home: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  const c = spec.companySignIn;
  if (!c) return undefined;
  for (const name of c.env ?? []) if (env[name]?.trim()) return `${name} is set`;
  for (const f of c.files ?? []) {
    const file = fileAt(f, home, env);
    if (!file) continue;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > SIGNIN_LIMITS.fileBytes) continue;
      // whether it sets a key, and nothing else of the file
      const text = await fs.readFile(file, 'utf8');
      const hit = f.keys.find((k) => tomlSetsKey(text, k.key));
      if (hit) return hit.says;
    } catch {
      // no such file: no company setting there
    }
  }
  return undefined;
}

/** A sign-in found in a store: the token, the facts beside it and when it lapses, if that is said. */
interface Found { token: string; facts: Record<string, string>; expiresAt?: number; }
/**
 * What one store held. missing: nothing there (no file, no row, no credential). present: something is there, with the
 * sign-ins in it that can be used (none when it holds nothing usable). unsupported: this service has no reader for it.
 * error: it could not be read just now.
 */
type StoreRead = { kind: 'missing' } | { kind: 'present'; found: Found[] } | { kind: 'unsupported' } | { kind: 'error' };

/** The sign-ins in a JSON document: each place's token (each top entry's, for a '*'), with its facts and expiry. */
function fromDocument(doc: unknown, token: readonly JsonPlace[], expiresAt: readonly JsonPlace[], jwt: boolean, facts: Record<string, JsonPlace> = {}): Found[] {
  const out: Found[] = [];
  for (const place of token) {
    const entries = place[0] === '*' ? Object.keys(obj(doc) ?? {}) : [undefined];
    for (const entry of entries) {
      const t = usableToken(at(doc, inEntry(place, entry)));
      if (!t || out.some((f) => f.token === t)) continue;
      const named: Record<string, string> = {};
      for (const [name, keys] of Object.entries(facts)) {
        const v = at(doc, inEntry(keys, entry));
        if ((typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && String(v).length <= SIGNIN_LIMITS.factChars && String(v) !== t) named[name] = String(v);
      }
      const lapses = (jwt ? jwtExpiry(t) : undefined) ?? expiresAt.map((p) => expiry(at(doc, inEntry(p, entry)))).find((v) => v !== undefined);
      out.push({ token: t, facts: named, ...(lapses !== undefined ? { expiresAt: lapses } : {}) });
    }
  }
  return out;
}

/**
 * A credential's text: UTF-8, or UTF-16 as many Windows tools store a secret, a byte-order mark dropped, and unwrapped
 * when go-keyring wrapped it in base64 (`go-keyring-base64:`). Undefined when it is not plain text.
 */
function credentialText(blob: Uint8Array): string | undefined {
  if (!blob.length || blob.length > SIGNIN_LIMITS.fileBytes) return undefined;
  const buf = Buffer.from(blob);
  const utf16 = buf.length >= 4 && buf.length % 2 === 0 && buf[1] === 0 && buf[3] === 0;
  let text = (utf16 ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^\uFEFF/, '').trim();
  const WRAP = 'go-keyring-base64:';
  if (text.startsWith(WRAP)) {
    const b64 = text.slice(WRAP.length).trim();
    if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) return undefined;
    text = Buffer.from(b64, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
  }
  return text && !text.includes('\uFFFD') && !text.includes('\0') ? text : undefined;
}

async function readStore(s: StoredSignInStore, home: string, env: Record<string, string | undefined>, stores: SignInStores): Promise<StoreRead> {
  if (s.kind === 'windows-credential') {
    if (!stores.windowsCredential) return { kind: 'unsupported' };
    if (!/^[A-Za-z0-9:._-]{1,100}$/.test(s.target)) return { kind: 'missing' };
    let blob: Uint8Array | undefined;
    try {
      blob = await stores.windowsCredential(s.target);
    } catch {
      return { kind: 'error' };
    }
    if (blob === undefined) return { kind: 'missing' };
    const text = credentialText(blob);
    if (!text) return { kind: 'present', found: [] };
    if (text.startsWith('{') || text.startsWith('[')) {
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        return { kind: 'present', found: [] };
      }
      return { kind: 'present', found: fromDocument(doc, s.token, s.expiresAt ?? [], false) };
    }
    // a bare token, as a JSON string or as text (with "Bearer " before it, as some tools store it)
    let bare: unknown = text;
    if (text.startsWith('"')) {
      try {
        bare = JSON.parse(text);
      } catch {
        bare = undefined;
      }
    }
    const t = usableToken(typeof bare === 'string' ? bare.replace(/^Bearer\s+/, '') : undefined);
    return { kind: 'present', found: t && t.length >= 8 ? [{ token: t, facts: {} }] : [] };
  }
  const file = fileAt(s, home, env);
  if (!file) return { kind: 'missing' };
  if (s.kind === 'sqlite-row') {
    try {
      if (!(await fs.stat(file)).isFile()) return { kind: 'missing' };
    } catch {
      return { kind: 'missing' };
    }
    if (!stores.sqliteRows) return { kind: 'unsupported' };
    if (![s.table, s.keyColumn, s.valueColumn].every(plainIdentifier)) return { kind: 'missing' };
    let rows: Map<string, string>;
    try {
      rows = await stores.sqliteRows(file, { table: s.table, keyColumn: s.keyColumn, valueColumn: s.valueColumn, keys: [s.token, ...Object.values(s.facts ?? {})] });
    } catch {
      return { kind: 'error' };
    }
    const raw = rows.get(s.token);
    // no token row: the tool is installed and signed out
    if (raw === undefined || !raw.trim()) return { kind: 'missing' };
    const t = usableToken(raw);
    if (!t) return { kind: 'present', found: [] };
    const facts: Record<string, string> = {};
    for (const [name, key] of Object.entries(s.facts ?? {})) {
      const v = rows.get(key)?.trim();
      if (v && v.length <= SIGNIN_LIMITS.factChars && v !== t) facts[name] = v;
    }
    const lapses = s.jwtExpiry ? jwtExpiry(t) : undefined;
    return { kind: 'present', found: [{ token: t, facts, ...(lapses !== undefined ? { expiresAt: lapses } : {}) }] };
  }
  let text: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > SIGNIN_LIMITS.fileBytes) return { kind: 'missing' };
    text = await fs.readFile(file, 'utf8');
  } catch {
    return { kind: 'missing' };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { kind: 'present', found: [] };
  }
  return { kind: 'present', found: fromDocument(doc, [s.token], placesOf(s.expiresAt), !!s.jwtExpiry, s.facts) };
}

/**
 * Open the tool's stored sign-in, if the user has turned this provider on. The answer is a handle: its state, the
 * non-secret facts, and a `get`/`request` that can only ask that provider. The token itself stays in this function's
 * closure.
 */
export async function openStoredSignIn(spec: StoredSignInSpec, deps: SignInDeps, providerName = spec.tool): Promise<SignInHandle> {
  const refuse = (state: SignInState, reason: string, extra: { facts?: Record<string, string>; expiresAt?: number; brief?: string } = {}): SignInHandle => {
    const no = async (): Promise<SignInAnswer> => ({ ok: false, status: 0, error: reason });
    return { state, reason, facts: extra.facts ?? {}, ...(extra.expiresAt ? { expiresAt: extra.expiresAt } : {}), ...(extra.brief ? { brief: extra.brief } : {}), get: no, request: no };
  };
  const off = () => refuse('off', `Reading ${spec.tool}'s usage with its own sign-in is off. Turn it on in Settings to see live figures.`);
  if (!deps.allowed(spec.id)) return off();
  if (!spec.hosts.length || spec.hosts.some((h) => !/^[a-z0-9.-]+$/.test(h) || !h.includes('.')) || (spec.userAgent !== undefined && !/^[A-Za-z0-9._/-]{1,40}$/.test(spec.userAgent)) || (spec.clientMark !== undefined && !/^[a-z0-9._/-]{1,40}$/.test(spec.clientMark))) return refuse('unreadable', `${spec.tool}'s usage source is not set up correctly.`);

  const home = deps.home ?? os.homedir();
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const stores = deps.stores ?? {};
  // a folder named by an environment variable is used only when it is a plain local path: a network or device path would
  // have the service open a connection (and Windows sign in to that server) only to look. Refused before anything is
  // touched (2026-11-10, a review).
  const located = [...spec.stores.filter((s): s is StoredSignInFile | StoredSignInRow => s.kind !== 'windows-credential'), ...(spec.companySignIn?.files ?? [])];
  for (const name of new Set(located.map((s) => s.env))) {
    if (name && namedFolder(env, name) === undefined) return refuse('unreadable', `${name} names a folder this app does not read a sign-in from (a network, device or unusual path).`);
  }
  const company = await companySetting(spec, home, env);
  if (company) return refuse('company', `Set up for a company sign-in (${company}), so this app does not read its usage.`, { brief: 'company sign-in, not read' });

  let present: StoredSignInStore['kind'] | 'json-file' | undefined;
  let failed: StoredSignInStore['kind'] | 'json-file' | undefined;
  let unsupported: StoredSignInStore['kind'] | undefined;
  let lapsed: Found | undefined;
  for (const s of spec.stores) {
    if (!deps.allowed(spec.id)) return off();
    const read = await readStore(s, home, env, stores);
    if (!deps.allowed(spec.id)) return off();
    if (read.kind === 'unsupported') { unsupported ??= s.kind; continue; }
    if (read.kind === 'error') { failed ??= s.kind ?? 'json-file'; continue; }
    if (read.kind === 'missing') continue;
    present ??= s.kind ?? 'json-file';
    for (const f of read.found) {
      if (f.expiresAt !== undefined && f.expiresAt <= now()) { lapsed ??= f; continue; }
      return ready(spec, deps, providerName, f.token, f.facts, f.expiresAt);
    }
  }
  if (lapsed) return refuse('expired', `${spec.tool}'s sign-in has lapsed. ${spec.renew ? `${spec.renew} This app never renews it.` : `Open ${spec.tool} once and it renews it; this app never does.`}`, { facts: lapsed.facts, ...(lapsed.expiresAt ? { expiresAt: lapsed.expiresAt } : {}) });
  if (present) return refuse('unreadable', `${spec.tool}'s ${STORE_WORDS[present]} was found but holds no sign-in this app can use.`);
  if (failed) return refuse('unreadable', `${spec.tool}'s ${STORE_WORDS[failed]} could not be read just now.`);
  if (unsupported) {
    const elsewhere = unsupported === 'windows-credential' && process.platform !== 'win32';
    return refuse('unsupported', elsewhere ? `${spec.tool} keeps its sign-in in the system's credential store, which Lattice Aspect reads only on Windows so far.` : `${spec.tool} keeps its sign-in in its ${STORE_WORDS[unsupported]}, which this service does not read.`, { brief: elsewhere ? 'not read on this system yet' : 'not read by this service' });
  }
  return refuse('none', `${spec.tool} has no sign-in on this PC. Sign in with ${spec.tool} itself.`, { brief: `not signed in to ${spec.tool}` });
}

async function ready(spec: StoredSignInSpec, deps: SignInDeps, providerName: string, token: string, facts: Record<string, string>, expiresAt?: number): Promise<SignInHandle> {
  const hosts = new Set(spec.hosts.map((h) => h.toLowerCase()));
  const call = deps.fetch ?? fetch;
  // the tool's client mark with the version the tool itself reported, when the spec has a mark and a version is known
  let reported: string | undefined;
  try { reported = spec.clientMark ? (await deps.toolVersion?.(spec.id))?.trim() : undefined; } catch { reported = undefined; }
  const mark = spec.clientMark && reported && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(reported) ? `${spec.clientMark}${reported}` : undefined;
  /** Anything that goes back to a caller as text passes through here, so the sign-in cannot ride out in a message. */
  const scrub = (s: string): string => s.split(token).join('[sign-in removed]');
  const fail = (status: number, error: string): SignInAnswer => ({ ok: false, status, error: scrub(error) });
  const request = async (url: string, req: SignInRequest = {}): Promise<SignInAnswer> => {
    if (!deps.allowed(spec.id)) return fail(0, 'Usage reading is off.');
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return fail(0, 'The usage address is not a valid address.');
    }
    if (target.protocol !== 'https:' || target.username || target.password || !hosts.has(target.hostname.toLowerCase())) return fail(0, `Refused: ${spec.tool}'s sign-in is only ever sent to ${[...hosts].join(', ')} over https.`);
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') return fail(0, 'Refused: a usage request is a GET or a POST.');
    const sent: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (REFUSED_HEADERS.has(k.toLowerCase()) || /[\r\n]/.test(k) || /[\r\n]/.test(v)) return fail(0, `Refused: a usage request may not set the ${k} header.`);
      sent[k] = v;
    }
    let body: string | undefined;
    if (method === 'POST') {
      body = JSON.stringify(req.body ?? {});
      if (body.length > SIGNIN_LIMITS.bodyChars || body.includes(token)) return fail(0, 'Refused: a usage request\'s body is a small JSON object of its own.');
      if (!Object.keys(sent).some((k) => k.toLowerCase() === 'content-type')) sent['Content-Type'] = 'application/json';
    } else if (req.body !== undefined) return fail(0, 'Refused: a GET carries no body.');
    if (req.identified && !mark) return fail(0, `Refused: ${spec.tool}'s client mark cannot be named, since its version is not known here.`);
    sent.Authorization = `Bearer ${token}`;
    // this app's own name first; the tool's client mark after it only when the caller asked for it
    sent['User-Agent'] = req.identified ? `AgenticOS/${deps.version ?? '0'} (${mark})` : spec.userAgent ?? `AgenticOS/${deps.version ?? '0'} (usage reading)`;
    if (!Object.keys(sent).some((k) => k.toLowerCase() === 'accept')) sent.Accept = 'application/json';
    try {
      // redirect: 'manual' so the sign-in is never re-sent to wherever a redirect points
      const res = await call(target, { method, headers: sent, ...(body !== undefined ? { body } : {}), redirect: 'manual', signal: AbortSignal.timeout(SIGNIN_LIMITS.timeoutMs) });
      if (res.status >= 300 && res.status < 400) return fail(res.status, `${spec.tool}'s provider answered with a redirect, which is not followed.`);
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > SIGNIN_LIMITS.answerBytes) return fail(res.status, `${spec.tool}'s provider sent more than a usage answer should hold.`);
      const text = await res.text();
      if (text.length > SIGNIN_LIMITS.answerBytes) return fail(res.status, `${spec.tool}'s provider sent more than a usage answer should hold.`);
      if (res.status === 401 || res.status === 403) {
        // A 403 to a request that named the tool's client mark may be about the mark, not the sign-in: the reader asks
        // again without it, and that answer decides.
        if (req.identified && res.status === 403) return fail(res.status, `${spec.tool}'s provider refused the request that named ${spec.tool}'s client (403).`);
        return fail(res.status, `${spec.tool}'s provider did not accept the sign-in (${res.status}). ${spec.renew ?? `Open ${spec.tool} once so it renews it.`}`);
      }
      if (res.status < 200 || res.status >= 300) return fail(res.status, `${providerName} answered with an error (${res.status}).`);
      try {
        return { ok: true, status: res.status, json: JSON.parse(scrub(text)) };
      } catch {
        return fail(res.status, `${spec.tool}'s provider answered with something that is not a usage reading.`);
      }
    } catch (err) {
      const name = (err as Error).name;
      return fail(0, name === 'TimeoutError' || name === 'AbortError' ? `${spec.tool}'s provider did not answer in ${SIGNIN_LIMITS.timeoutMs / 1000} seconds.` : `${spec.tool}'s provider could not be reached: ${(err as Error).message}`);
    }
  };
  return {
    state: 'ready', facts, ...(expiresAt ? { expiresAt } : {}), identifies: !!mark,
    request,
    get: (url, headers = {}) => request(url, { headers }),
  };
}
