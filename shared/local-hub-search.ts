import type { HardwareProfile } from './local-hardware.js';
import { modelFit, recordAllows, type GgufFacts, type LibraryModel, type LibraryReport, type SetFileInput } from './local-models.js';
import { figureWords, isRepoName, type CatalogModel, type CatalogReport, type Placed } from './local-catalog.js';
import { hubChoices, isCommit, quantLabel, repoModelName, type HubChoice, type HubListing, type HubStated } from './local-hub.js';
import { planFlashAttention } from './local-calibration-runs.js';
import { SHORT_WINDOW, chooseCard, profileAt, windowHow, windowLadder } from './local-setup.js';

/**
 * Find a model on Hugging Face (2026-11-22; docs/LOCAL-MODELS.md §24). The owner, that day: "Next for the local models, I
 * want a way to connect to the Hugging face model library and allow users to download the models they're looking for
 * directly in the app." Pure: what a search asks and how its answer is shown, and what an opened result says about each of
 * its choices on this PC, with the choice Lattice Aspect would pick and why.
 *
 * The search is one GET of Hugging Face's public model search (server/local/hub.ts, hubSearch), GGUF repositories only, at
 * most HUB_SEARCH_LIMIT of them, sorted by downloads or by when they last changed; the starting list is the same ask with no
 * search term, asked once for each start of the service. Opening a result reads its file list (hubFiles) and the first
 * megabyte of one of its model files (hubHeader): the layer facts every quantisation of the model shares, so how long a
 * window fits a card can be estimated before anything is downloaded.
 *
 * A window is judged as the one-press card judges it (windowLadder, from 32,768 up to the model's own limit): the file's
 * size for the weights, the layer facts for the context's memory, the card's free memory, and the catalog's measured runs
 * when the file is a catalog model's. The pick is the largest choice that still keeps a long window (more than 32,768
 * tokens) with every layer on the card; a choice that fits only a short window is never picked while another fits a long
 * one. Nothing here reads a file, asks the network or starts anything.
 */

export type HubSort = 'downloads' | 'updated';
/** The most repositories one search asks for. */
export const HUB_SEARCH_LIMIT = 30;
export const HUB_TERM_MAX = 80;
/** Hugging Face's own site: the repository's page, opened in the owner's browser by a link, never fetched by the app. */
export const HUB_SITE = 'https://huggingface.co';
/** What a search asks Hugging Face to give of each repository (its expand[] fields), and nothing more. */
export const SEARCH_EXPAND: readonly string[] = Object.freeze(['author', 'downloads', 'likes', 'lastModified', 'gated', 'tags', 'pipeline_tag', 'gguf']);
/** The tasks of a language model: a repository Hugging Face files under another (an image, video, speech or embedding
 * model) is left out of the results, counted. A repository with no task is kept. */
export const LANGUAGE_TASKS: ReadonlySet<string> = new Set(['text-generation', 'image-text-to-text', 'text2text-generation', 'conversational', 'any-to-any', 'visual-question-answering']);
export const GATED_WORDS = 'Needs a Hugging Face account and accepted terms: accept the licence on Hugging Face and connect a read-only Hugging Face token under Local models › Models.';
export const NOT_MEASURED = 'not measured on this PC';

const TERM = /^[A-Za-z0-9 ._+:/-]+$/;
const tokens = (n: number) => n.toLocaleString('en-US');
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** Why a search term is refused, or undefined. Empty is the starting list. Only what a model's name is written in. */
export function termProblem(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') return 'Send the search as words.';
  const s = v.trim();
  if (s.length > HUB_TERM_MAX) return `A search is at most ${HUB_TERM_MAX} characters.`;
  if (s && !TERM.test(s)) return 'A search takes letters, digits, spaces, dots, dashes, underscores, plus signs, colons and slashes.';
  return undefined;
}
export const sortFrom = (v: unknown): HubSort => (v === 'updated' ? 'updated' : 'downloads');

