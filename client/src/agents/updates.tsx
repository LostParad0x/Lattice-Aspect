import { useSyncExternalStore } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import type { AgentUpdate, AgentUpdateReport, AgentUpdateResult } from '@shared/agent-updates';
import type { ManagedSession } from '@shared/unified';
import { localRuntimeOf } from '@shared/local-runtimes';
import { request } from '../api';
import { sharedQuery, useShared } from '../queries/shared';
import { useApp } from '../store';
import { accountRouteChanged } from './managed-api';
import './updates.css';

/**
 * A newer version of an agent program, said where it matters (the owner, 2026-12-23): on Home, in that program's agent chats and
 * under AI tools. Update asks the program to update itself; Later puts the notice away until a newer version than that one.
 */
const updatesApi = {
  read: () => request<AgentUpdateReport>('GET', '/api/runtimes/updates'),
  check: () => request<AgentUpdateReport>('POST', '/api/runtimes/updates/check', {}),
  update: (key: AgentUpdate['key']) => request<AgentUpdateResult>('POST', `/api/runtimes/updates/${key}`, {}),
};
const updates = sharedQuery(updatesApi.read, (last) => (last?.programs.some((p) => p.updating) ? 3_000 : 30 * 60_000));
export const useAgentUpdates = (on: boolean): AgentUpdateReport | undefined => useShared(updates, on).data;
/** The setting was turned on or off: the notices follow it at once. */
export const reloadAgentUpdates = () => updates.refresh();
export const checkAgentUpdates = () => updatesApi.check().then((r) => updates.set(r), () => undefined);

/** What this page is doing about them: which one it asked to update, how the last press ended, and what was put off. */
interface Local { going?: AgentUpdate['key']; failed: Partial<Record<AgentUpdate['key'], string>>; later: Partial<Record<AgentUpdate['key'], string>> }
const LATER = 'aos.agent-updates.later';
const readLater = (): Local['later'] => { try { const v: unknown = JSON.parse(localStorage.getItem(LATER) ?? '{}'); return v && typeof v === 'object' ? v as Local['later'] : {}; } catch { return {}; } };
let local: Local = { failed: {}, later: readLater() };
const listeners = new Set<() => void>();
const change = (next: Partial<Local>) => { local = { ...local, ...next }; for (const l of listeners) l(); };
const useLocal = () => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => local, () => local);

/** The ones to tell about: a newer version is out and it was not put off. One that is updating or has just failed stays. */
export const toTell = (report: AgentUpdateReport | undefined, state: Pick<Local, 'failed' | 'later'>): AgentUpdate[] =>
  (report?.programs ?? []).filter((p) => p.updating || (p.available && (state.failed[p.key] || state.later[p.key] !== p.latest)));

export function putOff(programs: AgentUpdate[]): void {
  const later = { ...local.later, ...Object.fromEntries(programs.map((p) => [p.key, p.latest])) };
  try { localStorage.setItem(LATER, JSON.stringify(later)); } catch { /* it comes back at the next start */ }
  change({ later, failed: {} });
}
async function update(p: AgentUpdate): Promise<void> {
  const { [p.key]: _was, ...failed } = local.failed;
  change({ going: p.key, failed });
  try {
    const r = await updatesApi.update(p.key);
    updates.set(r.report);
    if (r.ok) { accountRouteChanged(); useApp.getState().toast(r.message, 'ok'); } // the model lists are read again
    else change({ failed: { ...local.failed, [p.key]: r.message } });
  } catch (e) { change({ failed: { ...local.failed, [p.key]: (e as Error).message } }); }
  finally { change({ going: undefined }); }
}

function UpdateButton({ program: p, className }: { program: AgentUpdate; className: string }) {
  const { going } = useLocal(), busy = p.updating || going === p.key;
  if (p.byHand) return <code title={p.byHand}>{p.command}</code>;
  return <button type="button" className={className} disabled={busy || !!going} aria-label={busy ? `${p.program} is updating` : `Update ${p.program} to ${p.latest}`} title={`Runs ${p.command}`} onClick={() => void update(p)}>{busy ? 'Updating…' : 'Update'}</button>;
}

/** On Home: every program with a newer version, in one card. */
export function HomeUpdates() {
  const report = useAgentUpdates(true), state = useLocal(), list = toTell(report, state);
  if (!list.length) return null;
  return <section className="hm-updates hm-glass" aria-label="Updates available">
    <div className="hm-updates-head"><ArrowUpCircle size={18} aria-hidden /><b>{list.length === 1 ? 'An update is available' : `${list.length} updates are available`}</b><span className="grow" /><button type="button" className="hm-updates-later" disabled={!!state.going} onClick={() => putOff(list)}>Later</button></div>
    <ul>{list.map((p) => <li key={p.key}>
      <span className="hm-updates-name"><b>{p.program}</b><span>{p.latest}</span></span>
      <UpdateButton program={p} className="hm-ghost" />
      {state.failed[p.key] ? <p role="alert">{state.failed[p.key]}</p> : null}
    </li>)}</ul>
  </section>;
}

const programOf = (s: Pick<ManagedSession, 'provider' | 'config'>): AgentUpdate['key'] => (s.provider === 'local' ? `local-${localRuntimeOf(s.config)}` : s.provider);
/** In an agent's chat: only the program that agent runs on. */
export function ChatUpdate({ session, visible }: { session: Pick<ManagedSession, 'provider' | 'config'>; visible: boolean }) {
  const report = useAgentUpdates(visible), state = useLocal(), key = programOf(session), p = toTell(report, state).find((x) => x.key === key);
  if (!p) return null;
  const failed = state.failed[p.key];
  if (p.updating || state.going === p.key) return <div className="tp-update" role="status"><ArrowUpCircle size={14} aria-hidden /><span>{`Updating ${p.program} to ${p.latest}…`}</span></div>;
  return <div className="tp-update" role={failed ? 'alert' : 'status'}>
    <ArrowUpCircle size={14} aria-hidden /><span>{failed ?? `${p.program} ${p.latest} is available. You have ${p.installed}.`}</span>
    <div className="tp-update-do"><UpdateButton program={p} className="btn sm" /><button type="button" className="btn ghost sm" disabled={!!state.going} onClick={() => putOff([p])}>Later</button></div>
  </div>;
}

/** Under AI tools: always shown, put off or not. */
export function ToolUpdate({ program: p }: { program: AgentUpdate }) {
  const { failed } = useLocal();
  return <>
    <dt>Newest</dt>
    <dd className="sy-update">{p.available || p.updating ? <><span className="sy-warn">{p.latest} is available</span> <UpdateButton program={p} className="btn sm" /></> : p.problem ? <span className="faint">{p.problem}</span> : p.installed ? <span className="sy-ok">up to date</span> : <span>{p.latest}. <span className="faint">The version on this PC couldn’t be read.</span></span>}{failed[p.key] ? <p className="sy-bad tiny" role="alert">{failed[p.key]}</p> : null}</dd>
  </>;
}
