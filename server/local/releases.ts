import { coded } from '../lib/http.js';
import { isRepoName, type CatalogEngine } from '../../shared/local-catalog.js';
import { assetNames, tagProblem, windowsNameProblem } from '../../shared/local-engines.js';

/**
 * A publisher's releases on GitHub (cockpit plan C4, 2026-11-22; docs/LOCAL-MODELS.md §17, docs/NETWORK.md): one GET to
 * https://api.github.com/repos/<repo>/releases?per_page=10, only when the owner's page presses Check for a newer build or
 * Install. The list, not /releases/latest: llama.cpp publishes its builds (b<number>) as prereleases, and the release GitHub
 * calls its latest (v1.0.0, read 2026-11-22) holds no build, only nightly-tag.txt. So the build is chosen by the file names
 * the catalog gives (releaseFor), among the ten newest releases.
 *
 * The host is fixed (apiBase and downloadBase exist only so tests can point them at a loopback stand-in, as hubBase does).
 * https only, no redirect followed, 15 s for the whole answer, at most 8 MiB of it, at most ten releases read. No token, no
 * cookie, no Authorization header: the Accept header GitHub documents and a User-Agent with no personal detail, nothing else.
 *
 * Each release is checked field by field and never trusted: its tag (tagProblem), its date, its files. A release that fails
 * is skipped whole with its reason kept, never used in part: a draft, a bad tag or date, no list of files, or any file whose
 * browser_download_url is not exactly https://github.com/<repo>/releases/download/<tag>/<name>, built here from the
 * repository, the tag and the name. A file without a size or a sha256:<64 hex> digest, or with a name of other characters,
 * is marked unusable (a release needing it is not chosen). The address the installer downloads is the built one, never one
 * taken from the answer, and the SHA-256 from the answer is the checksum the download must have (server/local/models.ts).
 *
 * releaseFiles (2026-12-25) reads one release by its tag instead, for the voice downloads: a publisher that keeps one tag and
 * replaces the files under it (k2-fsa/sherpa-onnx) is asked what it publishes now, so an updated file is taken with its own
 * size and SHA-256.
 */

export const RELEASES_API = 'https://api.github.com';
export const RELEASES_DOWNLOAD = 'https://github.com';
/** How many releases are asked for and read. */
export const RELEASES_READ = 10;
const LIMIT_MS = 15_000, MAX_BYTES = 8 * 1024 * 1024, MAX_ASSETS = 500;
const USER_AGENT = 'AgenticOS-engine-installer';
/** A release file's name: the catalog's bare-file rule (shared/local-catalog.ts). */
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface ReleaseOptions {
  /** Tests only: a loopback stand-in's address in place of https://api.github.com. */
  apiBase?: string;
  /** Tests only: the stand-in's address in place of https://github.com, for the download addresses built here. */
  downloadBase?: string;
  fetch?: Fetch;
  timeoutMs?: number;
  /** A cancel: the request is given up. */
  signal?: AbortSignal;
  now?: () => number;
}

/** One file of a release, checked. url is the address built here, set only when the file is usable; problem says why not. */
export interface ReleaseAssetRead { name: string; bytes: number | null; sha256: string | null; url: string | null; problem?: string }
export interface Release { repo: string; tag: string; publishedAt: string; prerelease: boolean; assets: ReleaseAssetRead[]; truncated: boolean }
/** A release of the list that was not used, and why (its tag when it had a readable one). */
export interface SkippedRelease { tag: string | null; why: string }
export interface ReleaseList { repo: string; releases: Release[]; skipped: SkippedRelease[]; truncated: boolean }
/** A file the installer fetches: its built address, its size and the SHA-256 it must have. */
export interface ReleaseAsset { name: string; bytes: number; sha256: string; url: string }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The download address of a release file, built from its parts (each already checked to need no escaping). */
export const releaseFileAddress = (base: string, repo: string, tag: string, name: string) => `${base}/${repo}/releases/download/${tag}/${name}`;

/** The repository's ten newest releases, each checked. Refuses a repository that is not owner/name before anything is asked. */
export async function listReleases(rawRepo: unknown, opts: ReleaseOptions = {}): Promise<ReleaseList> {
  if (!isRepoName(rawRepo)) throw coded('The engine names no GitHub repository as owner/name.', 'BAD_REQUEST');
  const raw = await askGitHub(rawRepo, `releases?per_page=${RELEASES_READ}`, `GitHub has no repository ${rawRepo}, or it is private.`, opts);
  return releasesFrom(raw, rawRepo, opts.downloadBase ?? RELEASES_DOWNLOAD);
}