/**
 * What the model is for (2026-11-24, the owner: "We also need filters for the type of model the user is looking for.
 * Hugging face already has this"): Hugging Face's own task filter, its `pipeline_tag` query parameter (huggingface_hub's
 * HfApi.list_models: "A string pipeline tag to filter models on the Hub by"), sent beside `filter=gguf`. Only the kinds the
 * app's model server (llama.cpp) runs are offered: language models that chat and write, and those that also read pictures,
 * which run here as chat (their picture input needs the vision projector, which Advanced › Models › From Hugging Face
 * fetches). The kinds it cannot run yet are named as such and never sent.
 */
export type HubTask = 'all' | 'chat' | 'vision';
export const HUB_TASKS: Readonly<Record<Exclude<HubTask, 'all'>, string>> = Object.freeze({ chat: 'text-generation', vision: 'image-text-to-text' });
export const HUB_TASK_LIST: ReadonlyArray<{ id: HubTask; label: string; title: string }> = [
  { id: 'all', label: 'Any language model', title: 'Every GGUF language model: chat and text, and those that read pictures too.' },
  { id: 'chat', label: 'Chat and text', title: 'Hugging Face\'s text-generation models.' },
  { id: 'vision', label: 'Reads pictures too', title: 'Hugging Face\'s image-text-to-text models: they run here as chat; picture input needs the vision projector, which Advanced › Models › From Hugging Face fetches.' },
];
export const HUB_NOT_RUNNABLE: ReadonlyArray<{ label: string; why: string }> = [
  { label: 'Makes pictures or video', why: 'Image and video models run in Image and video (ComfyUI), not in this model server.' },
  { label: 'Speech', why: 'Speech models are not run by this model server yet.' },
  { label: 'Embeddings', why: 'Embedding and reranking models are not set up by this place yet.' },
];
export const taskFrom = (v: unknown): HubTask => (v === 'chat' || v === 'vision' ? v : 'all');
/** What the search sends, said under it (2026-11-24: true only if it names the filters). */
export const HUB_PRIVACY_WORDS = 'Only your search words, and the sort and filter you picked (or a repository\'s name, when you open one), go to Hugging Face; nothing about this PC. With a saved token, opening a gated or private model signs in as you.';

/** The search's address: the term (when there is one), GGUF only, the task picked, the sort, newest or most first, the cap,
 * the fields. Nothing else. */
export function searchAddress(siteBase: string, term: string, sort: HubSort, task: HubTask = 'all'): string {
  const q = [...(term ? [`search=${encodeURIComponent(term)}`] : []), 'filter=gguf', ...(task !== 'all' ? [`pipeline_tag=${HUB_TASKS[task]}`] : []), `sort=${sort === 'updated' ? 'lastModified' : 'downloads'}`, 'direction=-1', `limit=${HUB_SEARCH_LIMIT}`, ...SEARCH_EXPAND.map((e) => `expand[]=${e}`)];
  return `${siteBase}/api/models?${q.join('&')}`;
}

/** One repository as the search shows it: Hugging Face's own figures, as it reports them. */
export interface HubRepo {
  repo: string;
  author: string;
  downloads: number | null;
  likes: number | null;
  /** When it last changed (lastModified). */
  updatedAt: string | null;
  licence: string | null;
  /** false, or how Hugging Face gates it ("auto", "manual"). */
  gated: false | string;
  parameters: number | null;
  contextTokens: number | null;
  architecture: string | null;
  task: string | null;
  /** The catalog model whose repository it is, by name. */
  catalog?: string;
}
/** What POST /api/local/models/hub/search answers. */
export interface HubSearch {
  term: string;
  sort: HubSort;
  /** The task filter sent (2026-11-24); absent from an older service: all. */
  task?: HubTask;
  results: HubRepo[];
  /** Repositories left out because Hugging Face files them as another kind of model (image, video, speech, embedding). */
  left: number;
  /** Entries whose shape was not a repository this reads. */
  skipped: number;
  at: string;
  /** The starting list, answered from the copy of the first ask since the service started. */
  cached?: boolean;
  /** Answered while Lattice Aspect is paused (2026-11-24): that copy, with nothing sent. */
  paused?: boolean;
}

