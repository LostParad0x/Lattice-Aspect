import { useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Backend, ManagedSession, RuntimeCatalog, RuntimeModel } from '@shared/unified';
import { effortLabel, modelLabel } from '@shared/models';
import { defaultEffortTaken } from '@shared/cli-defaults';
import { localRuntimeOf, localRuntimeOfModel } from '@shared/local-runtimes';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { dock } from '../workspaces/dock';
import { boundedRead } from './bounded-read';
import { availableCockpitModels, hasOpenCodeHistory } from './ModelControls';
import { managedApi, sessionQuery, useAccountRouteEpoch } from './managed-api';

/**
 * The model and reasoning level of an agent, changed where one talks to it (the owner, 2026-12-23): one button in the message box that
 * says both and opens a menu to pick either. While the agent replies the pick waits for its next reply, and the button says
 * so. What the menu offers is the runtime's own list, as the New agent panel reads it; nothing here changes a permission.
 */

export const MODEL_MENU = 'Model and reasoning';
type Choice = { model: string; effort?: string; /** The local server the model runs on, when the pick changes it. */ localEndpoint?: string };
type Tuned = Pick<ManagedSession, 'provider' | 'nextModel'> & { config: Pick<ManagedSession['config'], 'model' | 'effort' | 'localRuntime' | 'localEndpoint'> };
/** fixed: OpenCode keeps a conversation that has begun on its kind of model, so another one needs a new agent. */
export interface ModelOffer { models: RuntimeModel[]; defaults?: RuntimeCatalog['defaults']; unavailable?: string; fixed?: true }

/** What its next reply runs with: the choice that waits for it, else its settings. */
export const nextChoice = (s: Tuned): Choice => s.nextModel ?? { model: s.config.model, ...(s.config.effort ? { effort: s.config.effort } : {}) };
const plainLabel = (m: Pick<RuntimeModel, 'label'>) => m.label.replace(/ \((?:default|current)\)$/, '');
/** A model's name: the runtime's own label once its list was read, until then its id without the route in front of it. */
export const nameOfModel = (id: string, offer?: ModelOffer): string => {
  const m = offer?.models.find((x) => x.id === id);
  if (m) return plainLabel(m);
  const bare = id.replace(/^(?:strata:|hermes:|lattice-local-[^/]+\/)/, ''), known = modelLabel(bare);
  return known === bare && /^(?:gemini|grok)-[\w.-]+$/.test(bare) ? bare.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : known;
};
/** "Opus 5.5 · High": the level only when one is set, since the model's own default has no name of its own. */
export const tuningWords = (c: Choice, offer?: ModelOffer): string => [nameOfModel(c.model, offer), c.effort ? effortLabel(c.effort) : ''].filter(Boolean).join(' · ');

/** The models an agent can change to: a Local agent stays on the runtime it was made with, as the service requires. */
export function offered(s: Tuned, catalog: Pick<RuntimeCatalog, 'models' | 'defaults' | 'unavailable'>, cockpit: Array<{ id: string; label: string }> = [], begun = false): ModelOffer {
  // as its settings offer them: once begun, a local model stays the one it is and another provider's never turns local
  const local = (id: string) => id.startsWith('lattice-local-'), fixed = s.provider === 'opencode' && begun;
  const rows = fixed ? catalog.models.filter((m) => (local(s.config.model) ? m.id === s.config.model : !local(m.id))) : s.provider === 'opencode' ? cockpit.map((c) => ({ ...(catalog.models.find((m) => m.id === c.id) ?? { efforts: [], images: false }), id: c.id, label: c.label }))
    : s.provider === 'local' ? catalog.models.filter((m) => (localRuntimeOfModel(m.id) ?? localRuntimeOf(s.config)) === localRuntimeOf(s.config)) : catalog.models;
  return { models: rows, ...(catalog.defaults ? { defaults: catalog.defaults } : {}), ...(catalog.unavailable ? { unavailable: catalog.unavailable } : {}), ...(fixed ? { fixed } : {}) };
}

