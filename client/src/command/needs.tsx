import type React from 'react';
import { AlertTriangle, Archive, BrainCircuit, Crown, Database, Globe, Network, Smartphone, Sparkles } from 'lucide-react';
import { useAgentNeeds } from '../teams/needs';
import { useRemoteStatus } from '../remote/remote-api';
import { dock } from '../workspaces/dock';
import { openSettingsPage } from '../workspaces/settings/open';
import { shellNavigator, useApp, useWs } from '../store';
import { KIND_LABEL, kindIcon, kindTone, useAttention, useAttentionActions } from '../orchestration/AttentionList';
import { useOverview } from './useOverview';
import { api, type ApiError } from '../api';
import { useShared } from '../queries/shared';
import { needMarksQuery } from '../queries/needMarks';
import { needMarkKey, optimisticMark, splitNeeds, type MarkState } from './needsMarks';
import { SNOOZE_MS, type AttentionMark } from '@shared/orchestration';
import { ageText, summaryNeeds } from './summary-needs';
import { archiveFinishedAgents, finishedNeedText, finishedQuery } from '../agents/archive';

export interface NeedItem {
  key: string;
  icon: React.ReactNode;
  text: string;
  meta?: string;
  onClick: () => void;
  tone: 'danger' | 'warn' | 'accent';
  /** The project it belongs to, so Command can light that project while it is pointed at. */
  projectId?: string;
  /** Where its Seen, Snooze or Resolve is stored (needsMarks.ts). */
  markKey: string;
  mark?: AttentionMark;
  /** False for a request an agent waits on: it is resolved by answering it where it opens, not from the list. */
  canResolve: boolean;
  /** The item's own actions where it supports them (2026-11-03): the page's Review and send, Follow up… and Check again,
   * and Refresh for an aged summary. Each does exactly what the same button on the project page does. */
  actions?: NeedAction[];
}

export interface NeedAction {
  label: string;
  title?: string;
  primary?: boolean;
  run: () => void | Promise<void>;
}

export interface NeedsYou {
  /** What still needs the owner. */
  items: NeedItem[];
  /** Seen, snoozed or resolved, newest first; each comes back by itself when it changes or its snooze ends. */
  handled: Array<NeedItem & { mark: AttentionMark }>;
  /** Seen, Snooze, Resolve, or 'open' to show it again. Only the list changes; nothing is answered or sent. */
  setMark: (item: NeedItem, state: MarkState | 'open') => Promise<void>;
}

/**
 * What needs the owner, across projects: what the live records say first (each with its project, kind and confidence),
 * then the summaries' inferred "waiting" items, memory proposals, maps to rebuild, stale summaries and an unreachable
 * vault. Shown under the top bar's bell (the concept's notification bell) and, per project, on the project page.
 */
export function useNeedsYou(): NeedsYou {
  const all = useNeedItems();
  const marks = useShared(needMarksQuery).data;
  const toast = useApp((s) => s.toast);
  const { open, handled } = splitNeeds(all, marks, Date.now());
  handled.sort((a, b) => b.mark.at.localeCompare(a.mark.at));
  const setMark = async (item: NeedItem, state: MarkState | 'open') => {
    const before = needMarksQuery.get().data ?? {};
    const next = { ...before };
    const m = optimisticMark(state, Date.now(), SNOOZE_MS);
    if (m) next[item.markKey] = m;
    else delete next[item.markKey];
    needMarksQuery.set(next);
    try {
      await api.attentionMark(item.markKey, state);
    } catch (e) {
      needMarksQuery.set(before);
      toast((e as ApiError).message, 'danger');
    }
    needMarksQuery.refresh();
  };
  return { items: open, handled, setMark };
}