// ---------------------------------------------------------------------------------------------------- an opened result

/** The first bytes of one model file, read for its layer facts (hubHeader); facts null with why when they were not read. */
export interface HubHeader { file: string; facts: GgufFacts | null; problem?: string; readBytes: number; /** Hugging Face refused the read (401 or 403), 2026-11-24. */ refused?: boolean; /** The read ran out of time, before or after its headers arrived (review R1, 2026-11-25). */ timedOut?: boolean }

/** Where Download puts it: the folder the one-press setup uses (the library's first folder, else <home>\Lattice
 * Aspect\models), whether it is in the library yet, and its drive's free space as read. */
export interface HubTarget { folder: string; inLibrary: boolean; drive: string; freeBytes: number | null }

/** One choice of an opened result, as this PC sees it. */
export interface HubOpenChoice {
  id: string;
  label: string;
  folder: string;
  /** sha256: the Hub's file list's, for a file kept in LFS (2026-11-23: so a library file is matched by its record too). */
  files: Array<{ path: string; bytes: number | null; sha256?: string | null }>;
  parts: HubChoice['parts'];
  totalBytes: number | null;
  offered: boolean;
  why?: string;
  /** The card it would go on (the one-press card's choice, by its size). */
  card?: string;
  /** The longest window that fits that card with every layer on it; null when none is known to. */
  window: number | null;
  /** How that window's need is known: "estimate", "measured on this card", …; '' when no window is. */
  how: string;
  short: boolean;
  /** Its weights fit one card (a window might, if its memory is known). */
  weightsFit: boolean;
  /** Whether and how it fits, in plain words. */
  says: string;
  /** What that rests on, in one sentence. */
  basedOn: string;
  /** The catalog model this file is, when it is one: its measured runs are used. */
  catalog?: { id: string; name: string };
  /** A speed measured on this very card (a catalog run); absent: not measured on this PC. */
  measured?: string;
  /** Its files are already in the model library (2026-11-23, by name and size): the model file's path. Download is then
   * not offered; Set it up runs without a download. */
  here?: string;
  /** A file of its name is in the library but is not this file (2026-11-23): what it is, in one sentence. */
  sameName?: string;
}

/** Each choice whose files are all in the library already, marked with the model file's path (hubFilesPresent's rule). */
export function markHere(open: HubOpen, library: LibraryReport | null | undefined): HubOpen {
  if (!library?.models.length) return open;
  return {
    ...open,
    choices: open.choices.map((c) => {
      if (c.files.some((f) => f.bytes === null)) return c;
      const got = hubFilesPresent({ files: c.files.map((f) => ({ path: f.path, bytes: f.bytes!, sha256: f.sha256 ?? '' })) }, library);
      return got.present ? { ...c, here: got.present } : got.sameName ? { ...c, sameName: sameNameText(got.sameName) } : c;
    }),
  };
}

/** What POST /api/local/models/hub/open answers. */
export interface HubOpen {
  repo: string;
  author: string;
  name: string;
  /** The commit the file list pins: Download fetches at it. */
  sha: string;
  licence: string | null;
  gated: false | string;
  /** The repository's page on Hugging Face, for a link the owner's browser opens. */
  page: string;
  stated?: HubStated;
  /** Which file's first megabyte was read for the layer facts, and why not when it was not. */
  header: { file: string; read: boolean; problem?: string } | null;
  /** The model's own limit and where it is from (its file's header, the repository as Hugging Face states it, the catalog). */
  max: { tokens: number; from: 'header' | 'repository' | 'catalog' } | null;
  choices: HubOpenChoice[];
  /** The choice Lattice Aspect would pick, and why in a sentence; null with noPick saying why none is. */
  pick: { id: string; why: string } | null;
  noPick?: string;
  /** Vision projectors in the repository: never fetched by this feature. */
  projectors: number;
  target: HubTarget | null;
  problem?: string;
  notes: string[];
  hardwareAt: string | null;
}

