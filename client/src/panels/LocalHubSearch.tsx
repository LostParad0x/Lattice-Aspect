import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Search } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { relTime } from '../components/ui';
import { useGlideRef } from '../ui/glide';
import type { CatalogReport } from '@shared/local-catalog';
import { downloadActive, setActive, type DownloadView, type SetView } from '@shared/local-models';
import { sizeText } from '@shared/local-oneclick';
import { HUB_NOT_RUNNABLE, HUB_PRIVACY_WORDS, HUB_TASK_LIST, NOT_MEASURED, termProblem, type HubOpen, type HubOpenChoice, type HubRepo, type HubSearch, type HubSort, type HubTask } from '@shared/local-hub-search';
import { countedCards, shortCardName } from '@shared/local-setup';
import { TIGHT_LABEL, type HardwareProfile } from '@shared/local-hardware';
import type { OneClickPlan } from '@shared/local-oneclick';
import { SetProgress } from './LocalModelLibrary';
import { CardChoice } from './LocalOneClick';
import { COMPARE_MAX_TARGETS, EMPTY_WORDS, LOADING_WORDS, TERMS_NOT_ACCEPTED_WHY, launchChoice, looksLikeTarget, targetOf, type AssessOptions, type AssessmentView, type CompareItemView, type CompareResultView } from '@shared/local-assessment-view';
import { CompareView, ModelVerdict } from './LocalAssessment';
import { NO_SEARCH, backTo, openedFrom, searchAnswered, searchAsked, withOptions, type ReturnPlace, type SearchBook } from './hubSearchState';

/**
 * Find a model on Hugging Face (2026-11-22; shared/local-hub-search.ts, docs/LOCAL-MODELS.md §24). The owner, that day: "I
 * want a way to connect to the Hugging face model library and allow users to download the models they're looking for
 * directly in the app." The Local models panel's Find a model tab (since 2026-11-24; until then beside the one-press card): a search box over Hugging
 * Face's public library (GGUF repositories only), sorted by downloads or by when they last changed; before anything is
 * typed, the catalog's own models and the most downloaded GGUF repositories. Opening a result lists its choices, each with
 * whether it fits this PC and how long a window it keeps on its card, and marks the one Lattice Aspect would pick, saying why.
 * Download fetches the choice's model files into the folder the one-press setup uses, every file verified; Download and set
 * up hands it to the one-press run, which ends with the model running at the longest window that fits.
 *
 * Hugging Face's figures are shown as Hugging Face's. Nothing here measures a speed: a model not measured on this PC says
 * so. The licence and a link to the repository's page (opened in the owner's browser) come before the buttons. Only the
 * search words go to Hugging Face, and every action is a press.
 */

type Busy = 'search' | 'open' | 'assess' | 'compare' | 'get' | 'setup' | 'set-cancel' | undefined;
/** An opened result with its "Can it run here?" (2026-11-24); absent from an older service. */
export type Opened = HubOpen & { assessment?: AssessmentView; /** The owner's account has not accepted a gated model's terms (2026-11-25, L8). */ termsNotAccepted?: true };
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const tokens = (n: number) => n.toLocaleString('en-US');
/** "27.3B" for a parameter count. */
const paramsShort = (n: number) => compact.format(n);

/** The cards a fit can be judged for, as the one-click card's switch takes them (CardChoice). */
export const cardsOf = (hw: HardwareProfile | undefined): OneClickPlan['cards'] => (hw ? countedCards(hw).map((c) => ({ id: c.id, name: c.name, short: shortCardName(c.name), totalBytes: c.totalBytes, freeBytes: c.freeBytes })) : []);

/** The place with its state: the search and its filters, the card it judges for, the starting list, an opened result (the
 * model's page in place of the list, with Back to results), Download and Download and set up. */