/** Every item, marked or not. */
function useNeedItems(): NeedItem[] {
  const ws = useWs();
  const health = useApp((s) => s.health);
  const openAgents = useApp((s) => s.openAgents);
  const openProject = useApp((s) => s.openProject);
  const selectProject = useApp((s) => s.selectProject);
  const toast = useApp((s) => s.toast);
  const live = useAttention();
  const { approve, reconcile, followUp, carryOn } = useAttentionActions(live.reload);
  const overview = useOverview(ws?.updatedAt);
  const { data: agentNeeds } = useAgentNeeds();
  const { data: remote } = useRemoteStatus();
  const { data: finished } = useShared(finishedQuery);
  if (!ws) return [];
  const projects = ws.projects.filter((p) => !p.archived);
  const out: Array<Omit<NeedItem, 'markKey' | 'canResolve'> & Partial<Pick<NeedItem, 'markKey' | 'canResolve'>>> = [];
  for (const it of live.report?.items ?? []) {
    const proj = it.projectId ? projects.find((p) => p.id === it.projectId) : undefined;
    out.push({
      key: `live-${it.key}`,
      icon: kindIcon(it.kind),
      text: it.title,
      meta: `${KIND_LABEL[it.kind]}${proj ? ` · ${proj.name}` : ''}${it.confidence === 'inferred' ? ' · a guess' : ''}`,
      onClick: () => (it.agentKey ? openAgents(it.projectId ? { projectId: it.projectId } : null, it.agentKey) : it.projectId ? openProject(it.projectId) : openAgents()),
      tone: kindTone(it.kind),
      projectId: it.projectId,
      markKey: it.key,
      mark: it.mark,
      canResolve: true,
      actions: [
        ...(it.actions.includes('approve') && it.dispatchId ? [{ label: 'Review and send', primary: true, run: () => approve(it) }] : []),
        ...(it.actions.includes('follow-up') && it.agentKey ? [{ label: 'Follow up…', run: () => void followUp(it) }] : []),
        ...(it.actions.includes('carry-on') && it.agentKey ? [{ label: 'Carry on elsewhere…', primary: true, title: 'Choose another AI tool to take the task. Nothing is sent until you confirm.', run: () => carryOn(it) }] : []),
        ...(it.actions.includes('reconcile') && it.dispatchId ? [{ label: 'Check again', title: 'Look for it in the receiving transcript (read-only)', run: () => reconcile(it) }] : []),
      ],
    });
  }
  // From summaries, with their age; a project whose summary is older than a week is one row with Refresh (2026-11-03).
  const refresh = async (projectId: string, name: string) => {
    try {
      await api.summarize(projectId);
      toast(`${name}'s summary was written again.`, 'ok');
    } catch (e) {
      toast((e as ApiError).message, 'danger');
    }
  };
  for (const n of summaryNeeds(overview?.projects ?? [], Date.now())) {
    const open = () => openProject(n.projectId);
    if (n.kind === 'waiting') out.push({ key: n.key, icon: <AlertTriangle />, text: n.text, meta: `needs you · ${n.projectName} · from its summary, ${ageText(n.ageDays)}`, onClick: open, tone: 'warn', projectId: n.projectId });
    else if (n.kind === 'aged')
      out.push({
        key: n.key,
        icon: <Sparkles />,
        text: `${n.projectName}'s summary is ${ageText(n.ageDays)}`,
        meta: `summary · older than a week${n.waiting ? `, so its ${n.waiting} waiting item${n.waiting === 1 ? '' : 's'} may be out of date` : ''}`,
        onClick: open,
        tone: 'accent',
        projectId: n.projectId,
        actions: [{ label: 'Refresh', title: 'A small Claude model reads the note, the agents and the commits again. About 1 to 2 cents.', run: () => refresh(n.projectId, n.projectName) }],
      });
    else out.push({ key: n.key, icon: <Sparkles />, text: `${n.projectName}: summary out of date`, meta: `summary · ${n.reason ?? 'out of date'} · written ${ageText(n.ageDays)}`, onClick: open, tone: 'accent', projectId: n.projectId });
  }
  const pendingMemory = ws.memoryProposals.filter((m) => m.status === 'proposed' || m.status === 'stale').length;
  if (pendingMemory) out.push({ key: 'mem', icon: <BrainCircuit />, text: `${pendingMemory} proposed change${pendingMemory > 1 ? 's' : ''} to your notes`, meta: 'notes · review', onClick: () => void dock.open('vault-changes', {}), tone: 'accent' });
  for (const g of (ws.graphs ?? []).filter((g) => g.status === 'stale' || g.status === 'invalid' || g.status === 'missing'))
    out.push({
      key: `g-${g.namespace}`,
      icon: <Network />,
      text: `${g.label} is ${g.status}`,
      meta: 'map · rebuild it from the Graph panel',
      // the spatial shell has no Command mode to switch to (2026-11-03): open the Graph panel on this map
      onClick: () => {
        if (g.projectId) selectProject(g.projectId);
        dock.open('graph', { ns: g.namespace });
      },
      tone: 'warn',
      projectId: g.projectId,
    });
  // only a vault that was chosen and cannot be read needs you: a vault is optional, and a new install has none
  if (health && !health.vault.available && health.vault.named !== false) out.push({ key: 'vault', icon: <Database />, text: 'Your notes folder can’t be read on this PC', meta: 'choose it again in Settings', onClick: () => void openSettingsPage('notes'), tone: 'warn' });
  // Agents asking for network, and Orchestrators asking for something beyond their scope (2026-10-11).
  for (const r of agentNeeds?.network ?? []) out.push({ key: `net-${r.id}`, icon: <Globe />, text: `Network requested${r.host ? ` for ${r.host}` : ''}: ${r.reason}`, meta: 'agent · allow it for a task, a Team Run or the agent, or decline', onClick: () => dock.open('managed-context', { sessionId: r.sessionId }), tone: 'warn' });
  for (const r of agentNeeds?.orchestrator ?? []) out.push({ key: `orch-${r.id}`, icon: <Crown />, text: r.title, meta: `${r.teamName} · its Orchestrator asks you (${r.kind})`, onClick: () => dock.open('team', { teamId: r.teamId }), tone: 'warn' });
  // Finished managed agents (wave 5, daily-use audit F6): one row with the one action that clears them, behind its confirm.
  // Its words carry the count, so a row marked Seen comes back when the count changes.
  const done = finishedNeedText(finished?.sessions.length ?? 0, finished?.days);
  if (done)
    out.push({
      key: 'finished-agents',
      icon: <Archive />,
      text: done.text,
      meta: done.meta,
      onClick: () => openAgents(),
      tone: 'accent',
      actions: [{ label: 'Archive…', primary: true, title: 'Lists them and asks before archiving. Nothing is deleted. Each can be restored from Archived agents.', run: async () => { await archiveFinishedAgents(); } }],
    });
  // A device asking to pair through the remote door (2026-10-22): approved or denied in Settings on the PC.
  const openRemote = () => shellNavigator()?.openSettings('remote');
  for (const p of remote?.pairings.filter((x) => x.state === 'pending') ?? []) out.push({ key: `pair-${p.id}`, icon: <Smartphone />, text: `Pair “${p.name}”? Code ${p.code}`, meta: `remote access · ${p.login} · approve or deny in Settings${remote?.viaDoor ? ' on the PC' : ''}`, onClick: openRemote, tone: 'warn' });
  // an agent's, an Orchestrator's or a pairing device's request is answered where it opens; the list can only set it aside
  return out.map((o) => ({ ...o, markKey: o.markKey ?? needMarkKey(o.key, o.text), canResolve: o.canResolve ?? !/^(net|orch|pair)-/.test(o.key) }));
}