/** A GGUF file that is not a model on its own: an importance matrix (imatrix), or an MTP head kept apart (mtp-…). Never a
 * choice here: this place downloads model files only. */
export const notAModel = (path: string): boolean => /imatrix/i.test(base(path)) || /^mtp[-_]/i.test(base(path));

/** The choices a person can pick here: hubChoices less the files that are not a model on their own, and how many those were. */
export function modelChoices(listing: HubListing): { choices: HubChoice[]; projectors: number; problem?: string; notes: string[]; apart: number } {
  const c = hubChoices(listing.files);
  const kept = c.choices.filter((x) => !notAModel(x.files[0]!.path));
  // a label that carried its file's name only to tell it from a file left out here gets its plain label back
  const plain = (x: HubChoice) => x.label.split(' · ')[0]!;
  const choices = kept.map((x) => (x.label.includes(' · ') && kept.filter((y) => plain(y) === plain(x)).length === 1 ? { ...x, label: plain(x) } : x));
  return { choices, projectors: c.projectors.length, ...(c.problem ? { problem: c.problem } : {}), notes: c.notes, apart: c.choices.length - choices.length };
}

/** A choice's model name without its quantisation and part number, for telling whether two choices are the same model:
 * "Qwen3.5-9B-UD-Q4_K_XL.gguf" and "Q8_0/Qwen3.5-9B-Q8_0-00001-of-00002.gguf" are both "qwen3.5-9b". */
export function stemOf(path: string): string {
  const name = base(path).replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '');
  const q = quantLabel(name);
  if (!q) return name.toLowerCase();
  const at = name.toUpperCase().lastIndexOf(q);
  return (at < 0 ? name : `${name.slice(0, at).replace(/[-_.]+$/, '')}${name.slice(at + q.length)}`).toLowerCase();
}

/**
 * The file whose first megabyte is read for the layer facts: of the model the repository has the most offered choices of
 * (by stemOf), its smallest offered choice's first file. undefined when nothing is offered (gated, no GGUF, no hashes).
 */