/**
 * The named files of one release as its publisher lists them now, read by its tag: each with the size and SHA-256 to check the
 * download against. Only the named files are looked at, wherever they stand in the list (sherpa-onnx's `asr-models` holds more
 * than 500), each held to the same rules as a release of the list. A file that is not there, or cannot be verified, is said.
 */
export async function releaseFiles(rawRepo: unknown, tag: string, names: readonly string[], opts: ReleaseOptions = {}): Promise<ReleaseAsset[]> {
  if (!isRepoName(rawRepo)) throw coded('The download names no GitHub repository as owner/name.', 'BAD_REQUEST');
  const bad = tagProblem(tag);
  if (bad) throw coded(bad, 'BAD_REQUEST');
  const raw = await askGitHub(rawRepo, `releases/tags/${tag}`, `GitHub has no release ${tag} of ${rawRepo}.`, opts);
  if (!isObj(raw) || raw.tag_name !== tag || !Array.isArray(raw.assets)) throw coded(`GitHub's answer is not the release ${tag} of ${rawRepo}. Nothing was read.`, 'UNAVAILABLE');
  const release = releaseFrom({ ...raw, assets: raw.assets.filter((a) => isObj(a) && names.includes(a.name as string)) }, rawRepo, opts.downloadBase ?? RELEASES_DOWNLOAD);
  return names.map((name) => {
    const a = release.assets.find((x) => x.name === name);
    if (!a) throw coded(`The release ${tag} of ${rawRepo} no longer has a file named ${name}.`, 'NOT_FOUND');
    if (a.problem || !a.url || !a.sha256 || a.bytes === null) throw coded(`${name} in the release ${tag} of ${rawRepo} cannot be used: ${a.problem ?? 'it is incomplete'}.`, 'CONFLICT');
    return { name, bytes: a.bytes, sha256: a.sha256, url: a.url };
  });
}

/** One GET to the repository's releases on GitHub's API, its answer read as JSON; every refusal in a sentence. */
async function askGitHub(repo: string, what: string, notFound: string, opts: ReleaseOptions): Promise<unknown> {
  const base = opts.apiBase ?? RELEASES_API, ms = opts.timeoutMs ?? LIMIT_MS, now = opts.now ?? Date.now;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  const onCancel = () => controller.abort(new Error('cancel'));
  opts.signal?.addEventListener('abort', onCancel, { once: true });
  let text: string;
  try {
    if (opts.signal?.aborted) throw coded('Cancelled before GitHub was asked.', 'CONFLICT');
    let res: Response;
    try { res = await (opts.fetch ?? ((u, i) => fetch(u, i)))(`${base}/repos/${repo}/${what}`, { redirect: 'manual', signal: controller.signal, headers: { accept: 'application/vnd.github+json', 'user-agent': USER_AGENT } }); }
    catch { throw coded(opts.signal?.aborted ? 'Cancelled while GitHub was asked.' : controller.signal.aborted ? `GitHub did not answer within ${Math.round(ms / 1000)} seconds. Nothing was read.` : 'GitHub could not be reached (no network, or the site is down). Nothing was read.', opts.signal?.aborted ? 'CONFLICT' : 'UNAVAILABLE'); }
    const refuse = async (message: string, code: string) => { await res.body?.cancel().catch(() => undefined); throw coded(message, code); };
    const limited = limitWords(res, now());
    if ((res.status === 403 || res.status === 429) && limited) await refuse(limited, 'RATE_LIMITED');
    if (res.status === 404) await refuse(notFound, 'NOT_FOUND');
    if (res.status === 401 || res.status === 403) await refuse(`GitHub refused the request (${res.status}). Lattice Aspect reads public releases only, with no sign-in.`, 'PROVIDER_REFUSED');
    if (res.status >= 300 && res.status < 400) await refuse(`GitHub sent the request elsewhere (${res.status}): the repository may have moved. Lattice Aspect follows no redirect for releases; nothing was read.`, 'UNAVAILABLE');
    if (res.status !== 200) await refuse(`GitHub answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}. Nothing was read; try again later.`, 'UNAVAILABLE');
    const len = res.headers.get('content-length');
    if (len && /^\d+$/.test(len) && Number(len) > MAX_BYTES) await refuse('GitHub\'s answer is larger than 8 MiB, more than Lattice Aspect reads.', 'TOO_LARGE');
    text = await readCapped(res, controller.signal, ms, () => !!opts.signal?.aborted);
  } finally { clearTimeout(timer); opts.signal?.removeEventListener('abort', onCancel); }
  try { return JSON.parse(text) as unknown; } catch { throw coded('GitHub answered with something that is not a list of releases (not JSON). Nothing was read.', 'UNAVAILABLE'); }
}