export function HubSearchSection({ visible, hardware, onSetUp, onToken }: { visible: boolean; /** The hardware reading the panel holds: its cards, for the card picker (2026-11-24). */ hardware?: HardwareProfile; /** Download and set up started: the one-press card reads again. */ onSetUp?: () => void; /** Where the Hugging Face token is set (Advanced › Models, 2026-11-25). */ onToken?: () => void }) {
  const [sort, setSort] = useState<HubSort>('downloads');
  const [task, setTask] = useState<HubTask>('all');
  const [asked, setAsked] = useState('');
  // the box's words, kept here so Back to results puts back what was searched (2026-11-24)
  const [text, setText] = useState('');
  // the card every fit is judged for: undefined is the app's own choice for each model
  const [card, setCard] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  // the searches asked and the list shown (L4), and where Back to results returns (L5): hubSearchState.ts
  const book = useRef<SearchBook>(NO_SEARCH);
  const returnTo = useRef<ReturnPlace | null>(null);
  const goingBack = useRef(false);
  const [search, setSearch] = useState<HubSearch>();
  const [searchError, setSearchError] = useState<string>();
  const [catalog, setCatalog] = useState<CatalogReport>();
  const [opened, setOpened] = useState<Opened>();
  const [openError, setOpenError] = useState<string>();
  // Compare 2–3 models side by side (Model Intelligence slice 3, 2026-11-25)
  const [picked, setPicked] = useState<string[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compare, setCompare] = useState<CompareResultView>();
  const [compareError, setCompareError] = useState<string>();
  // "Can it run here?" (2026-11-24): what was last opened (Try again), the selectors asked, Show the working
  const [lastTarget, setLastTarget] = useState<string>();
  const [options, setOptions] = useState<AssessOptions>({});
  const [working, setWorking] = useState(false);
  const [choice, setChoice] = useState<string>();
  const [set, setSet] = useState<SetView | null>(null);
  const [download, setDownload] = useState<DownloadView | null>(null);
  const [busy, setBusy] = useState<Busy>();
  const [refusal, setRefusal] = useState<string>();
  const [settingUp, setSettingUp] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const ask = useCallback((term: string, s: HubSort, t: HubTask) => {
    setBusy('search');
    setSearchError(undefined);
    setAsked(term);
    const asking = searchAsked(book.current);
    book.current = asking.book;
    // only the latest search's answer is shown (L4): an earlier one that arrives later is dropped
    const latest = () => live.current && asking.ticket === book.current.asked;
    wsApi
      .hubSearch(term, s, t)
      .then((r) => { const a = searchAnswered(book.current, asking.ticket); if (!live.current || !a.show) return; book.current = a.book; setSearch(r); })
      .catch((e) => { if (latest()) { setSearch(undefined); setSearchError((e as Error).message); } })
      .finally(() => { if (latest()) setBusy(undefined); });
  }, []);
  const transfers = useCallback(() => wsApi.localModelDownload().then((r) => { if (live.current) { setSet(r.set ?? null); setDownload(r.download); } }).catch(() => undefined), []);
  // shown: the catalog (no network), the starting list (asked once; the service keeps its copy), a set already running
  const started = useRef(false);
  useEffect(() => {
    if (!visible || started.current) return;
    started.current = true;
    wsApi.localCatalog().then((c) => { if (live.current) setCatalog(c); }).catch(() => undefined);
    ask('', 'downloads', 'all');
    void transfers();
  }, [visible, ask, transfers]);
  const moving = setActive(set) || downloadActive(download);
  useEffect(() => {
    if (!visible || !moving) return;
    const t = setInterval(() => void transfers(), 1000);
    return () => clearInterval(t);
  }, [visible, moving, transfers]);
  const shown = (r: Opened) => { setOpened(r); setChoice(r.assessment?.how?.choice ?? r.pick?.id ?? r.choices.find((c) => c.offered)?.id); };
  /** The panel's scrolling body, for putting the list back where it was. */
  const scroller = () => root.current?.closest('.tl-scroll') as HTMLElement | null | undefined;
  /** A repository, by name or by a Hugging Face link: opened straight away, with its three answers, judged for the card
   * picked. A row of the list remembers itself and the scroll, for Back to results. */
  const open = (target: string, fromRow?: boolean) => {
    // where Back returns: the row in the list now shown, or (a pasted link) the search box (L5)
    if (!opened) returnTo.current = openedFrom(book.current, fromRow ? target : null, scroller()?.scrollTop ?? 0);
    setBusy('open');
    setOpenError(undefined);
    setRefusal(undefined);
    setLastTarget(target);
    const first: AssessOptions = card ? { card } : {};
    setOptions(first);
    wsApi
      .hubOpen(target, first)
      .then((r) => { if (live.current) { shown(r); scroller()?.scrollTo({ top: 0 }); } })
      // a failed open forgets the row it came from (L5)
      .catch((e) => { if (live.current) { setOpenError((e as Error).message); if (!opened) returnTo.current = null; } })
      .finally(() => { if (live.current) setBusy(undefined); });
  };
  /** Back to results (2026-11-24): the list as it was, the search words, sort, filters and card kept, the scroll put back,
   * and the row that was opened focused again (the search box after a pasted link, or when the list is another one). */
  const backToResults = () => {
    goingBack.current = true;
    setOpened(undefined);
    setCompare(undefined);
    setOpenError(undefined);
    setCompareError(undefined);
    setRefusal(undefined);
    setText(asked);
    void wsApi.hubClose().catch(() => undefined);
  };
  const togglePick = (target: string) => {
    setCompareError(undefined);
    setPicked((prev) => {
      const k = target.trim().toLowerCase();
      if (prev.some((x) => x.toLowerCase() === k)) return prev.filter((x) => x.toLowerCase() !== k);
      if (prev.length >= COMPARE_MAX_TARGETS) return prev;
      return [...prev, target.trim()];
    });
  };
  const runCompare = (targets = picked, refresh = false, cardOverride?: string) => {
    if (!targets.length) return;
    setBusy('compare');
    setCompareError(undefined);
    setRefusal(undefined);
    const useCard = cardOverride !== undefined ? cardOverride : card;
    wsApi
      .hubCompare(targets, useCard ? { card: useCard } : undefined, refresh)
      .then((res) => { if (live.current) { setCompare(res); scroller()?.scrollTo({ top: 0 }); } })
      .catch((e) => { if (live.current) setCompareError((e as Error).message); })
      .finally(() => { if (live.current) setBusy(undefined); });
  };
  const openCompared = (item: CompareItemView) => {
    setCompare(undefined);
    if (item.opened) {
      setLastTarget(item.target);
      setOptions(card ? { card } : {});
      shown(item.opened);
      scroller()?.scrollTo({ top: 0 });
    } else {
      open(item.target);
    }
  };
  const setUpCompared = (item: CompareItemView) => {
    const o = item.opened, v = item.assessment;
    if (!o || !v) return;
    const chosenId = v.how?.choice ?? o.pick?.id ?? o.choices.find((c) => c.offered)?.id;
    if (!chosenId) return;
    act('setup', () => wsApi.startOneClick(launchChoice({ repo: o.repo, revision: o.sha, choice: chosenId }, v)), () => (setSettingUp(true), onSetUp?.()));
  };
  useEffect(() => {
    if (opened || !goingBack.current) return;
    goingBack.current = false;
    const to = backTo(book.current, returnTo.current);
    returnTo.current = null;
    const s = scroller();
    if (s) s.scrollTop = to.scroll;
    const target = to.focus === 'search' ? root.current?.querySelector<HTMLElement>('input[type="search"]') : root.current?.querySelector<HTMLElement>(`[data-repo="${CSS.escape(to.focus.row)}"]`);
    target?.focus({ preventScroll: true });
  }, [opened]);
  /** A selector changed (or a row chosen): asked again from the saved copy, or read again with refresh. A change of card
   * drops the window chosen for the other card (L3). */
  const reassess = (next: AssessOptions, refresh = false) => {
    if (!opened) return;
    const merged = refresh ? options : withOptions(options, next);
    setOptions(merged);
    setBusy('assess');
    setRefusal(undefined);
    // the link as pasted, so the file it named stays chosen through a selector's change (L5)
    wsApi.hubAssess(lastTarget ?? opened.repo, merged, refresh).then((r) => { if (live.current) shown({ ...r.opened, assessment: r.assessment }); }).catch((e) => { if (live.current) setRefusal((e as Error).message); }).finally(() => { if (live.current) setBusy(undefined); });
  };
  const act = (b: Busy, fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(b);
    setRefusal(undefined);
    fn().then(() => after?.()).catch((e) => { if (live.current) setRefusal((e as Error).message); }).finally(() => { if (live.current) setBusy(undefined); void transfers(); });
  };
  const ref = () => (opened && choice ? { repo: opened.repo, revision: opened.sha, choice } : undefined);
  const cards = cardsOf(hardware);
  // the card switch shows the card a fit is judged for: the one picked, else the app's choice for the model open, else the
  // card with the most room
  const roomiest = [...cards].sort((a, b) => ((b.freeBytes ?? b.totalBytes ?? 0) - (a.freeBytes ?? a.totalBytes ?? 0)))[0];
  const cardPlan = { cards, ...(card ? { cardChosen: card } : {}), card: opened?.assessment?.how?.card ?? roomiest?.name };
  const pickCard = (c: string | undefined) => { setCard(c); if (opened?.assessment) reassess({ card: c }); else if (compare) runCompare(picked, false, c ?? ''); };
  return (
    <div ref={root}>
    <HubSearchView
      sort={sort}
      task={task}
      text={text}
      onText={setText}
      cardPlan={cardPlan}
      onCard={pickCard}
      hardwareAt={hardware?.at}
      asked={asked}
      search={search}
      searchError={searchError}
      catalog={catalog}
      opened={opened}
      openError={openError}
      picked={picked}
      compareOpen={compareOpen}
      compare={compare}
      compareError={compareError}
      onTogglePick={togglePick}
      onCompareOpen={setCompareOpen}
      onClearPicked={() => { setPicked([]); setCompareError(undefined); }}
      onCompare={() => runCompare(picked, false)}
      onCompareRefresh={() => runCompare(picked, true)}
      onCompareOpenItem={openCompared}
      onCompareSetUp={setUpCompared}
      choice={choice}
      set={set}
      download={download}
      busy={busy}
      refusal={refusal}
      settingUp={settingUp}
      onSearch={(term) => ask(term, sort, task)}
      onSort={(s) => (setSort(s), ask(asked, s, task))}
      onTask={(t) => (setTask(t), ask(asked, sort, t))}
      onOpen={open}
      onRetry={lastTarget ? () => open(lastTarget) : undefined}
      onBack={backToResults}
      onChoice={(id) => { setChoice(id); if (opened?.assessment) reassess({ choice: id }); }}
      working={working}
      onWorking={setWorking}
      onOptions={(o) => { if ('card' in o) setCard(o.card); reassess(o); }}
      onRefresh={() => reassess({}, true)}
      onFindGguf={(term) => { returnTo.current = null; setOpened(undefined); setText(term); ask(term, sort, task); }}
      onDownload={() => { const r = ref(); if (r) act('get', () => wsApi.hubGet(r), () => setSettingUp(false)); }}
      onSetUp={() => { const r = ref(); if (r) act('setup', () => wsApi.startOneClick(launchChoice(r, opened?.assessment)), () => (setSettingUp(true), onSetUp?.())); }}
      onCancel={() => act('set-cancel', () => (settingUp ? wsApi.cancelOneClick() : wsApi.cancelModelSet()))}
      onToken={onToken}
    />
    </div>
  );
}

