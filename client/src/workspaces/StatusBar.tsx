import { CircleAlert, Users } from 'lucide-react';
import type { ProviderV3StatusInfo } from '../api';
import { useTeam } from '../teams/teams-api';
import { dock } from './dock';
import { useWorkspaces } from './store';
import { useEditorStatus } from './editorStatus';
import { useHealth, useNativeHostsStatus } from './ideQueries';
import { describeProviderV3 } from './providerV3Status';
import { ScaleStatus } from './ScaleControls';
import { UsageStatus } from '../platform/UsageStatus';
import { PauseStatusItem } from './PauseControl';
import { HealthDot } from './Health';
import { usePageBuild } from './buildStamp';
import { serviceWords } from './serviceWords';

/**
 * The status bar (2026-10-11, the Build reference): the focused editor's language, cursor, encoding and line endings; the
 * crew's weekly usage as the providers report it (2026-10-24, opening System's Usage and limits; shown here only while
 * the navigation cannot show it, ide-depth.css); the scale; and whether the local service answers. Every value is read
 * from the service or the editor; nothing is estimated.
 *
 * Since 2026-11-09 each fact has one home: who is working, the project and its branch are the top bar's (they were
 * written here a second time). A team's line appears here only when a teammate cannot be reached. While a pause is on
 * (upgrade plan 1.2) its level and what is in flight and held are said here too, since a held workspace looks idle; that
 * line opens the top bar's pause control. Beside the service's own line sits the health dot (upgrade plan 1.7): quiet
 * while every check is fine, amber for a warning, red for a failure; it opens the Health list at the top of System.
 * While this page is from another build than the one the service runs (Issues and Releases A2, buildStamp.ts), one plain
 * line says so; a click reloads the window, which loads the service's page and starts nothing. Agent errors and unconfirmed replies link to System.
 */
export function ProviderV3StatusView({ status, onOpen }: { status?: ProviderV3StatusInfo; onOpen?: () => void }) {
  const info = describeProviderV3(status);
  if (!info || !info.showInStatusBar) return null;
  const cls = info.tone === 'bad' ? 'ide-st-item hl-st failing' : info.tone === 'warn' ? 'ide-st-item hl-st warning' : 'ide-st-item hl-st';
  const help = info.statusBarHelp ?? info.statusBarLabel;
  if (!onOpen) return <span className={cls} title={help} role="status">{info.statusBarLabel}</span>;
  return (
    <button type="button" className={cls} title={`${help} Open System for details.`} aria-label={`${info.statusBarLabel}. Open System for details.`} onClick={onOpen}>
      {info.statusBarLabel}
    </button>
  );
}

export function StatusBar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId));
  const canOpenSystem = useWorkspaces((s) => !!s.activeId);
  const activePanel = useWorkspaces((s) => s.activePanelId);
  const { data: team } = useTeam(ws?.teamId, !!ws?.teamId);
  const { data: health, error: healthError } = useHealth();
  const { data: nativeHosts } = useNativeHostsStatus();
  const editor = useEditorStatus((s) => s.status);
  const page = usePageBuild();

  // a team with a teammate that is paused or cannot be reached says so; a whole team says nothing here
  let missing: string | undefined;
  if (ws?.teamId && team) {
    const members = team.participants.filter((p) => p.state !== 'removed');
    const available = members.filter((p) => p.available && p.state !== 'paused').length;
    if (available < members.length) missing = `${available} of ${members.length} teammate${members.length === 1 ? '' : 's'} available`;
  }
  const shown = editor && (editor.panelId === activePanel || !activePanel || !ws?.panels[activePanel] || ws.panels[activePanel]?.type !== 'editor') ? editor : undefined;
  const { online, text: service } = serviceWords(health, healthError);

  return (
    <footer className="ide-status" aria-label="Status">
      <div className="ide-status-start">
        <PauseStatusItem />
        {missing ? (
          <span className="ide-st-item ide-st-agents waits" title="A teammate is paused or its AI tool isn’t available. The Team panel says which.">
            <Users size={12} aria-hidden />
            {missing}
          </span>
        ) : null}
      </div>
      <div className="ide-status-mid">
        <span className="ide-st-grow" data-panel-notice aria-live="polite" aria-atomic="true" />
        {shown ? (
          <>
            <span className="ide-st-item" title={shown.path}>{shown.language}</span>
            <span className="ide-st-item">
              Ln {shown.line}, Col {shown.col}
              {shown.sel ? ` (${shown.sel} selected)` : ''}
            </span>
            {shown.encoding ? <span className="ide-st-item">{shown.encoding}</span> : null}
            {shown.eol ? <span className="ide-st-item" title={shown.mixedEol ? 'This file mixes line endings. Saving uses the most common one.' : undefined}>{shown.mixedEol ? `Mixed → ${shown.eol}` : shown.eol}</span> : null}
          </>
        ) : null}
      </div>
      <div className="ide-status-end">
        <UsageStatus crowded={!!shown} />
        <ScaleStatus onOpenSettings={onOpenSettings} />
        {page?.state === 'stale' ? (
          <button className="ide-st-item ide-st-stale" title={`${page.row.sentence}\nClick to reload this window.`} onClick={() => window.location.reload()}>
            Page out of date · Reload
          </button>
        ) : null}
        <ProviderV3StatusView status={nativeHosts?.providerV3} onOpen={canOpenSystem ? () => { dock.open('system'); } : undefined} />
        <HealthDot />
        <span className={`ide-st-item ide-st-health${online ? ' ok' : ' bad'}`} title={online ? `Lattice Aspect ${health!.version}` : `The app’s service didn’t answer${healthError ? `: ${healthError}` : ''}`}>
          {online ? <i className="ide-st-dot" aria-hidden /> : <CircleAlert size={12} aria-hidden />}
          {service}
        </span>
      </div>
    </footer>
  );
}
