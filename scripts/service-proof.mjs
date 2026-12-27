// The service's proof for the scripts (security review 6.3, finding H1, 2026-11-10; server/lib/page-key.ts pageProof): a
// script that sends the page key to a port first asks whatever listens there to prove it holds that key, so another
// Windows account listening on the port collects nothing. It sends a fresh random nonce to GET /api/page/proof (no key
// needed) and compares the answer, HMAC-SHA256 of the nonce under the key bound to the port, in constant time. The key
// itself is never sent until the proof holds. Node built-ins only; a test checks it agrees with the service's own.
//
// Rule 3 guard (2026-12-04): reading `page.key` from a real install's data folder (v1 checkout `data/`, v1/v2 AppData
// folders) is refused before opening the file unless invoked from the tracked install (`scripts/release.mjs install`)
// or quit (`scripts/quit-app.mjs`) flows, preventing ad-hoc checks from reading a real install's page key.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

export const PROOF_ROUTE = '/api/page/proof';
const KEY = /^[A-Za-z0-9_-]{43}$/;
const SELF_FILE = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF_FILE);
const CHECKOUT_ROOT = path.resolve(HERE, '..');

function normalizeReal(p) {
  const root = path.parse(p).root;
  const trimmed = p.length > root.length ? p.replace(/[\\/]+$/, '') : p;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/** Resolves symlinks, junctions, and 8.3 names even when leaf segments do not exist yet. */
function resolveRealPath(p) {
  if (!p) return '';
  const abs = path.resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real;
      return normalizeReal(joined);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return normalizeReal(abs);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrSubpath(target, base) {
  if (!target || !base) return false;
  const t = resolveRealPath(target);
  const b = resolveRealPath(base);
  if (t === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return t.startsWith(bPrefix);
}

/** Pure-fs primary checkout lookup when this script sits inside a linked git worktree. */
function primaryCheckoutOf(repoDir) {
  try {
    const dotGit = path.join(repoDir, '.git');
    const stat = fs.statSync(dotGit);
    if (!stat.isFile()) return repoDir;
    const text = fs.readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/im.exec(text);
    if (!match) return repoDir;
    const gitDir = path.resolve(repoDir, match[1].trim());
    const commonFile = path.join(gitDir, 'commondir');
    let commonDir;
    if (fs.existsSync(commonFile)) {
      commonDir = path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim());
    } else {
      commonDir = path.resolve(gitDir, '..', '..');
    }
    return path.dirname(commonDir);
  } catch {
    return repoDir;
  }
}

const PRIMARY_CHECKOUT = primaryCheckoutOf(CHECKOUT_ROOT);
const SELF_REAL = resolveRealPath(SELF_FILE);
const RELEASE_SCRIPT_REAL = resolveRealPath(path.join(HERE, 'release.mjs'));
const RELEASE_RESTART_SCRIPT_REAL = resolveRealPath(path.join(HERE, 'release-restart.mjs'));
const QUIT_SCRIPT_REAL = resolveRealPath(path.join(HERE, 'quit-app.mjs'));

function localAppDataCandidates(env = process.env) {
  const homes = new Set();
  if (process.platform === 'win32' && env?.USERPROFILE?.trim() && path.isAbsolute(env.USERPROFILE.trim())) {
    homes.add(path.resolve(env.USERPROFILE.trim()));
  }
  if (env?.HOME?.trim() && path.isAbsolute(env.HOME.trim())) {
    homes.add(path.resolve(env.HOME.trim()));
  }
  homes.add(path.resolve(os.homedir()));

  const roots = new Set();
  const envLocal = env?.LOCALAPPDATA?.trim();
  if (envLocal && path.isAbsolute(envLocal)) roots.add(path.resolve(envLocal));
  const envXdg = env?.XDG_DATA_HOME?.trim();
  if (envXdg && path.isAbsolute(envXdg)) roots.add(path.resolve(envXdg));
  for (const h of homes) {
    roots.add(process.platform === 'win32' ? path.join(h, 'AppData', 'Local') : path.join(h, '.local', 'share'));
  }
  return [...roots];
}

/** Real install data directories protected under Rule 3 (v1 checkout data/, v1 & v2 AppData folders). */
export function protectedRealInstallDataDirs(env = process.env) {
  const candidates = [
    path.join(CHECKOUT_ROOT, 'data'),
    path.join(PRIMARY_CHECKOUT, 'data'),
  ];
  for (const localRoot of localAppDataCandidates(env)) {
    candidates.push(
      path.join(localRoot, 'Agentic OS'),
      path.join(localRoot, 'Lattice Aspect'),
      path.join(localRoot, 'Lattice Aspect v2'),
    );
  }
  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const key = resolveRealPath(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(dir));
  }
  return out;
}

/** True when `dataDir` is (or sits inside) a real v1 or v2 install data directory. */
export function isRealInstallDataDir(dataDir, env = process.env) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) return false;
  return protectedRealInstallDataDirs(env).some((dir) => isSameOrSubpath(dataDir, dir));
}

