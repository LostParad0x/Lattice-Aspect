import { boundedRead } from './bounded-read';
import { useEffect, useRef, useState } from 'react';
import type { Backend, ManagedAction, ManagedSession, RuntimeCatalog } from '@shared/unified';
import type { Approvals } from '@shared/access';
import { effortChoice } from '@shared/unified';
import { defaultEffortChoice, modelChoice, startingModel } from '@shared/cli-defaults';
import { managedApi, useAccountRouteEpoch } from './managed-api';
import { AccountRouteCard } from './AccountRoute';
import { useLocalServers } from './LocalServer';

type CockpitEndpoint = { id: string; label: string; models?: Array<{ id: string; loaded: boolean }> };
export type CockpitModelOption = { id: string; label: string };

/** A Cockpit option is the exact, app-owned local route the managed service admits for OpenCode. */
export const cockpitModelOptions = (servers: readonly CockpitEndpoint[] | undefined): CockpitModelOption[] => (servers ?? []).flatMap(server => (server.models ?? []).map(item => ({ id: `lattice-local-${server.id}/${item.id}`, label: `${server.label} · ${item.id}${item.loaded ? ' · loaded' : ''}` })));
/** Use the same intersection for the picker and Start. A listed endpoint alone cannot authorize an OpenCode route. */
export const availableCockpitModels = (servers: readonly CockpitEndpoint[] | undefined, allowed: readonly { id: string }[] | undefined) => {
  const ids = new Set(allowed?.map(m => m.id));
  return cockpitModelOptions(servers).filter(option => ids.has(option.id));
};
type Discovery = { catalog?: RuntimeCatalog; error: string; refresh: () => void; servers: ReturnType<typeof useLocalServers> };
/** Keep an entered native model when a server refresh no longer lists its matching Cockpit route. */
export const cockpitModelSelection = (model: string, options: readonly CockpitModelOption[]): string => options.some(option => option.id === model) ? model : '';
/** Mirror the service's private profile rule in the picker. The service still decides whether a change can be applied. */
export function hasOpenCodeHistory(
  session: Pick<ManagedSession, 'id' | 'provider' | 'nativeTurnId'> & { binding: Pick<ManagedSession['binding'], 'nativeId' | 'nativeIdentityRequired'> },
  actions: ReadonlyArray<Pick<ManagedAction, 'sessionId' | 'kind' | 'delivery'>>,
): boolean {
  return session.provider === 'opencode' && (!!session.binding.nativeId || !!session.binding.nativeIdentityRequired || !!session.nativeTurnId ||
    actions.some(a => a.sessionId === session.id && a.kind === 'send' && (a.delivery === 'acknowledged' || a.delivery === 'unknown')));
}

export function OpenCodeModelNotice({ current, onNew }: { current?: { id: string; label: string }; onNew: () => void }) {
  return <div className="sw-warn-note">
    {current ? <><div>Local model · <strong title={current.id}>{current.label}</strong></div>
      <p>OpenCode keeps this conversation on its original local model. To use another model, open a new agent. Your history stays here.</p></>
      : <p>To use a local model, open a new OpenCode agent. Your history stays here.</p>}
    <button type="button" className="btn sm" onClick={onNew}>New OpenCode agent</button>
  </div>;
}

/** Discovery may be delayed or transiently unavailable. Only an actual Trusted downgrade clears a native model. */
export const clearNativeOnOpenCodeApprovalDowngrade = (before: Approvals, after: Approvals, model: string): boolean => before === 'trusted' && after !== 'trusted' && !!model && !model.startsWith('lattice-local-');

/** Model and reasoning for one agent, chosen from that runtime's own catalog. Nothing is substituted silently. A new agent
 * starts on the owner's own CLI default where the runtime lists it (2026-11-13, shared/cli-defaults.ts), and "no effort"
 * is his CLI's default effort, said as such. */