export interface HubViewProps {
  sort: HubSort;
  /** What the model is for (2026-11-24): Hugging Face's own task filter, sent with the search. */
  task?: HubTask;
  onTask?: (task: HubTask) => void;
  /** The box's words, held by the section so Back to results puts them back. */
  text?: string;
  onText?: (text: string) => void;
  /** The cards a fit can be judged for (the one-click card's own switch), and the card chosen. */
  cardPlan?: Pick<OneClickPlan, 'cards' | 'cardChosen' | 'card' | 'cardProblem'>;
  onCard?: (card: string | undefined) => void;
  /** When the hardware (each card's free memory) was read. */
  hardwareAt?: string;
  /** The term the results answer ('' before a search: the starting list). */
  asked: string;
  search?: HubSearch;
  searchError?: string;
  catalog?: CatalogReport;
  opened?: Opened;
  openError?: string;
  /** Compare (Model Intelligence slice 3, 2026-11-25): up to 3 ticked repositories or pasted Hugging Face links. */
  picked?: string[];
  compareOpen?: boolean;
  compare?: CompareResultView;
  compareError?: string;
  onTogglePick?: (target: string) => void;
  onCompareOpen?: (open: boolean) => void;
  onClearPicked?: () => void;
  onCompare?: () => void;
  onCompareRefresh?: () => void;
  onCompareOpenItem?: (item: CompareItemView) => void;
  onCompareSetUp?: (item: CompareItemView) => void;
  /** Show the working is open (2026-11-24). */
  working?: boolean;
  onWorking?: (open: boolean) => void;
  onOptions?: (options: AssessOptions) => void;
  onRefresh?: () => void;
  onFindGguf?: (term: string) => void;
  /** Open what was last asked again (after a timeout or a rate limit). */
  onRetry?: () => void;
  choice?: string;
  set?: SetView | null;
  download?: DownloadView | null;
  busy?: Busy;
  refusal?: string;
  /** The set under way is the one-press run's (Download and set up): its Cancel is the run's. */
  settingUp?: boolean;
  onSearch?: (term: string) => void;
  onSort?: (sort: HubSort) => void;
  /** fromRow: opened from a row of the list, which Back to results focuses again. */
  onOpen?: (repo: string, fromRow?: boolean) => void;
  onBack?: () => void;
  onChoice?: (id: string) => void;
  onDownload?: () => void;
  onSetUp?: () => void;
  onCancel?: () => void;
  /** Where the Hugging Face token is set (Advanced › Models): one quiet link, for gated models (2026-11-25). */
  onToken?: () => void;
}

