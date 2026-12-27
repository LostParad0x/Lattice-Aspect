import { useEffect, useId, useRef, useState } from 'react';
import { managedOnly } from '@shared/crew-runtimes';
import { NATIVE_CLAUDE_CODE } from '@shared/guide';
import { runtimeChoice } from './capability';
import type { AccountRouteState, Backend, RuntimeCatalog } from '@shared/unified';
import { useApp } from '../store';
import { ApiError } from '../api';
import { accountRouteChanged, managedApi, useAccountRouteEpoch } from './managed-api';
import { runtimesApi } from './runtimes';

/**
 * Choosing the account a managed runtime runs on (2026-10-31, server/agents/managed/account-routes.ts): the step a fresh
 * install needs before a managed agent or a team can start. Choosing starts nothing. The runtime is named as New agent's
 * toggle names it ("Claude · Orion" with the crew on, wave 5 P3).
 */
export interface NativeClaudeCodeProps {
  /** The in-app Terminal needs a project folder; without one, the person uses Windows Terminal in their own folder. */
  canOpenTerminal?: boolean;
  onOpenTerminal?: () => void;
  onAddProject?: () => void;
}

export function NativeClaudeCode({ canOpenTerminal, onOpenTerminal, onAddProject, showTitle = true }: NativeClaudeCodeProps & { showTitle?: boolean }) {
  return <div className="account-route-native" role="status">
    {showTitle && <h4>{NATIVE_CLAUDE_CODE.title}</h4>}
    <p className="faint">{NATIVE_CLAUDE_CODE.detail}</p>
    <p className="faint">{canOpenTerminal ? NATIVE_CLAUDE_CODE.project : NATIVE_CLAUDE_CODE.noProject} <code>{NATIVE_CLAUDE_CODE.command}</code>. You type your messages in Claude Code.</p>
    {canOpenTerminal === false && onAddProject ? <button type="button" className="btn ghost sm" onClick={onAddProject}>Add a project folder to use Terminal here</button> : null}
    {canOpenTerminal && onOpenTerminal ? <div className="managed-actions"><button type="button" className="btn ghost sm" onClick={onOpenTerminal}>Open Terminal</button></div> : null}
  </div>;
}

/** The first personal subscription route is the consent itself: selecting its already-visible button must not add a duplicate dialog. */
export const firstSubscriptionRoute = (state: AccountRouteState, id: string | null): boolean => !state.current && ((state.provider === 'codex' && id === 'chatgpt') || (state.provider === 'claude' && id === 'subscription'));
export const accountRouteActionLabel = (state: AccountRouteState, id: string): string => firstSubscriptionRoute(state, id) ? state.provider === 'claude' ? 'Use my Claude subscription' : 'Use my ChatGPT sign-in' : 'Use this account';
export const accountRouteConfirmation = (choice: AccountRouteState['choices'][number]): string => `${choice.label}. ${choice.note} You are confirming that you are allowed to use this account this way. Nothing starts until you start an agent.`;
export const accountRouteCurrentSays = (current: NonNullable<AccountRouteState['current']>): string => `Runs on: ${current.label}${current.fixed ? ', set up on this PC.' : ''}`;