export function ModelControls({ provider, model, effort, onModel, onEffort, label = '', prefer, approvals = 'ask', onReadFailure, discovery }: { discovery?: Discovery; provider: Backend; model: string; effort: string; onModel: (id: string) => void; onEffort: (value: string) => void; label?: string; /** A model to start on when the runtime lists it (a shared team's suggestion, addition D); otherwise the owner's own CLI default, then its first. */ prefer?: string; approvals?: Approvals; onReadFailure?: () => void }) {
  const [attempt, retry] = useState(0), [read, setRead] = useState<{ provider: Backend; catalog: RuntimeCatalog; epoch: number; attempt: number }>(), [readError, setError] = useState(''), epoch = useAccountRouteEpoch();
  // OpenCode never reads an ambient provider catalog. It may use a model the owner names privately, or a model an
  // app-owned Local models endpoint reports; the latter is an explicit loopback route, not a provider login.
  const openCode = provider === 'opencode', controlled = !!discovery, ownServers = useLocalServers(openCode && !controlled);
  const servers = discovery?.servers ?? ownServers, error = discovery?.error ?? readError;
  const catalog = discovery ? discovery.catalog : read?.provider === provider && read.epoch === epoch && read.attempt === attempt ? read.catalog : undefined;
  const forceRead = useRef(false);
  const refresh = discovery?.refresh ?? (() => { forceRead.current = true; retry(n => n + 1); if (openCode) void servers.refresh(true); });
  useEffect(() => {
    if (controlled) return;
    let live = true;
    const force = forceRead.current;
    forceRead.current = false;
    setRead(undefined); setError('');
    void boundedRead(managedApi.catalog(provider, force), 'The model list took too long.').then(c => {
      if (live) setRead({ provider, catalog: c, epoch, attempt });
    }, e => { if (live) { setError((e as Error).message); onReadFailure?.(); } });
    return () => { live = false; };
  }, [provider, epoch, attempt, controlled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (catalog && !catalog.unavailable && !openCode && !model && catalog.models[0]) onModel(startingModel(catalog, { prefer }));
  }, [catalog, openCode, model, onModel, prefer]);
  const entry = catalog?.models.find(m => m.id === model);
  const chooseModel = (id: string) => { onModel(id); onEffort(''); };
  const cockpitModels = openCode ? availableCockpitModels(servers.list, catalog?.models) : [];
  const cockpitSelected = cockpitModelSelection(model, cockpitModels);
  const nativeAllowed = approvals === 'trusted';
  const previousApprovals = useRef(approvals);
  useEffect(() => {
    const downgraded = clearNativeOnOpenCodeApprovalDowngrade(previousApprovals.current, approvals, model);
    previousApprovals.current = approvals;
    // Discovery is asynchronous and can fail transiently. Only a real approval downgrade clears a native identifier;
    // a saved Lattice Aspect route stays selected in state until the current endpoint list can verify it again.
    if (openCode && downgraded) { onModel(''); onEffort(''); }
  }, [openCode, nativeAllowed, approvals, model, onModel, onEffort]);
  const unavailableCockpit = openCode && model.startsWith('lattice-local-') && !cockpitSelected;
  return <>
    {openCode ? <>
      <label>{label}Configured local model<select name="opencode-local-model" value={unavailableCockpit ? model : cockpitSelected} onChange={e => chooseModel(e.target.value)}><option value="">Choose a configured local model</option>{unavailableCockpit ? <option value={model} disabled>{model} · unavailable</option> : null}{cockpitModels.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>
      {nativeAllowed ? <label>{label}Native model identifier<input name="opencode-native-model" value={model.startsWith('lattice-local-') ? '' : model} onChange={e => chooseModel(e.target.value)} placeholder="provider/model, or choose a configured local model" autoComplete="off" spellCheck={false} /></label> : null}
      <p className="faint">OpenCode requires Network On. {nativeAllowed ? 'Trusted can use your own OpenCode setup or a local server you’ve set up on this PC.' : 'Ask and Within scope use a local server set up on this PC that needs no sign-in.'}</p>
      {servers.error ? <div className="err" role="alert">{servers.error}</div> : null}
    </> : catalog?.models.length ? <label>{label}Model<select value={model} onChange={e => chooseModel(e.target.value)}>{catalog.models.some(m => m.id === model) || !model ? null : <option value={model}>{model} · not in the current catalog</option>}{catalog.models.map(m => <option key={m.id} value={m.id}>{modelChoice(catalog, m)}</option>)}</select></label>
      : <label>{label}Model identifier<input value={model} onChange={e => onModel(e.target.value)} placeholder={error ? 'Model list unavailable' : catalog ? 'No models reported' : 'Loading models…'} /></label>}
    <label>{label}Reasoning<select value={effort} onChange={e => onEffort(e.target.value)}><option value="">{defaultEffortChoice(provider, catalog, model)}</option>{entry?.efforts.map(value => <option key={value} value={value}>{effortChoice(entry, value)}</option>)}</select></label>
    {catalog?.unavailable ? <AccountRouteCard provider={provider} blocked={catalog.unavailable} unavailableKind={catalog.unavailableKind} /> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <button type="button" className="btn ghost sm" disabled={!catalog && !error} onClick={refresh}>{error ? 'Check models again' : 'Refresh models'}</button>
  </>;
}