/** The place as drawn (tests render it directly). */
export function HubSearchView(p: HubViewProps) {
  return (
    <section className="oc hf" aria-label="Find a model on Hugging Face">
      <div className="oc-head">
        <span className="oc-icon" aria-hidden>
          <Search size={18} />
        </span>
        <div className="oc-head-text">
          <h3 className="oc-title">Find a model on Hugging Face</h3>
          <p className="oc-lead">Paste a model's link, or search Hugging Face's public library. Lattice Aspect says whether it can run here, how, and how well, and lists the GGUF files its program runs.</p>
        </div>
      </div>
      {p.opened || p.compare ? (
        // the model's page or side-by-side compare in place of the list: Back to results always at its top
        <div className="hf-backbar">
          <button type="button" className="btn sm hf-back" onClick={p.onBack}>
            <ArrowLeft size={13} aria-hidden /> Back to results
          </button>
          <span className="faint tiny">{p.asked ? `Your search for "${p.asked}" stays as it was.` : 'The list stays as it was.'}</span>
        </div>
      ) : (
        <>
          <SearchForm {...p} />
          <TaskFilter {...p} />
        </>
      )}
      <CardBar {...p} />
      {p.openError ? (
        <p className="sy-bad tiny hf-open-error" role="alert">
          <span>{`It could not be opened: ${p.openError}`}</span>
          {p.onRetry ? (
            <button type="button" className="btn sm" onClick={p.onRetry}>
              Try again
            </button>
          ) : null}
        </p>
      ) : null}
      {p.compareError ? (
        <p className="sy-bad tiny hf-open-error" role="alert">
          <span>{`Could not compare: ${p.compareError}`}</span>
        </p>
      ) : null}
      {p.busy === 'open' ? <p className="faint tiny hf-loading" role="status">{LOADING_WORDS}</p> : null}
      {p.busy === 'compare' ? <p className="faint tiny hf-loading" role="status">Comparing models on this PC… (up to 20 seconds)</p> : null}
      {!p.opened && !p.compare && ((p.picked?.length ?? 0) > 0 || p.compareOpen) ? <CompareBar {...p} /> : null}
      {p.opened ? (
        <OpenedView {...p} opened={p.opened} />
      ) : p.compare ? (
        <CompareView
          result={p.compare}
          busy={!!p.busy}
          running={setActive(p.set ?? null) || downloadActive(p.download ?? null)}
          refusal={p.refusal}
          onOpen={p.onCompareOpenItem}
          onSetUp={p.onCompareSetUp}
          onRefresh={p.onCompareRefresh}
        />
      ) : (
        <Results {...p} />
      )}
      {p.onToken ? (
        <p className="faint tiny hf-token-link">
          {'A gated model needs your Hugging Face token: '}
          <button type="button" className="ide-link" onClick={p.onToken}>set it under Advanced › Models</button>.
        </p>
      ) : null}
    </section>
  );
}

/** The card switch's words in Find a model. */
const CARD_WORDS = {
  label: 'The card fits are judged for',
  chosen: 'You chose this card: every model you open is judged for it alone.',
  auto: 'Chosen for you: each model you open is judged for the card with the most room for it.',
};

/** The card every fit is judged for (2026-11-24, the owner: "we also need to be able to select what card is being measured
 * when searching on Hugging Face"): the one-click card's own switch on a PC with more than one card, one line naming the card
 * on a PC with one. */
function CardBar(p: HubViewProps) {
  const plan = p.cardPlan;
  if (!plan?.cards.length) return null;
  const read = p.hardwareAt ? `, its free memory as read ${relTime(p.hardwareAt)}` : '';
  if (plan.cards.length < 2) return <p className="faint tiny hf-cardline">{`Judged for your ${plan.cards[0]!.name}${read}.`}</p>;
  return (
    <div className="hf-cards" aria-label="The card fits are judged for">
      <CardChoice plan={plan} onCard={p.onCard} words={CARD_WORDS} />
      {p.opened?.assessment?.how?.card ? <p className="faint tiny hf-cardline">{`This page is judged for your ${p.opened.assessment.how.card}${read}.`}</p> : null}
    </div>
  );
}

/** What the model is for (2026-11-24, the owner: "We also need filters for the type of model the user is looking for"):
 * Hugging Face's own task filter, only the kinds this app's model server runs; the others are named as not runnable here
 * yet and are never sent. */