export function headerFileOf(listing: HubListing, opts: { authenticated?: boolean } = {}): string | undefined {
  if (listing.gated && !opts.authenticated) return undefined;
  const offered = modelChoices(listing).choices.filter((c) => c.offered);
  if (!offered.length) return undefined;
  const counts = new Map<string, number>();
  for (const c of offered) counts.set(stemOf(c.files[0]!.path), (counts.get(stemOf(c.files[0]!.path)) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  return offered.filter((c) => stemOf(c.files[0]!.path) === top).sort((a, b) => (a.totalBytes ?? Infinity) - (b.totalBytes ?? Infinity))[0]!.files[0]!.path;
}

/** The layer facts that hold for a choice: the header's, when the choice is the same model as the file read. */
const factsFor = (c: HubChoice, header: HubHeader | null | undefined): GgufFacts | null => (header?.facts && stemOf(c.files[0]!.path) === stemOf(header.file) ? header.facts : null);

/** The catalog model a choice is: the same repository, and its model file the same path and size. */
function catalogOf(c: HubChoice, repo: string, catalog: CatalogReport | null | undefined): Placed<CatalogModel> | undefined {
  const first = c.files[0]!;
  return (catalog?.catalog.models ?? []).find((m) => m.source.kind === 'huggingface' && m.source.repo.toLowerCase() === repo.toLowerCase() && m.files.some((f) => f.role === 'model' && f.path === first.path && f.bytes === first.bytes));
}

/** The model's own limit for a choice: its file's header, else the repository as Hugging Face states it, else the catalog. */
function maxFor(facts: GgufFacts | null, stated: HubStated | undefined, cat: CatalogModel | undefined): HubOpen['max'] {
  if (facts?.contextLength) return { tokens: facts.contextLength, from: 'header' };
  if (stated?.contextTokens) return { tokens: stated.contextTokens, from: 'repository' };
  return cat?.contextTokens ? { tokens: cat.contextTokens, from: 'catalog' } : null;
}

/** An opened result: each choice with whether it fits this PC, the longest window it keeps on its card and how that is
 * known, the pick and why, the model's own limit, and where Download puts it. */
export function openView(i: { listing: HubListing; header?: HubHeader | null; hardware: HardwareProfile | null; catalog?: CatalogReport | null; target?: HubTarget | null; site?: string; authenticated?: boolean; capabilities?: { flashAttention: boolean } | null }): HubOpen {
  const { listing, header, hardware: hw } = i;
  const c = modelChoices(listing);
  const gatedWhy = listing.gated && !i.authenticated ? GATED_WORDS : undefined;
  const readFacts = header?.facts ?? null;
  const choices: HubOpenChoice[] = c.choices.map((ch) => {
    const offered = !gatedWhy && ch.offered, why = gatedWhy ?? ch.why;
    const facts = factsFor(ch, header);
    const cat = catalogOf(ch, listing.repo, i.catalog);
    const max = maxFor(facts, listing.stated, cat);
    const bytes = ch.totalBytes;
    const files = ch.files.map((f) => ({ path: f.path, bytes: f.bytes, ...(f.sha256 ? { sha256: f.sha256 } : {}) }));
    const shared = { id: ch.id, label: ch.label, folder: ch.folder, files, parts: ch.parts, totalBytes: bytes, offered, ...(why ? { why } : {}), ...(cat ? { catalog: { id: cat.id, name: cat.name } } : {}) };
    const profiles = cat ? (i.catalog?.catalog.profiles ?? []).filter((p) => p.model === cat.id) : [];
    const hasRuns = profiles.some((p) => p.measured);
    const basedOn = facts
      ? `An estimate: its size for the weights, and for the context's memory the layer facts read from the first megabyte of ${base(header!.file)} on Hugging Face${hasRuns ? ', with the catalog\'s measured runs of this file' : ''}.`
      : hasRuns
        ? 'From the catalog\'s measured runs of this very file, and its size for the weights.'
        : `Its size only: ${header?.facts ? 'it is another model than the file whose layer facts were read' : 'the layer facts could not be read'}, so the context's memory is not known.`;
    if (bytes === null || !hw) return { ...shared, window: null, how: '', short: false, weightsFit: false, says: !offered ? `Not offered: ${why}` : !hw ? 'Whether it fits is said once this PC\'s graphics card is read.' : 'Its size is not known, so whether it fits is not known.', basedOn };
    const card = chooseCard({ header: null }, bytes, hw, undefined).card;
    const singleFile = !ch.parts && ch.files.length === 1 && ch.files[0]?.sha256 ? { bytes, sha256: ch.files[0].sha256 } : undefined;
    const faPlan = planFlashAttention({ capabilities: i.capabilities });
    const ladder = windowLadder({ bytes, facts, ...(max && max.from !== 'header' ? { catalogMax: max.tokens } : {}), profiles, ...(card ? { card } : {}), hw, ...(singleFile ? { file: singleFile } : {}), ...(faPlan.value ? { flashAttention: faPlan.value } : {}) });
    // the largest plain fit: a "tight, may spill" window is never picked by itself (the owner, 2026-11-24)
    const best = ladder.options.find((o) => o.fits && !o.tight);
    const weightsFit = modelFit({ bytes, sha256: singleFile?.sha256 ?? null, architecture: facts?.architecture ?? null, hybrid: facts?.hybrid ?? null, arch: null }, hw, { ...(faPlan.value ? { flashAttention: faPlan.value } : {}) }).verdict === 'one-card';
    const on = card ? `your ${card.name}` : 'your graphics card';
    const how = best ? windowHow(best) : '';
    const tightTop = ladder.options.find((o) => o.tight)?.tokens;
    const says = !offered ? `Not offered: ${why}`
      : best && !best.short ? `Fits ${on} with ${tokens(best.tokens)} tokens of conversation in mind (${how})`
        : best ? `Only a short window fits ${on}: ${tokens(best.tokens)} tokens (${how}), fine for a chat, too small for long work`
          : !weightsFit ? `Too large for ${on} with every layer on it`
            : ladder.options.some((o) => !o.known) ? `The weights fit ${on}; how long a window fits is not known (${facts ? 'an estimate could not be made' : 'no layer facts'})`
              : tightTop ? `Only a tight window fits ${on} (${tokens(tightTop)} tokens — tight, may spill), so none is picked automatically`
                : `Does not fit ${on} with 32,768 tokens or more and every layer on the card (a shorter window may still fit)`;
    const run = cat && best ? profileAt(i.catalog, cat.id, hw, best.tokens)?.best : undefined;
    const measured = run?.kind === 'measured' && run.match === 'this-card' ? figureWords(run, best?.tokens).figure : undefined;
    return { ...shared, ...(card ? { card: card.name } : {}), window: best?.tokens ?? null, how, short: !!best?.short, weightsFit, says, basedOn, ...(measured ? { measured } : {}) };
  });
  const offered = choices.filter((x) => x.offered);
  const largest = (xs: HubOpenChoice[]) => [...xs].sort((a, b) => (b.totalBytes ?? 0) - (a.totalBytes ?? 0))[0];
  const long = offered.filter((x) => x.window !== null && x.window > SHORT_WINDOW);
  const fitting = offered.filter((x) => x.window !== null);
  const modelMax = readFacts?.contextLength ?? listing.stated?.contextTokens ?? null;
  let pick: HubOpen['pick'] = null, noPick: string | undefined;
  if (long.length) {
    // the owner: a short window is useless for real work. So a choice that holds 131,072 tokens or more comes before a larger
    // file at a medium window; with none, the longest window that any choice holds, then the largest file at it
    // (a quantisation under 4 bits loses too much to be picked for its window alone: it is picked only when nothing else is long)
    const sound = long.filter((x) => { const q = /Q(\d)/.exec(x.label); return !q || Number(q[1]) >= 4; });
    const pool = sound.length ? sound : long;
    const work = pool.filter((x) => x.window! >= 131072);
    const top = Math.max(...pool.map((x) => x.window!));
    const p = largest(work.length ? work : pool.filter((x) => x.window === top))!;
    const bigger = offered.filter((x) => (x.totalBytes ?? 0) > (p.totalBytes ?? 0)).map((x) => x.label);
    pick = { id: p.id, why: `Lattice Aspect would pick ${p.label}: it is the largest choice that still keeps a long window on your ${p.card ?? 'graphics card'}, ${tokens(p.window!)} tokens with every layer on the card (${p.how}).${bigger.length ? ` ${bigger.length === 1 ? `The larger ${bigger[0]} fits` : `The ${bigger.length} larger choices fit`} only a shorter window or none.` : ''} A larger file of the same model usually answers a little better.` };
  } else if (fitting.length) {
    const p = largest(fitting)!;
    pick = { id: p.id, why: modelMax && modelMax <= SHORT_WINDOW
      ? `Lattice Aspect would pick ${p.label}: the model itself keeps at most ${tokens(modelMax)} tokens in mind, and this is the largest choice that fits your ${p.card ?? 'graphics card'} at that.`
      : `No choice keeps a long window on your ${p.card ?? 'graphics card'}. Lattice Aspect would pick ${p.label}, the largest that fits a short one: ${tokens(p.window!)} tokens (${p.how}), fine for a chat but too small for long work.` };
  } else {
    noPick = gatedWhy
      ? gatedWhy
      : !offered.length ? (c.problem ?? 'Nothing in it can be downloaded: no model file has both a size and a SHA-256 in Hugging Face\'s file list.')
        : !hw ? 'This PC\'s graphics card has not been read yet, so no choice is marked.'
          : offered.every((x) => !x.weightsFit) ? 'Every choice is too large for this PC\'s graphics card with every layer on it, so none is marked.'
            : !readFacts && !offered.some((x) => x.catalog) ? `No choice is marked: the layer facts could not be read from Hugging Face${header?.problem ? ` (${header.problem.replace(/\.$/, '')})` : ''}, so how long a window fits is not known. Each row says whether its weights fit.`
              : 'No choice fits this PC\'s graphics card with a window of 32,768 tokens or more and every layer on the card, so none is marked.';
  }
  const marked = choices.find((x) => x.id === pick?.id);
  const markedCat = marked?.catalog ? (i.catalog?.catalog.models ?? []).find((m) => m.id === marked.catalog!.id) : undefined;
  return {
    repo: listing.repo, author: listing.repo.slice(0, listing.repo.indexOf('/')), name: repoModelName(listing.repo), sha: listing.sha, licence: listing.licence, gated: listing.gated,
    page: `${i.site ?? HUB_SITE}/${listing.repo}`, ...(listing.stated ? { stated: listing.stated } : {}),
    header: header ? { file: header.file, read: !!header.facts, ...(header.problem ? { problem: header.problem } : {}) } : null,
    max: maxFor(readFacts, listing.stated, markedCat), choices, pick, ...(noPick ? { noPick } : {}), projectors: c.projectors, target: i.target ?? null,
    ...(c.problem ? { problem: c.problem } : {}),
    notes: [...c.notes, ...(c.apart ? [`${c.apart} GGUF ${c.apart === 1 ? 'file is' : 'files are'} not a model on ${c.apart === 1 ? 'its' : 'their'} own (an importance matrix, or an MTP head kept apart) and ${c.apart === 1 ? 'is' : 'are'} not offered here.`] : []), ...(listing.skipped ? [`${listing.skipped} ${listing.skipped === 1 ? 'entry' : 'entries'} of its file list did not have a file's shape and ${listing.skipped === 1 ? 'was' : 'were'} left out.`] : [])],
    hardwareAt: hw?.at ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------- handing it on

/** A choice as the page names it for Download and Download and set up: the repository, the commit Open answered, the
 * choice's id. Nothing else about the files is taken from the page. */
export interface HubRef { repo: string; revision: string; choice: string }

/** Why a choice's name from the page is refused, or undefined. */
export function hubRefProblem(v: unknown): string | undefined {
  const r = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  if (!isRepoName(r.repo)) return 'Give the repository as owner/name.';
  if (!isCommit(r.revision)) return 'Give the commit the opened result answered (40 hexadecimal digits).';
  if (typeof r.choice !== 'string' || !r.choice || r.choice.length > 600) return 'Name the choice as the opened result gave it.';
  return undefined;
}

/**
 * A choice made ready to download or set up (2026-11-22): its model files only (the parts of a split file; never a vision
 * projector or any other file), each with the size and SHA-256 from Hugging Face's file list, at the pinned commit; its name;
 * the layer facts read for it and the model's own limit. Held by the service from the result it opened, never taken from
 * the page.
 */
export interface HubPick {
  repo: string;
  revision: string;
  choice: string;
  label: string;
  /** The repository's model name ("Qwen3.5-9B"), and with the choice ("Qwen3.5-9B (Q4_K_M)"). */
  name: string;
  fullName: string;
  files: SetFileInput[];
  facts: GgufFacts | null;
  contextMax: number | null;
  licence: string | null;
}

/** The choice named, ready to fetch, or why it cannot be: gated (without token), not in the list, not offered. */
export function hubPickOf(listing: HubListing, header: HubHeader | null | undefined, choice: string, opts: { authenticated?: boolean } = {}): HubPick | { problem: string } {
  if (listing.gated && !opts.authenticated) return { problem: GATED_WORDS };
  const ch = modelChoices(listing).choices.find((x) => x.id === choice);
  if (!ch) return { problem: 'That choice is not in the repository\'s file list as it was read. Open the result again.' };
  if (!ch.offered) return { problem: ch.why ?? 'That choice cannot be downloaded.' };
  const facts = factsFor(ch, header);
  const name = repoModelName(listing.repo);
  return {
    repo: listing.repo, revision: listing.sha, choice: ch.id, label: ch.label, name, fullName: `${name} (${ch.label})`,
    files: ch.files.map((f) => ({ path: f.path, bytes: f.bytes!, sha256: f.sha256! })), facts, contextMax: facts?.contextLength ?? listing.stated?.contextTokens ?? null, licence: listing.licence,
  };
}

/** The library files that are a pick's files, by file name and size: the first file's path when every file is there, and
 * the files still to fetch. */
export function hubFilesPresent(pick: Pick<HubPick, 'files'>, library: LibraryReport | null | undefined): { present?: string; missing: SetFileInput[]; libraryFile?: LibraryModel; sameName?: LibraryModel } {
  const lib = library?.models ?? [];
  // by name and size, and (2026-11-23) never a file its set's record verified as another file (recordAllows)
  const found = (f: SetFileInput) => lib.find((m) => m.fileName.toLowerCase() === base(f.path).toLowerCase() && m.bytes === f.bytes && recordAllows(m, f.sha256));
  const missing = pick.files.filter((f) => !found(f));
  const first = pick.files[0] ? found(pick.files[0]) : undefined;
  // a split file is one library model holding every part: its first part's name, the whole size
  const whole = pick.files.length > 1 ? lib.find((m) => m.fileName.toLowerCase() === base(pick.files[0]!.path).toLowerCase() && m.bytes === pick.files.reduce((n, f) => n + f.bytes, 0) && recordAllows(m, pick.files[0]!.sha256)) : undefined;
  if (whole) return { present: whole.path, missing: [], libraryFile: whole };
  if (!missing.length && first) return { present: first.path, libraryFile: first, missing };
  // a file of the first file's name that is not this one (another size, or verified as another file): said, so the sheet
  // does not offer a download that the folder's file would refuse
  const sameName = pick.files[0] ? lib.find((m) => m.fileName.toLowerCase() === base(pick.files[0]!.path).toLowerCase()) : undefined;
  return { missing, ...(sameName ? { sameName } : {}) };
}

/** The sheet's sentence for a choice whose file name is in the library as another file (hubFilesPresent's sameName). */
export function sameNameText(x: LibraryModel): string {
  const r = x.record;
  const what = r?.verified && r.holds ? `the file of that name from ${r.repo} at ${r.revision.slice(0, 7)}, a different file` : r?.verified ? `a file of that name whose set's record no longer holds for it (${r.why ?? 'it has changed since'})` : `a different file of that name (${x.bytes.toLocaleString('en-US')} bytes)`;
  return `${x.path} is ${what}. Lattice Aspect never overwrites a file, so this choice downloads into that folder only once that file is moved away.`;
}

/** The repositories of the catalog's language models, by name, for marking a search result that is one. */
export function catalogRepos(catalog: CatalogReport | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of catalog?.catalog.models ?? []) if (m.kind === 'text' && m.source.kind === 'huggingface' && !out.has(m.source.repo.toLowerCase())) out.set(m.source.repo.toLowerCase(), m.name);
  return out;
}