/** GitHub's rate limit, in words, when the answer says it was reached (x-ratelimit-remaining 0, or a retry-after). */
function limitWords(res: Response, now: number): string | undefined {
  const remaining = res.headers.get('x-ratelimit-remaining'), reset = Number(res.headers.get('x-ratelimit-reset')), retry = Number(res.headers.get('retry-after'));
  if (remaining !== '0' && !(retry > 0) && res.status !== 429) return undefined;
  const wait = retry > 0 ? retry * 1000 : reset > 0 ? reset * 1000 - now : 0;
  const minutes = Math.max(1, Math.ceil(wait / 60_000));
  return `GitHub's limit on requests without a sign-in is used up for now (it allows 60 an hour from one address). Try again ${wait > 0 ? `in about ${minutes} minute${minutes === 1 ? '' : 's'}` : 'later'}. Nothing was read.`;
}

async function readCapped(res: Response, signal: AbortSignal, ms: number, cancelled: () => boolean): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let got = 0;
  try {
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>;
      try { step = await reader.read(); }
      catch { throw coded(cancelled() ? 'Cancelled while GitHub answered.' : signal.aborted ? `GitHub did not finish its answer within ${Math.round(ms / 1000)} seconds. Nothing was read.` : 'The connection to GitHub broke. Nothing was read.', cancelled() ? 'CONFLICT' : 'UNAVAILABLE'); }
      if (step.done) break;
      got += step.value.byteLength;
      if (got > MAX_BYTES) throw coded('GitHub\'s answer is larger than 8 MiB, more than Lattice Aspect reads.', 'TOO_LARGE');
      chunks.push(step.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The list checked release by release: at most RELEASES_READ read, drafts and releases that fail skipped with their reason. */
export function releasesFrom(raw: unknown, repo: string, downloadBase = RELEASES_DOWNLOAD): ReleaseList {
  if (!Array.isArray(raw)) throw coded('GitHub\'s answer is not a list of releases this version reads. Nothing was read.', 'UNAVAILABLE');
  const releases: Release[] = [], skipped: SkippedRelease[] = [];
  for (const r of raw.slice(0, RELEASES_READ)) {
    const tag = isObj(r) && typeof r.tag_name === 'string' && !tagProblem(r.tag_name) ? r.tag_name : null;
    if (isObj(r) && r.draft === true) { skipped.push({ tag, why: 'it is a draft' }); continue; }
    try { releases.push(releaseFrom(r, repo, downloadBase)); }
    catch (error) { skipped.push({ tag, why: (error as Error).message.replace(/ Nothing was read\.$/, '') }); }
  }
  return { repo, releases, skipped, truncated: raw.length > RELEASES_READ };
}

/** One release checked field by field. Throws a sentence when it cannot be used at all (it is then skipped whole); marks
 * each file it cannot use with why. */
export function releaseFrom(raw: unknown, repo: string, downloadBase = RELEASES_DOWNLOAD): Release {
  const shape = (what: string) => coded(`GitHub's answer is not a release this version reads (${what}). Nothing was read.`, 'UNAVAILABLE');
  if (!isObj(raw)) throw shape('not an object');
  const badTag = tagProblem(raw.tag_name);
  if (badTag) throw coded(`${badTag} Nothing was read.`, 'UNAVAILABLE');
  const tag = raw.tag_name as string;
  const publishedAt = typeof raw.published_at === 'string' && raw.published_at.length <= 40 && !Number.isNaN(Date.parse(raw.published_at)) ? raw.published_at : undefined;
  if (!publishedAt) throw shape('no publication date');
  if (!Array.isArray(raw.assets)) throw shape('no list of files');
  const assets: ReleaseAssetRead[] = [];
  for (const a of raw.assets.slice(0, MAX_ASSETS)) {
    if (!isObj(a) || typeof a.name !== 'string') continue;
    const name = a.name;
    if (!ASSET_NAME.test(name)) { assets.push({ name: name.slice(0, 120), bytes: null, sha256: null, url: null, problem: 'its name has characters Lattice Aspect does not take' }); continue; }
    const special = windowsNameProblem(name);
    if (special) { assets.push({ name, bytes: null, sha256: null, url: null, problem: `its name is one Windows treats specially (${special})` }); continue; }
    const built = releaseFileAddress(downloadBase, repo, tag, name);
    // an address that is not the one built from the repository, the tag and the name: the release is not trusted at all
    if (a.browser_download_url !== built) throw coded(`The release ${tag} gives ${name} a download address that is not ${built}, the one built from the repository, the tag and the name, so none of it is used. Nothing was read.`, 'UNAVAILABLE');
    const bytes = typeof a.size === 'number' && Number.isSafeInteger(a.size) && a.size > 0 ? a.size : null;
    const digest = typeof a.digest === 'string' ? /^sha256:([0-9a-fA-F]{64})$/.exec(a.digest)?.[1]?.toLowerCase() ?? null : null;
    const problem = bytes === null ? 'the release gives no size for it' : digest === null ? 'the release gives no SHA-256 digest for it, so it cannot be verified' : undefined;
    assets.push({ name, bytes, sha256: digest, url: problem ? null : built, ...(problem ? { problem } : {}) });
  }
  return { repo, tag, publishedAt, prerelease: raw.prerelease === true, assets, truncated: raw.assets.length > MAX_ASSETS };
}

/** The release files an engine names (its asset and extra assets, {tag} replaced), each usable, or which is missing or
 * unusable and why, in a sentence. */
export function assetsFor(engine: Pick<CatalogEngine, 'native' | 'name'>, release: Release): { assets: ReleaseAsset[] } | { problem: string } {
  if (engine.native?.source.kind !== 'github-release') return { problem: `${engine.name} is not installed from a GitHub release.` };
  const out: ReleaseAsset[] = [];
  for (const name of assetNames(engine, release.tag)) {
    const a = release.assets.find(x => x.name === name);
    if (!a) return { problem: `The release ${release.tag} has no file named ${name}${release.truncated ? ' among the first 500 it lists' : ''}.${heldWords(release)}` };
    if (a.problem || !a.url || !a.sha256 || a.bytes === null) return { problem: `${name} in the release ${release.tag} cannot be used: ${a.problem ?? 'it is incomplete'}.` };
    out.push({ name, bytes: a.bytes, sha256: a.sha256, url: a.url });
  }
  return { assets: out };
}

/** " Its files: a, b and 3 more." for a release: what it does hold (plain names only), so a changed naming can be seen. */
function heldWords(release: Release): string {
  const plain = release.assets.filter(x => ASSET_NAME.test(x.name)), held = plain.slice(0, 8).map(x => x.name), more = plain.length - held.length;
  return held.length ? ` Its files: ${held.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : ' It lists no files.';
}

/**
 * The build to install: the newest release by its publication date that holds every file the engine names, each usable
 * ({tag} replaced with that release's own tag). A prerelease counts: the file names are what pick the build stream (llama.cpp
 * marks every build a prerelease). When none of the releases read holds them, a sentence naming the newest one's tag and
 * the first files it does hold, and the releases skipped as unusable.
 */
export function releaseFor(engine: Pick<CatalogEngine, 'native' | 'name'>, list: ReleaseList): { release: Release; assets: ReleaseAsset[] } | { problem: string } {
  if (engine.native?.source.kind !== 'github-release') return { problem: `${engine.name} is not installed from a GitHub release.` };
  const newest = list.releases.map((r, i) => ({ r, i, t: Date.parse(r.publishedAt) })).sort((a, b) => b.t - a.t || a.i - b.i).map(x => x.r);
  for (const release of newest) {
    const picked = assetsFor(engine, release);
    if ('assets' in picked) return { release, assets: picked.assets };
  }
  const wanted = assetNames(engine, '<tag>').join(' and ');
  const skipped = list.skipped.length ? ` Skipped as unusable: ${list.skipped.slice(0, 3).map(s => `${s.tag ?? 'a release'} (${s.why})`).join('; ')}${list.skipped.length > 3 ? `; and ${list.skipped.length - 3} more` : ''}.` : '';
  const first = newest[0];
  if (!first) return { problem: `GitHub lists no release of ${list.repo} that Lattice Aspect can use.${skipped}` };
  const held = heldWords(first), holds = held.startsWith(' Its files: ') ? `holds ${held.slice(' Its files: '.length)}` : 'lists no files.';
  return { problem: `None of the ${list.releases.length + list.skipped.length} newest releases of ${list.repo} holds ${wanted}, each with its SHA-256. The newest, ${first.tag}, ${holds}${skipped}` };
}