function TaskFilter(p: HubViewProps) {
  const task = p.task ?? 'all';
  return (
    <div className="hf-bar hf-tasks">
      <div className="seg small" role="group" aria-label="What the model is for">
        {HUB_TASK_LIST.map((t) => (
          <button key={t.id} type="button" aria-pressed={task === t.id} title={t.title} onClick={() => p.onTask?.(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <span className="faint tiny" title={HUB_NOT_RUNNABLE.map((n) => n.why).join(' ')}>{`Not run by this place: ${HUB_NOT_RUNNABLE.map((n) => n.label.toLowerCase()).join(', ')} (picture and video models run in Image and video).`}</span>
    </div>
  );
}

/** The box: a Hugging Face link or owner/name opens the model on Enter (2026-11-24, "Can it run here?"); anything else searches. */
function SearchForm(p: HubViewProps) {
  const [own, setOwn] = useState(p.asked);
  const text = p.text ?? own;
  const setText = p.onText ?? setOwn;
  const target = looksLikeTarget(text);
  const problem = target ? undefined : termProblem(text);
  return (
    <>
      <form className="hf-form" role="search" aria-label="Search Hugging Face" onSubmit={(e) => (e.preventDefault(), target ? p.onOpen?.(text.trim()) : !problem ? p.onSearch?.(text.trim()) : undefined)}>
        <input className="input hf-input" type="search" value={text} maxLength={400} spellCheck={false} placeholder="Paste a Hugging Face link, or search by name" aria-label="A Hugging Face link, or a model's name to search for" onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="btn primary" disabled={!!problem || p.busy === 'search' || p.busy === 'open'}>
          {p.busy === 'search' ? 'Searching…' : p.busy === 'open' ? 'Opening…' : target ? 'Open' : 'Search'}
        </button>
      </form>
      {problem ? <p className="sy-warn tiny">{problem}</p> : !text.trim() && !p.opened ? <p className="faint tiny hf-empty">{EMPTY_WORDS}</p> : null}
      <div className="hf-bar">
        <div className="seg small" role="group" aria-label="Sort the results">
          <button type="button" aria-pressed={p.sort === 'downloads'} onClick={() => p.onSort?.('downloads')}>
            Most downloaded
          </button>
          <button type="button" aria-pressed={p.sort === 'updated'} onClick={() => p.onSort?.('updated')}>
            Recently updated
          </button>
        </div>
        <span className="faint tiny">{HUB_PRIVACY_WORDS}</span>
        {p.onCompareOpen && !p.compareOpen && !(p.picked?.length) ? (
          <button type="button" className="ide-link tiny" onClick={() => p.onCompareOpen?.(true)}>
            Compare models
          </button>
        ) : null}
      </div>
    </>
  );
}

/** The compare bar (Model Intelligence slice 3, 2026-11-25): up to 3 ticked results or pasted Hugging Face links. */
function CompareBar(p: HubViewProps) {
  const [link, setLink] = useState('');
  const [linkErr, setLinkErr] = useState<string>();
  const picked = p.picked ?? [];
  const full = picked.length >= COMPARE_MAX_TARGETS;
  const addLink = () => {
    const trimmed = link.trim();
    if (!trimmed) return;
    const parsed = targetOf(trimmed);
    if ('problem' in parsed) { setLinkErr(parsed.problem); return; }
    if (picked.some((x) => x.toLowerCase() === trimmed.toLowerCase())) { setLinkErr('Already in the compare list.'); return; }
    setLinkErr(undefined);
    setLink('');
    p.onTogglePick?.(trimmed);
  };
  return (
    <div className="mc-bar" role="region" aria-label="Models selected to compare">
      <div className="mc-bar-row">
        <span className="tiny"><b>{`Compare (${picked.length}/${COMPARE_MAX_TARGETS})`}</b></span>
        <div className="mc-chips">
          {picked.length ? picked.map((t) => (
            <span key={t} className="mc-chip tiny">
              <span title={t}>{t.includes('/') ? t.slice(t.lastIndexOf('/') + 1) : t}</span>
              <button type="button" className="mc-chip-x" aria-label={`Remove ${t} from compare`} onClick={() => p.onTogglePick?.(t)}>×</button>
            </span>
          )) : <span className="faint tiny">Tick 2 or 3 models below, or paste Hugging Face links.</span>}
        </div>
        <div className="mc-bar-acts">
          <button type="button" className="btn sm primary" disabled={picked.length < 2 || !!p.busy} title={picked.length < 2 ? 'Select 2 or 3 models to compare' : undefined} onClick={p.onCompare}>
            {p.busy === 'compare' ? 'Comparing…' : `Compare (${picked.length})`}
          </button>
          <button type="button" className="ide-link tiny" onClick={() => { p.onClearPicked?.(); p.onCompareOpen?.(false); }}>
            Clear
          </button>
        </div>
      </div>
      {!full ? (
        <form className="mc-add" onSubmit={(e) => (e.preventDefault(), addLink())}>
          <input className="input" type="text" value={link} maxLength={400} spellCheck={false} placeholder="Or paste a Hugging Face link or owner/name to add…" aria-label="Add a Hugging Face link to compare" onChange={(e) => (setLink(e.target.value), setLinkErr(undefined))} />
          <button type="submit" className="btn sm" disabled={!link.trim() || !!p.busy}>Add</button>
        </form>
      ) : null}
      {linkErr ? <p className="sy-warn tiny">{linkErr}</p> : null}
    </div>
  );
}

/** The results, or before a search the catalog's own models and the most downloaded GGUF repositories. */
function Results(p: HubViewProps) {
  const s = p.search;
  const picked = p.picked ?? [];
  const isPicked = (repo: string) => picked.some((x) => x.toLowerCase() === repo.toLowerCase());
  const full = picked.length >= COMPARE_MAX_TARGETS;
  // the catalog's own chat models before a search, unless the filter asks for models that read pictures
  const fromCatalog = !p.asked && (p.task ?? 'all') !== 'vision' ? (p.catalog?.catalog.models ?? []).filter((m) => m.kind === 'text' && m.source.kind === 'huggingface') : [];
  // each list's items share one gliding highlight, over the compare box and the row alike (UI package 3)
  const catalogGlide = useGlideRef({ rows: '.hf-item', className: 'g-row' });
  const resultsGlide = useGlideRef({ rows: '.hf-item', className: 'g-row' });
  return (
    <div className="hf-results">
      {fromCatalog.length ? (
        <>
          <h4 className="hf-cap">In Lattice Aspect's catalog</h4>
          <ul className="hf-list" aria-label="The catalog's models" ref={catalogGlide}>
            {fromCatalog.map((m) => {
              const repo = m.source.kind === 'huggingface' ? m.source.repo : '';
              const checked = !!repo && isPicked(repo);
              return (
                <li key={m.id} className="hf-item">
                  {p.onTogglePick && repo ? (
                    <label className="hf-cmp-pick" title={checked ? 'Remove from compare' : full ? `Compare holds up to ${COMPARE_MAX_TARGETS} models` : 'Select to compare'}>
                      <input type="checkbox" checked={checked} disabled={!!p.busy || (!checked && full)} aria-label={`Select ${m.name} to compare`} onChange={() => p.onTogglePick?.(repo)} />
                    </label>
                  ) : null}
                  <button type="button" className="hf-row" disabled={!!p.busy} aria-label={`Open ${m.name}`} data-repo={repo || undefined} onClick={() => repo && p.onOpen?.(repo, true)}>
                    <span className="hf-name">
                      <b>{m.name}</b>
                      <span className="hf-by">{repo}</span>
                    </span>
                    <span className="hf-meta">{[m.contextTokens ? `up to ${tokens(m.contextTokens)} tokens` : '', m.licence ? `licence ${m.licence}` : ''].filter(Boolean).join(' · ')}</span>
                    <span className="hf-tag">measured by Lattice Aspect</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      <h4 className="hf-cap">{!p.asked ? (p.sort === 'updated' ? 'Recently updated on Hugging Face' : 'Most downloaded on Hugging Face') : s ? `${s.results.length} ${s.results.length === 1 ? 'repository' : 'repositories'} for "${p.asked}"` : `Searching for "${p.asked}"`}</h4>
      {p.searchError ? (
        <p className="sy-bad tiny" role="alert">
          {`Hugging Face could not be searched: ${p.searchError}`}
        </p>
      ) : !s ? (
        <p className="faint tiny" role="status">
          Asking Hugging Face…
        </p>
      ) : s.results.length ? (
        <ul className="hf-list" aria-label="Results from Hugging Face" ref={resultsGlide}>
          {s.results.map((r) => {
            const checked = isPicked(r.repo);
            return (
              <li key={r.repo} className="hf-item">
                {p.onTogglePick ? (
                  <label className="hf-cmp-pick" title={checked ? 'Remove from compare' : full ? `Compare holds up to ${COMPARE_MAX_TARGETS} models` : 'Select to compare'}>
                    <input type="checkbox" checked={checked} disabled={!!p.busy || (!checked && full)} aria-label={`Select ${r.repo} to compare`} onChange={() => p.onTogglePick?.(r.repo)} />
                  </label>
                ) : null}
                <RepoRow r={r} disabled={!!p.busy} onOpen={p.onOpen} />
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="faint tiny">{p.asked ? `Nothing found for "${p.asked}". Try a shorter word, such as a model's family: qwen, gemma, llama, mistral.` : 'Hugging Face listed no GGUF repositories.'}</p>
      )}
      {s && (s.left || s.skipped) ? <p className="faint tiny">{[s.left ? `${s.left} image, video, speech or embedding ${s.left === 1 ? 'repository was' : 'repositories were'} left out: Lattice Aspect sets up language models here.` : '', s.skipped ? `${s.skipped} ${s.skipped === 1 ? 'entry' : 'entries'} of the answer did not have a repository's shape.` : ''].filter(Boolean).join(' ')}</p> : null}
      {s?.results.length ? <p className="faint tiny">Downloads and likes are Hugging Face's own figures, as it reports them.</p> : null}
      {s?.paused ? <p className="tiny ma-caution-text">Lattice Aspect is paused: this is the list read earlier, and nothing was sent to Hugging Face.</p> : null}
    </div>
  );
}

function RepoRow({ r, disabled, onOpen }: { r: HubRepo; disabled?: boolean; onOpen?: (repo: string, fromRow?: boolean) => void }) {
  const name = r.repo.slice(r.repo.indexOf('/') + 1);
  const meta = [r.parameters ? `${paramsShort(r.parameters)} parameters` : '', r.contextTokens ? `up to ${tokens(r.contextTokens)} tokens` : '', r.licence ? `licence ${r.licence}` : 'licence not stated'].filter(Boolean).join(' · ');
  const nums = [r.downloads !== null ? `${compact.format(r.downloads)} downloads` : '', r.likes !== null ? `${compact.format(r.likes)} likes` : '', r.updatedAt ? `updated ${relTime(r.updatedAt)}` : ''].filter(Boolean).join(' · ');
  return (
    <button type="button" className="hf-row" disabled={disabled} aria-label={`Open ${r.repo}`} title={r.repo} data-repo={r.repo} onClick={() => onOpen?.(r.repo, true)}>
      <span className="hf-name">
        <b>{name}</b>
        <span className="hf-by">{`by ${r.author}`}</span>
      </span>
      <span className="hf-meta">{meta}</span>
      <span className="hf-nums">{nums}</span>
      {r.gated ? <span className="hf-gated">needs a Hugging Face sign-in</span> : r.catalog ? <span className="hf-tag">in the catalog</span> : null}
    </button>
  );
}

const maxFrom: Record<NonNullable<HubOpen['max']>['from'], string> = { header: 'read from its file', repository: 'as Hugging Face states it', catalog: 'from the catalog' };

/** An opened result: its line, the licence and the repository's page, the pick and why, each choice on this PC, and for the
 * choice picked its files, where they go, the space, Download and Download and set up. */
function OpenedView(p: HubViewProps & { opened: Opened }) {
  const o = p.opened;
  const name = useId();
  const chosen = o.choices.find((c) => c.id === p.choice && c.offered);
  const running = setActive(p.set) || downloadActive(p.download);
  const mine = p.set && p.set.repo === o.repo ? p.set : null;
  const total = chosen?.totalBytes ?? 0;
  const free = o.target?.freeBytes ?? null;
  // already on this PC (2026-11-23): nothing is downloaded, so no space is needed and Download is not offered
  const here = chosen?.here;
  const short = !!chosen && !here && free !== null && total + 1024 ** 3 > free;
  const launch = o.assessment?.launch && chosen && o.assessment.launch.choice === chosen.id ? o.assessment.launch : null;
  return (
    <div className="hf-opened" aria-label={`${o.repo} on Hugging Face`}>
      <div className="hf-repo">
        <h4 className="hf-repo-name">{o.name}</h4>
        <p className="tiny">
          {`by ${o.author} · licence ${o.licence ?? 'not stated'} · `}
          <a href={o.page} target="_blank" rel="noreferrer" className="hf-page">
            its page on Hugging Face <ExternalLink size={11} aria-hidden />
          </a>
        </p>
        {o.stated?.parameters || o.max ? <p className="faint tiny">{[o.stated?.parameters ? `${paramsShort(o.stated.parameters)} parameters, as Hugging Face states it` : '', o.max ? `the model keeps at most ${tokens(o.max.tokens)} tokens in mind (${maxFrom[o.max.from]})` : ''].filter(Boolean).join('; ')}.</p> : null}
      </div>
      {o.assessment ? <ModelVerdict view={o.assessment} working={!!p.working} busy={p.busy === 'assess'} onWorking={p.onWorking} onOptions={p.onOptions} onFindGguf={p.onFindGguf} onRefresh={p.onRefresh} /> : null}
      {o.gated ? (
        <p className="sy-warn tiny" role="status">
          {o.termsNotAccepted
            ? TERMS_NOT_ACCEPTED_WHY
            : o.choices.some((c) => c.offered)
              ? 'This repository is gated: your saved Hugging Face token will be sent to huggingface.co only. Make sure you have accepted its terms on Hugging Face.'
              : 'This repository is gated: accept its terms on Hugging Face and connect a read-only Hugging Face token under Local models › Models.'}
        </p>
      ) : null}
      {o.problem ? <p className="sy-warn tiny">{o.problem}</p> : null}
      {/* with the three answers above, the pick's reason is theirs (How it would run); an older service's answer keeps it */}
      {o.assessment ? null : o.pick ? <p className="hf-why">{o.pick.why}</p> : o.noPick && !o.gated ? <p className="faint tiny hf-why-none">{o.noPick}</p> : null}
      {chosen ? (
        <div className="hf-get" role="group" aria-label={`Download ${chosen.label}`}>
          {/* with the three answers above, this box keeps only what they do not say: the file, its size, where it goes, the
              licence and the two buttons (an older service's answer keeps its own lines) */}
          <p className="hf-get-head">
            <b>{chosen.label}</b>
            <span className="hf-size">{chosen.totalBytes !== null ? sizeText(chosen.totalBytes) : 'size unknown'}</span>
            {o.assessment ? null : <span className={chosen.window !== null && !chosen.short ? 'hf-fits' : 'faint'}>{chosen.says}</span>}
          </p>
          {o.assessment ? null : <p className="tiny">{chosen.basedOn}</p>}
          {chosen.sameName ? <p className="sy-warn tiny">{chosen.sameName}</p> : null}
          {o.assessment ? null : <p className="tiny">{chosen.measured ? `Measured on this card: ${chosen.measured}.` : `Speed: ${NOT_MEASURED}, so no figure is given.`}</p>}
          <ul className="lp-files tiny" aria-label="Files it downloads">
            {chosen.files.map((f) => (
              <li key={f.path}>
                <span className="sy-path">{f.path}</span>
                {f.bytes !== null ? ` · ${sizeText(f.bytes)}` : ''}
              </li>
            ))}
          </ul>
          {here ? (
            <p className="tiny sy-ok">
              {'Already on this PC: '}
              <span className="sy-path">{here}</span>
              {'. Set it up starts it without downloading anything.'}
            </p>
          ) : o.target ? (
            <p className={`tiny${short ? ' sy-warn' : ''}`}>
              {`Into `}
              <span className="sy-path">{o.target.folder}</span>
              {`${o.target.inLibrary ? '' : ' (made on the press and added to the model library)'}: it needs ${sizeText(total)}${free !== null ? `, and ${o.target.drive} has ${sizeText(free)} free` : `; ${o.target.drive}'s free space could not be read, so the download checks it`}${short ? ', not enough with 1 GiB kept spare' : ''}.`}
            </p>
          ) : null}
          <p className="tiny hf-licence">
            {`Licence: ${o.licence ?? 'not stated by Hugging Face'}. Read it on `}
            <a href={o.page} target="_blank" rel="noreferrer">
              the repository's page
            </a>
            {' before you use the model.'}
          </p>
          {/* what the press runs, said before it (M3): the file, window and card it is handed, and what it does not take */}
          {launch ? (
            <div className="hf-launch tiny" aria-label="What Download and set up runs">
              <p>{here ? launch.says.replace(/Download and set up/g, 'Set it up') : launch.says}</p>
              {launch.notes.map((n) => <p key={n} className="ma-caution-text">{n}</p>)}
            </div>
          ) : null}
          <div className="oc-acts">
            <button type="button" className="btn primary oc-go" disabled={(running && !here) || short || !!p.busy || !!launch?.needsChoice || !!launch?.blocked} title={launch?.needsChoice || launch?.blocked ? launch.says : undefined} onClick={p.onSetUp}>
              {p.busy === 'setup' ? 'Starting…' : here ? 'Set it up' : 'Download and set up'}
            </button>
            {here ? null : (
              <button type="button" className="btn" disabled={running || short || !!p.busy} onClick={p.onDownload}>
                {p.busy === 'get' ? 'Starting…' : 'Download'}
              </button>
            )}
          </div>
          <p className="faint tiny">{launch ? (here ? 'Set it up then goes on to Start and Add it to my team, on the Recommended tab.' : `Download fetches only the model's own ${chosen.files.length === 1 ? 'file' : 'files'}, each checked against the SHA-256 in Hugging Face's file list; Download and set up then goes on to Start and Add it to my team, on the Recommended tab.`) : here ? 'Set it up goes on to the program that runs it, how it runs at the longest window that fits, Start, and Add it to my team, on the Recommended tab.' : `Download fetches only the model's own ${chosen.files.length === 1 ? 'file' : 'files'}, each checked against the SHA-256 in Hugging Face's file list. Download and set up goes on to the program that runs it, how it runs at the longest window that fits, Start, and Add it to my team, on the Recommended tab.`}</p>
          {p.refusal ? (
            <p className="sy-bad tiny" role="alert">
              {p.refusal}
            </p>
          ) : null}
          {mine ? <SetProgress set={mine} download={p.download ?? null} busy={p.busy} onCancel={p.onCancel} /> : null}
          {running && !mine ? <p className="faint tiny">Another download is running; Download can start once it ends.</p> : null}
        </div>
      ) : p.refusal ? (
        <p className="sy-bad tiny" role="alert">
          {p.refusal}
        </p>
      ) : null}
      {!chosen && mine ? <SetProgress set={mine} download={p.download ?? null} busy={p.busy} onCancel={p.onCancel} /> : null}
      {o.choices.length ? (
        <>
          <h4 className="hf-cap">{`Its files: ${o.choices.length} ${o.choices.length === 1 ? 'choice' : 'choices'}, smallest first`}</h4>
          <div className="hf-choices" role="radiogroup" aria-label="Choices">
            {o.choices.map((c) => (
              <ChoiceRow key={c.id} c={c} name={name} picked={o.pick?.id === c.id} checked={p.choice === c.id} disabled={!c.offered || running} onChoice={p.onChoice} />
            ))}
          </div>
        </>
      ) : null}
      {o.header && !o.header.read && o.header.problem ? <p className="faint tiny">{`The layer facts could not be read from ${o.header.file}: ${o.header.problem.replace(/\.$/, '')}.`}</p> : null}
      {o.projectors ? <p className="faint tiny">{`It also holds ${o.projectors === 1 ? 'a vision projector' : `${o.projectors} vision projectors`} (for picture input), which this place does not download: Advanced › Models › From Hugging Face does.`}</p> : null}
      {o.notes.map((n) => (
        <p key={n} className="faint tiny">
          {n}
        </p>
      ))}
    </div>
  );
}

/** A row's few words (the card is named in the pick and in the chosen file's box): the longest window it keeps and how that
 * is known, or why none is. */
export function rowWords(c: HubOpenChoice): string {
  if (!c.offered) return `Not offered: ${c.why}`;
  // the estimator's "Tight, may spill": only a tight window fits this choice, so none is picked for the person
  if (c.window === null && /tight, may spill/i.test(c.says)) return `${TIGHT_LABEL}: only a tight window fits, so none is chosen for you`;
  if (c.window !== null) return `${tokens(c.window)} tokens of conversation · ${c.short ? 'short · ' : ''}${c.how}`;
  if (!c.weightsFit) return c.card ? 'Too large for the card' : c.says;
  return /not known/.test(c.says) ? 'How long a window fits is not known' : 'No window of 32,768 tokens or more fits (a shorter window may still fit)';
}

/** One choice as a compact row: its radio, its label (and the pick's mark), its size, and whether and how it fits. */
function ChoiceRow({ c, name, picked, checked, disabled, onChoice }: { c: HubOpenChoice; name: string; picked: boolean; checked: boolean; disabled: boolean; onChoice?: (id: string) => void }) {
  const long = c.offered && c.window !== null && !c.short;
  return (
    <label className={`hf-choice${checked ? ' hf-choice-on' : ''}${c.offered ? '' : ' hf-choice-off'}`} title={c.offered ? `${c.says}. ${c.basedOn}` : c.why}>
      <input type="radio" name={name} value={c.id} checked={checked} disabled={disabled} onChange={() => onChoice?.(c.id)} />
      <span className="hf-choice-name">
        <b>{c.label}</b>
        {c.parts ? <span className="hf-by">{`in ${c.parts.expected} files`}</span> : null}
        {picked ? <span className="hf-tag">Lattice Aspect's pick</span> : null}
        {c.catalog ? <span className="hf-tag">in the catalog</span> : null}
        {c.here ? <span className="hf-tag" title={c.here}>on this PC</span> : null}
      </span>
      <span className="hf-size">{c.totalBytes !== null ? sizeText(c.totalBytes) : 'size unknown'}</span>
      <span className={long ? 'hf-fits' : c.offered && c.window !== null ? 'hf-short' : 'faint'}>{rowWords(c)}</span>
    </label>
  );
}