export function AccountRouteChoices({ state, chosen, busy, error, onChoose, onUse, onCancel, onOff, onRecheck, nativeClaude, showTerminal = true }: { showTerminal?: boolean; state: AccountRouteState; chosen: string; busy: boolean; error?: string; onChoose: (id: string) => void; onUse: (el: HTMLElement) => void; onCancel?: () => void; onOff?: (el: HTMLElement) => void; onRecheck?: () => void; nativeClaude?: NativeClaudeCodeProps }) {
  const group = useId();
  const name = runtimeChoice(state.provider), usable = state.choices.some((c) => c.id === chosen && c.available);
  return <div className="account-route" role="group" aria-label={`Account for ${name}`}>
    <h4>Choose the account {name} runs on</h4>
    <p className="faint">Agents and teams need this once. It’s saved on this PC without any key or password, and you can change it here.</p>
    {state.choices.map((c) => {
      const apiKey = c.id === 'api-key' || c.id === 'apiKey';
      return <label key={c.id} className="managed-check"><input type="radio" name={`account-${state.provider}-${group}`} checked={chosen === c.id} disabled={busy || (!c.available && !apiKey)} onChange={() => onChoose(c.id)} />
        <span><b>{c.label}</b> <span className="faint">{c.note}</span>{c.reason && (!apiKey || chosen === c.id) ? <span className="sw-warn-note">{c.reason}</span> : null}</span></label>;
    })}
    {state.note ? <p className="faint">{state.note}</p> : null}
    {firstSubscriptionRoute(state, chosen) ? <p className="faint account-route-consent">{state.provider === 'claude' ? 'Agent replies count against your Claude plan. Claude Code handles the sign-in.' : 'Agent replies count against that plan. Codex handles the sign-in.'} Lattice Aspect asks for no password or key, and this choice starts no agent.</p> : null}
    {state.provider === 'claude' && !state.current && state.choices.some((c) => c.id === 'subscription' && !c.available) && onRecheck ? <button type="button" className="btn ghost sm" disabled={busy} onClick={onRecheck}>Check Claude Code again</button> : null}
    {showTerminal && state.provider === 'claude' && !state.current ? <NativeClaudeCode {...nativeClaude} /> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button type="button" className="btn primary sm" disabled={busy || !usable} onClick={(e) => onUse(e.currentTarget)}>{accountRouteActionLabel(state, chosen)}</button>{onCancel ? <button type="button" className="btn ghost sm" disabled={busy} onClick={onCancel}>Cancel</button> : null}{onOff ? <button type="button" className="btn ghost sm" disabled={busy} onClick={(e) => onOff(e.currentTarget)}>Turn off</button> : null}</div>
  </div>;
}

/** A person may open New agent or a team form before visiting Start here. Join the ordinary detection on that cold read. */
export async function readAccountChoice(provider: 'claude' | 'codex', programMissing: boolean) {
  const route = (await managedApi.accountRoutes())[provider];
  if (provider !== 'claude' || programMissing || route.current?.fixed || route.claudeSubscription?.state !== 'not-checked') return route;
  try { await runtimesApi.detection(); }
  catch { return route; } // Keep the paid option and the explicit retry available when detection is offline.
  return (await managedApi.accountRoutes())[provider];
}

/**
 * Where a form would otherwise stop at "activation requires…": the choice when no account is chosen, and the runtime's
 * own message for anything else that blocks it. showCurrent also says which account is in use, with a way to change it.
 */
export function AccountRouteCard({ provider, blocked, showTerminal = true, suffix = '', showCurrent = false, nativeClaude, unavailableKind }: { provider: Backend; showTerminal?: boolean; blocked?: string; suffix?: string; showCurrent?: boolean; nativeClaude?: NativeClaudeCodeProps; unavailableKind?: RuntimeCatalog['unavailableKind'] }) {
  const epoch = useAccountRouteEpoch();
  const [attempt, setAttempt] = useState(0);
  const priorProvider = useRef(provider);
  const [state, setState] = useState<AccountRouteState>(), [loaded, setLoaded] = useState(false), [chosen, setChosen] = useState(''), [changing, setChanging] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [conflict, setConflict] = useState('');
  useEffect(() => {
    const providerChanged = priorProvider.current !== provider;
    priorProvider.current = provider;
    let live = true; setState(undefined); setLoaded(false); setChosen(''); setError('');
    if (providerChanged) { setChanging(false); setConflict(''); }
    if (managedOnly(provider)) { setLoaded(true); return; }
    void readAccountChoice(provider, unavailableKind === 'program-missing').then(route => {
      if (!live) return;
      const personal = route.provider === 'claude' ? 'subscription' : 'chatgpt';
      const eligible = route.choices.some(c => c.id === personal && c.available);
      setState(route); setChosen(route.current?.id ?? (eligible ? personal : '')); setLoaded(true);
    }).catch(() => { if (live) { setError('Lattice Aspect could not read your account choices.'); setLoaded(true); } });
    return () => { live = false; };
  }, [provider, epoch, attempt, unavailableKind]);
  const note = blocked ? <div className="sw-warn-note">{blocked}{suffix}</div> : null;
  if (!loaded) return managedOnly(provider) ? null : <p role="status">Checking agent account…</p>;
  if (!state) return <>{note}{error ? <div role="alert">{error} <button type="button" className="btn ghost sm" onClick={() => setAttempt(n => n + 1)}>Try again</button></div> : null}</>;
  const name = runtimeChoice(state.provider);
  const apply = async (id: string | null, el: HTMLElement) => {
    const c = state.choices.find((x) => x.id === id);
    const answer = firstSubscriptionRoute(state, id) ? { ok: true } : await useApp.getState().ask(c ? { title: `Run ${name} agents on this account?`, message: accountRouteConfirmation(c), confirmLabel: 'Use this account', doc: el.ownerDocument } : { title: `Turn off the account for ${name}?`, message: `${name} agents and teams stay blocked until you choose an account again. Your conversations are kept.`, confirmLabel: 'Turn off', doc: el.ownerDocument });
    if (!answer.ok) return;
    setBusy(true); setError('');
    try { await managedApi.chooseAccountRoute(state.provider, id); setChanging(false); setConflict(''); accountRouteChanged(); }
    catch (e) {
      const message = (e as Error).message;
      setError(message);
      if (e instanceof ApiError && e.status === 409) { setConflict(message); setChanging(true); accountRouteChanged(); }
    }
    finally { setBusy(false); }
  };
  const recheck = async () => {
    setBusy(true); setError('');
    try { await runtimesApi.checkAgain(); accountRouteChanged(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const form = (extra: { onCancel?: () => void; onOff?: (el: HTMLElement) => void }) => <AccountRouteChoices state={state} chosen={chosen} busy={busy} error={error || conflict} onChoose={setChosen} onUse={(el) => void apply(chosen, el)} onRecheck={() => void recheck()} nativeClaude={nativeClaude} showTerminal={showTerminal} {...extra} />;
  if (!state.current) return unavailableKind === 'program-missing' ? note : form({});
  if (changing && !state.current.fixed) return form({ onCancel: () => setChanging(false), onOff: (el) => void apply(null, el) });
  return <>
    {showCurrent ? <p className="faint account-route-now">{accountRouteCurrentSays(state.current)} {state.current.fixed ? null : <button type="button" className="btn ghost sm" onClick={() => { setChosen(state.current?.id ?? ''); setChanging(true); }}>Change</button>}</p> : null}
    {note}
  </>;
}

/** Tool sign-in and permission to spend a plan on agents are separate. Setup must allow the latter without starting a guide. */
export function SetupAccount({ provider }: { provider: 'claude' | 'codex' }) {
  const [open, setOpen] = useState(false);
  return <div>
    <button type="button" className="btn ghost sm" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Hide' : 'Review'} {provider === 'claude' ? 'Claude' : 'Codex'} account for agents and Swarm
    </button>
    {open ? <AccountRouteCard provider={provider} showCurrent showTerminal={false} /> : null}
  </div>;
}