/** The menu: the reasoning levels first, the models behind one row, and the rest of the settings last. */
export function modelEntries(s: Tuned, offer: ModelOffer | undefined, problem: string | undefined, act: { choose: (c: Choice) => void; settings: () => void; newAgent?: () => void }): MenuEntry[] {
  const now = nextChoice(s), entry = offer?.models.find((m) => m.id === now.model);
  const levels = entry?.efforts ?? (now.effort ? [now.effort] : []), own = defaultEffortTaken(offer?.defaults, entry, now.model);
  const pick = (c: Choice) => () => { if (c.model !== now.model || c.effort !== now.effort || c.localEndpoint !== now.localEndpoint) act.choose(c); };
  // the server a local model runs on goes with the pick, unless it is already on one that has it
  const at = now.localEndpoint ?? s.config.localEndpoint;
  const server = (m: RuntimeModel): Pick<Choice, 'localEndpoint'> => (!m.endpoints?.length || (at !== undefined && m.endpoints.includes(at)) ? (now.localEndpoint ? { localEndpoint: now.localEndpoint } : {}) : { localEndpoint: m.endpoints[0]! });
  const waiting: MenuEntry[] = offer ? [] : [{ id: 'wait', label: problem ?? 'Loading models…', disabled: true }];
  const models = offer?.models ?? [];
  return [
    { heading: 'Reasoning' },
    { id: 'effort-default', label: 'Default', ...(own ? { hint: effortLabel(own) } : {}), checked: !now.effort, onSelect: pick({ ...now, effort: undefined }) },
    ...levels.map((e): MenuEntry => ({ id: `effort-${e}`, label: effortLabel(e), ...(entry?.effortNotes?.[e] ? { title: entry.effortNotes[e] } : {}), checked: now.effort === e, onSelect: pick({ ...now, effort: e }) })),
    { heading: 'Model' },
    ...(offer?.unavailable && !models.length ? [{ id: 'unavailable', label: offer.unavailable, disabled: true }] : waiting),
    ...(offer && !entry ? [{ id: 'model-now', label: nameOfModel(now.model), checked: true }] : []),
    // a level the new model has too comes along; one it does not have gives way to its default
    ...models.map((m): MenuEntry => ({ id: `model-${m.id}`, label: plainLabel(m), checked: m.id === now.model, onSelect: m.id === now.model ? () => undefined : pick({ model: m.id, ...(now.effort && m.efforts.includes(now.effort) ? { effort: now.effort } : {}), ...server(m) }) })),
    ...(offer?.fixed && act.newAgent ? [{ id: 'new-agent', label: 'Another model needs a new agent…', onSelect: act.newAgent }] : []),
    'separator',
    { id: 'settings', label: 'All settings…', onSelect: act.settings },
  ];
}

const kept = new Map<string, Promise<{ catalog: RuntimeCatalog; cockpit: Array<{ id: string; label: string }> }>>();
/** The runtime's list, read once a page for each account it runs on; one that failed is read again. */
function readOffer(provider: Backend, epoch: number) {
  const key = `${provider}:${epoch}`;
  // a local server's models come and go with it, so its list is read each time (the service keeps its own short cache)
  if (kept.has(key) && provider !== 'local' && provider !== 'opencode') return kept.get(key)!;
  const read = (async () => {
    const [catalog, servers] = await Promise.all([boundedRead(managedApi.catalog(provider, false), 'The model list took too long. Try again.'), provider === 'opencode' ? managedApi.localEndpoints().then((r) => r.endpoints) : undefined]);
    return { catalog, cockpit: servers ? availableCockpitModels(servers, catalog.models) : [] };
  })();
  kept.set(key, read);
  void read.catch(() => { if (kept.get(key) === read) kept.delete(key); });
  return read;
}

export function ModelPicker({ session: s, locked, onIssue, onChanged }: { session: ManagedSession; /** Why it cannot change now, said on the button. */ locked?: string; onIssue: (message: string) => void; onChanged?: () => void }) {
  const epoch = useAccountRouteEpoch(), latest = useRef(s);
  latest.current = s;
  const [list, setList] = useState<ModelOffer>();
  const now = nextChoice(s), words = tuningWords(now, list), waits = !!s.nextModel;
  const read = () => readOffer(s.provider, epoch).then((r) => { const offer = offered(latest.current, r.catalog, r.cockpit, hasOpenCodeHistory(latest.current, [])); setList(offer); return offer; });
  const open = (el: HTMLElement) => {
    const act = {
      choose: (c: Choice) => { onIssue(''); void managedApi.chooseModel(s.id, c).then(() => { sessionQuery(s.id).refresh(); onChanged?.(); }, (e: Error) => onIssue(e.message)); },
      settings: () => dock.open('managed-context', { sessionId: s.id }),
      newAgent: () => dock.open('new-managed', { provider: s.provider, projectId: s.projectId ?? '' }, { another: true }),
    };
    const show = (offer?: ModelOffer, problem?: string) => openMenuAt(el, modelEntries(latest.current, offer, problem, act), MODEL_MENU);
    let shown = false;
    // the menu fills in place once the list arrives, and stays closed when the person closed it meanwhile
    const still = () => !shown || !!el.ownerDocument.querySelector(`.sw-menu[aria-label="${MODEL_MENU}"]`);
    void read().then((offer) => { if (still()) show(offer); shown = true; }, (e: Error) => { if (still()) show(undefined, e.message); shown = true; });
    // a list already read answers before the next frame, so only one that is not shows the wait
    el.ownerDocument.defaultView?.setTimeout(() => { if (!shown) { show(); shown = true; } }, 60);
  };
  return <button type="button" className={`tp-tuning${waits ? ' is-next' : ''}`} disabled={!!locked} aria-haspopup="menu" aria-label={`${MODEL_MENU}: ${words}${waits ? ', from its next reply' : ''}`}
    title={locked ?? (waits ? `${words}, from its next reply` : 'Change the model or reasoning level')} onPointerEnter={() => { void read().catch(() => undefined); }} onClick={(e) => open(e.currentTarget)}>
    <span className="tp-tuning-words">{words}</span>{waits ? <span className="tp-tuning-next">next reply</span> : null}<ChevronDown size={12} aria-hidden />
  </button>;
}