function extractFramePath(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('at ')) return undefined;
  const paren = /\(([^()]+)\)\s*$/.exec(trimmed);
  const rawLoc = paren ? paren[1] : trimmed.slice(3).trim();
  if (!rawLoc || rawLoc.startsWith('node:') || rawLoc.startsWith('internal/')) return undefined;
  const stripped = rawLoc.replace(/:\d+:\d+$/, '').replace(/:\d+$/, '');
  if (!stripped) return undefined;
  if (stripped.startsWith('file://')) {
    try {
      return fileURLToPath(stripped);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(stripped) ? stripped : undefined;
}

function isAuthorizedFlowCaller(flow) {
  if (flow !== 'install' && flow !== 'quit') return false;
  const entry = process.argv[1];
  if (typeof entry !== 'string' || !entry.trim()) return false;
  const entryReal = resolveRealPath(entry);

  if (flow === 'install') {
    if (entryReal !== RELEASE_SCRIPT_REAL) return false;
    if (process.argv[2] !== 'install') return false;
  } else if (flow === 'quit') {
    if (entryReal !== QUIT_SCRIPT_REAL) return false;
  }

  const stack = String(new Error().stack ?? '').split(/\r?\n/).slice(1);
  if (stack.some((line) => /\[eval\d*\]|evalmachine|<stdin>/i.test(line))) {
    return false;
  }
  const allowedCallers = flow === 'install'
    ? new Set([RELEASE_SCRIPT_REAL, RELEASE_RESTART_SCRIPT_REAL])
    : new Set([QUIT_SCRIPT_REAL]);

  for (const line of stack) {
    const file = extractFramePath(line);
    if (!file) continue;
    const real = resolveRealPath(file);
    if (real === SELF_REAL) continue;
    return allowedCallers.has(real);
  }
  return false;
}

function assertAllowedPageKeyRead(dataDir, flow) {
  if (!isRealInstallDataDir(dataDir, process.env)) return;
  if (isAuthorizedFlowCaller(flow)) return;
  const err = new Error(
    `Refused (Rule 3): reading page.key from real install data folder "${dataDir}" is allowed only from the tracked install and quit flows.`,
  );
  err.code = 'FORBIDDEN';
  throw err;
}

function readPageKeyRaw(dataDir) {
  try {
    const text = fs.readFileSync(path.join(dataDir, 'page.key'), 'utf8').trim();
    return KEY.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** What the service on 127.0.0.1:<port> that holds `key` answers for `nonce`. */
export function pageProof(key, port, nonce) {
  return createHmac('sha256', key).update(`agentic-os page proof 1\n127.0.0.1:${port}\n${nonce}`).digest('base64url');
}

/**
 * A data folder's page key, or undefined when there is none (no service of that folder has run).
 * Refuses real install data folders unless called by the tracked install/quit flows (Rule 3).
 */
export function readPageKey(dataDir, opts) {
  assertAllowedPageKeyRead(dataDir, opts?.flow);
  return readPageKeyRaw(dataDir);
}

/** The page key's cookie as a Cookie header carries it for the service on `port`. */
export const pageCookie = (port, key) => `aos-page-${port}=${key}`;

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Asks the listener on 127.0.0.1:<port> to prove it holds `key`: "proven"; "absent" when nothing listens; "silent" when
 * something took the connection and did not answer within `ms`; "reset" when it dropped the connection before answering
 * (a service stopping or restarting); "wrong" for anything else (an answer without the proof). As
 * server/lib/service-status.ts askProof. No redirects, a bounded answer, never throws.
 */
export function askProof(port, key, ms = 2000) {
  const nonce = randomBytes(32).toString('base64url');
  return new Promise((resolve) => {
    let settled = false, body = '';
    const finish = (answer) => { if (settled) return; settled = true; clearTimeout(timer); resolve(answer); };
    const req = http.get({ host: '127.0.0.1', port, path: `${PROOF_ROUTE}?nonce=${nonce}`, agent: false }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 4096) { finish('wrong'); req.destroy(); } });
      res.on('error', () => finish('reset'));
      res.on('end', () => {
        if (res.statusCode !== 200) return finish('wrong');
        try { const proof = JSON.parse(body)?.proof; finish(typeof proof === 'string' && same(proof, pageProof(key, port, nonce)) ? 'proven' : 'wrong'); }
        catch { finish('wrong'); }
      });
    });
    const timer = setTimeout(() => { finish('silent'); req.destroy(); }, ms);
    req.on('error', (error) => finish(error?.code === 'ECONNREFUSED' ? 'absent' : ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(error?.code) ? 'reset' : 'wrong'));
  });
}

/**
 * The Cookie header for the service on `port` of the data folder `dataDir`, once that service proved it holds the
 * folder's key; undefined when the folder has no key or the listener does not prove it (never sent anything then).
 * Refuses real install data folders unless called by the tracked install or quit flows (Rule 3).
 */
export async function provenCookie(port, dataDir, msOrOpts = 2000) {
  const ms = typeof msOrOpts === 'number' ? msOrOpts : (msOrOpts?.ms ?? 2000);
  const flow = typeof msOrOpts === 'object' && msOrOpts !== null ? msOrOpts.flow : undefined;
  assertAllowedPageKeyRead(dataDir, flow);
  const key = readPageKeyRaw(dataDir);
  if (!key) return undefined;
  return (await askProof(port, key, ms)) === 'proven' ? pageCookie(port, key) : undefined;
}
