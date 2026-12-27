import { useEffect } from 'react';
import type { AgentLayoutCommand } from '@shared/agent-navigation';
import { shellNavigator, useApp } from '../store';
import { approved } from '../setup/api';
import { runCommand } from '../voice/commands';
import { workspaceCommandDeps } from './command-deps';
import { docks } from './dock';

async function show(command: AgentLayoutCommand): Promise<{ ok: boolean }> {
  if (document.querySelector('[aria-modal="true"]') || useApp.getState().modal) return { ok: false };
  if (command.type === 'arrange-workspace') {
    const target = docks.byWorkspace(command.workspaceId);
    if (!target?.api || target !== docks.current()) return { ok: false };
    if (command.mode === 'tabs') target.arrangeAsTabs();
    else target.recover();
    return { ok: true };
  }
  if (command.type === 'open-setup') {
    const panel = command.feature === 'collaboration' ? 'shared-projects' : command.feature;
    const params: Record<string, string> = {};
    if (panel === 'voice') params.setup = '1';
    if (panel === 'local-models') params.localTab = 'setup';
    if (panel === 'local-media') params.mediaMode = 'studio';
    return { ok: !!workspaceCommandDeps.open(panel, params) };
  }
  if (command.type === 'open-note') return { ok: !!workspaceCommandDeps.open('notes', { noteId: command.noteId }) };
  if (command.type === 'open-room') return { ok: !!workspaceCommandDeps.open('shared-conversation', { roomId: command.roomId }) };
  if (command.type === 'open-managed') return { ok: !!workspaceCommandDeps.open('conversation', { sessionKey: command.sessionKey }) };
  if (command.type === 'open-shared-project') {
    const target = docks.current();
    if (!target || (!target.api && !await target.showForHome(null))) return { ok: false };
    if (!document.hasFocus() || document.hidden || target !== docks.current()) return { ok: false };
    return { ok: !!target.open('shared-projects', { view: 'projects', projectId: command.projectId }) };
  }
  if (command.type === 'review-project') {
    useApp.getState().setModal({ kind: 'new-project', suggestedName: command.name });
    return { ok: useApp.getState().modal?.kind === 'new-project' };
  }
  if (command.type === 'open-settings') {
    const nav = shellNavigator();
    if (!nav) return { ok: false };
    nav.openSettings(command.section);
    return { ok: true };
  }
  return runCommand(command, workspaceCommandDeps);
}

export function useAgentLayout(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const page = crypto.randomUUID();
    let live = true, timer: ReturnType<typeof setTimeout>;
    async function listen() {
      try {
        if (!document.hasFocus() || document.hidden) return;
        const { command } = await approved<{ command: AgentLayoutCommand | null }>('/api/workspaces/agent/listen', { page });
        if (!command) return;
        const visible = live && document.hasFocus() && !document.hidden;
        const result = visible ? await show(command) : { ok: false };
        await approved('/api/workspaces/agent/ack', { page, id: command.id, ok: result.ok });
      } catch { /* Service restarts and a closed window leave a bounded failure for the calling agent. */ }
      finally { if (live) timer = setTimeout(() => void listen(), 500); }
    }
    void listen();
    return () => { live = false; clearTimeout(timer); };
  }, [enabled]);
}
