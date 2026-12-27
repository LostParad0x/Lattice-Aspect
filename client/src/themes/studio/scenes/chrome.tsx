import { Bot, ChevronDown, ChevronUp, Command, FileCode2, FileText, FolderGit2, FolderOpen, GitBranch, House, LayoutGrid, Maximize2, MessagesSquare, MoreHorizontal, PanelLeftClose, Plus, Search, Settings, SquareKanban, SquareTerminal, Users, X } from 'lucide-react';
import { AgentMark, ProviderTag, identStyle } from '../../../teams/identity';
import type { Backend } from '@shared/unified';
import { PRODUCT_NAME } from '@shared/brand';
import { LatticeMark } from '../../../brand/LatticeMark';
import { Part, SceneRoot, StillOrb, type SampleTone } from './common';
import type { Scene, SceneProps } from './types';

/**
 * The workspace's frame (Theme Studio scene "Workspace"): the top bar (workspaces/TopBar.tsx), the navigation
 * (NavRail.tsx, ProjectTree.tsx), the agent strip (AgentStrip.tsx), two docked panels in Dockview's own markup inside
 * `.dockview-theme-aos` (DockHost.tsx, so spatial.css, ide-frame.css and ide-depth.css style them), the status bar
 * (StatusBar.tsx) and the command palette (Palette.tsx). Copied markup with sample words; no handler, no store.
 */

interface SampleAgent { name: string; slot: number; tone: SampleTone; state: string; doing: string; provider: Backend; role: string; dot: string; tasks?: [number, number] }
const AGENTS: SampleAgent[] = [
  { name: 'Agent A', slot: 0, tone: 'busy', state: 'Working · 2 min', doing: 'Editing sample.ts', provider: 'claude', role: 'Builder', dot: 'busy', tasks: [2, 5] },
  { name: 'Agent B', slot: 1, tone: 'waits', state: 'Needs you · approval', doing: 'Asks to run a sample command', provider: 'codex', role: 'Reviewer', dot: 'waits' },
  { name: 'Agent C', slot: 2, tone: 'idle', state: 'Idle · 1 h', doing: 'Finished its sample reply', provider: 'antigravity', role: 'Researcher', dot: 'ok' },
];

function TopBar() {
  return (
    <header className="sw-top ide-top ths-top">
      <div className="ide-top-start">
        <div className="sw-brand ide-brand" aria-label={PRODUCT_NAME}>
          {/* the mark keeps its own violet in every theme (docs/THEMES.md) */}
          <LatticeMark size={28} className="ide-logo" />
          <span className="ide-brand-text"><b>{PRODUCT_NAME}</b></span>
        </div>
        <div className="ide-context">
          <button type="button" className="ide-chip" aria-label="Project: Sample project">
            <FolderGit2 size={15} aria-hidden />
            <span className="ide-chip-text">Sample project</span>
            <ChevronDown size={13} aria-hidden />
          </button>
          <span className="ide-chip ide-branch">
            <GitBranch size={15} aria-hidden />
            <span className="ide-chip-text">sample-branch</span>
            <span className="ide-dirty" aria-label="3 uncommitted">3</span>
          </span>
        </div>
      </div>
      <div className="ide-top-mid">
        <button type="button" className="sw-search ide-search" aria-label="Search (sample)">
          <Search size={15} aria-hidden />
          <span>Search or run a command</span>
          <kbd>Ctrl K</kbd>
        </button>
      </div>
      <div className="ide-top-end">
        <span className="ide-exec busy waits" role="status">
          <span className="ide-exec-marks" aria-hidden><AgentMark slot={0} size={9} /></span>
          <i className="ide-exec-dot" aria-hidden />
          <span className="ide-exec-label">1 working · 3 open</span>
          <b className="ide-exec-wait">1 needs you</b>
        </span>
        <span className="sw-save busy">Saving…</span>
        <button type="button" className="fr-avatar" aria-label="Sample owner: settings">S</button>
      </div>
    </header>
  );
}

function NavRail() {
  return (
    <aside className="sw-rail ide-nav ths-nav" aria-label="Navigation (sample)">
      <div className="sw-rail-scroll ide-nav-scroll">
        <section className="ide-nav-sec s-workspace" aria-label="Workspace">
          <button type="button" className="ide-ws-card" aria-label="Workspace Sample workspace">
            <span className="ide-ws-tile"><LayoutGrid size={17} aria-hidden /></span>
            <span className="ide-ws-text"><b>Sample workspace</b><small>Build · 4 tools</small></span>
            <ChevronDown size={14} className="ide-ws-chev" aria-hidden />
          </button>
        </section>
        <nav className="ide-places ide-ws-list ide-home-row" aria-label="Home">
          <button type="button" className="ide-place"><House size={16} aria-hidden /><span>Home</span></button>
        </nav>
        <nav className="ide-places" aria-label="Places">
          {/* selected: the place whose tool is focused */}
          <button type="button" className="ide-place on" aria-current="true"><MessagesSquare size={16} aria-hidden /><span>Conversations</span></button>
          <button type="button" className="ide-place"><SquareKanban size={16} aria-hidden /><span>Issues</span></button>
          <button type="button" className="ide-place"><SquareTerminal size={16} aria-hidden /><span>Terminal</span></button>
          <button type="button" className="ide-place"><Settings size={16} aria-hidden /><span>Settings</span></button>
        </nav>
        <section className="ide-nav-sec s-project" aria-label="Project">
          <header className="ide-nav-head">
            <button type="button" className="ide-nav-title" aria-expanded="true"><span>Project</span><ChevronDown size={13} aria-hidden /></button>
          </header>
          <div className="ide-tree" role="tree" aria-label="sample-project files">
            <button type="button" className="ide-tree-row root" aria-expanded="true">
              <ChevronDown size={13} className="ide-tree-chev" aria-hidden />
              <FolderOpen size={15} className="ide-tree-icon" aria-hidden />
              <span>sample-project</span>
            </button>
            <div role="group">
              <div role="treeitem" aria-expanded="true">
                <button type="button" className="ide-tree-row dir open" style={{ paddingLeft: 20 }}>
                  <ChevronDown size={13} className="ide-tree-chev" aria-hidden />
                  <FolderOpen size={15} className="ide-tree-icon" aria-hidden />
                  <span>src</span>
                </button>
                <div role="group">
                  <button type="button" role="treeitem" className="ide-tree-row file k-code" style={{ paddingLeft: 53 }}><FileCode2 size={14} className="ide-tree-icon" aria-hidden /><span>sample.ts</span></button>
                  <button type="button" role="treeitem" className="ide-tree-row file k-code" style={{ paddingLeft: 53 }}><FileCode2 size={14} className="ide-tree-icon" aria-hidden /><span>helpers.ts</span></button>
                </div>
              </div>
              <button type="button" role="treeitem" className="ide-tree-row file k-doc" style={{ paddingLeft: 39 }}><FileText size={14} className="ide-tree-icon" aria-hidden /><span>README.md</span></button>
              <div className="ide-tree-note err" style={{ paddingLeft: 39 }}>Not readable</div>
            </div>
          </div>
        </section>
        <section className="ide-nav-sec s-team" aria-label="Agents">
          <header className="ide-nav-head">
            <button type="button" className="ide-nav-title" aria-expanded="true"><span>Agents</span><ChevronDown size={13} aria-hidden /></button>
            <button type="button" className="sw-icon-btn" aria-label="New agent"><Plus size={14} /></button>
          </header>
          <ul className="ide-roster" role="list">
            {AGENTS.map((a, i) => (
              <li key={a.name} className={`ide-agent${i === 0 ? ' on' : ''}`} style={identStyle(a.slot)}>
                <button type="button" className="ide-agent-main" aria-pressed={i === 0}>
                  <span className={`ide-agent-tile p-${a.provider}`}>{i === 2 ? <Bot size={14} aria-hidden /> : <AgentMark slot={a.slot} size={12} />}</span>
                  <span className="ide-agent-text"><b>{a.name}</b><small>{a.role} · {a.state}</small></span>
                  <i className={`ide-agent-dot t-${a.dot}`} aria-label={a.state} />
                </button>
                <button type="button" className="ide-agent-more sw-icon-btn" aria-label={`${a.name} actions`}><MoreHorizontal size={14} /></button>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <div className="sw-rail-foot ide-nav-foot">
        <button type="button" className="sw-rail-btn ide-add-tool"><Plus size={15} aria-hidden /><span>Add a tool</span></button>
        <button type="button" className="sw-rail-btn icon" aria-label="Collapse the navigation"><PanelLeftClose size={15} /></button>
      </div>
    </aside>
  );
}

function AgentStrip({ narrow }: { narrow: boolean }) {
  return (
    <section className="fr-strip" aria-label="Crew (sample)">
      <ul className="fr-strip-row" role="list">
        {AGENTS.map((a, i) => (
          <li key={a.name} className={`fr-agent t-${a.tone}${i === 0 ? ' on' : ''}`} style={identStyle(a.slot)}>
            <button type="button" className="fr-agent-main" aria-pressed={i === 0}>
              <StillOrb slot={a.slot} tone={a.tone} size={narrow ? 26 : 46} />
              <span className="fr-agent-text">
                <span className="fr-agent-name"><b>{a.name}</b><AgentMark slot={a.slot} size={9} /></span>
                <span className="fr-agent-state"><i className={`fr-dot t-${a.tone}`} aria-hidden /><span className="fr-agent-line">{a.state}</span>{a.tasks ? <em> · {a.tasks[0]} of {a.tasks[1]} tasks</em> : null}</span>
                <span className="fr-agent-doing"><ProviderTag provider={a.provider} /> {a.doing}</span>
                {a.tasks ? (
                  <span className="fr-bar" role="progressbar" aria-label={`${a.name}: ${a.tasks[0]} of ${a.tasks[1]} tasks done`} aria-valuemin={0} aria-valuemax={a.tasks[1]} aria-valuenow={a.tasks[0]}><i style={{ width: `${Math.round((a.tasks[0] / a.tasks[1]) * 100)}%` }} /></span>
                ) : a.tone === 'busy' ? <span className="fr-trace" aria-hidden /> : null}
              </span>
            </button>
            <button type="button" className="fr-agent-more sw-icon-btn" aria-label={`${a.name} actions`}><MoreHorizontal size={14} /></button>
          </li>
        ))}
        <li className="fr-add-wrap">
          <button type="button" className="fr-add"><Plus size={18} aria-hidden /><span>New agent</span></button>
        </li>
      </ul>
      <button type="button" className="fr-strip-toggle sw-icon-btn" aria-expanded="true" aria-label="Show fewer agents"><ChevronUp size={14} /></button>
    </section>
  );
}

/** One Dockview tab as DockHost.tsx fills it (the `.sw-tab` inside Dockview's `.dv-tab`). */
function Tab({ icon, title, active, dirty }: { icon: React.ReactNode; title: string; active?: boolean; dirty?: boolean }) {
  return (
    <div className={`dv-tab ${active ? 'dv-active-tab' : 'dv-inactive-tab'}`} role="tab" aria-selected={!!active}>
      <div className="sw-tab">
        {icon}
        <span className="sw-tab-title">{title}</span>
        {dirty ? <i className="sw-tab-dirty" aria-label="Unsaved changes" /> : null}
        <button type="button" className="sw-tab-close" aria-label={`Close ${title}`}><X size={12} /></button>
      </div>
    </div>
  );
}

function Group({ active, tabs, children }: { active: boolean; tabs: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`dv-groupview dv-groupview-header-top ${active ? 'dv-active-group' : 'dv-inactive-group'} ths-group`}>
      <div className="dv-tabs-and-actions-container">
        <div className="dv-scrollable"><div className="dv-tabs-container" role="tablist">{tabs}</div></div>
        <div className="dv-void-container" />
        <div className="dv-right-actions-container">
          <div className="sw-head-actions">
            <button type="button" className="sw-icon-btn" aria-label="Focus this panel"><Maximize2 size={13} /></button>
            <button type="button" className="sw-icon-btn" aria-label="Panel actions"><MoreHorizontal size={14} /></button>
          </div>
        </div>
      </div>
      <div className="dv-content-container">
        <div className="sw-panel"><div className="sw-panel-body">{children}</div></div>
      </div>
    </div>
  );
}

function Dock() {
  return (
    <div className="dockview-theme-aos ths-dock">
      <Group active tabs={<><Tab active icon={<MessagesSquare size={14} className="sw-tab-icon" aria-hidden />} title="Agent A" /><Tab icon={<SquareKanban size={14} className="sw-tab-icon" aria-hidden />} title="Issues" /></>}>
        <div className="sw-quiet">Agent A is editing sample.ts.</div>
      </Group>
      <div className="dv-sash-container ths-sash" aria-hidden><div className="dv-sash dv-enabled ths-sash-bar" /></div>
      <Group active={false} tabs={<><Tab active icon={<FileCode2 size={14} className="sw-tab-icon" aria-hidden />} title="sample.ts" dirty /><Tab icon={<SquareTerminal size={14} className="sw-tab-icon" aria-hidden />} title="Terminal" /></>}>
        <div className="sw-panel-loading pulse" role="status">Loading Editor…</div>
      </Group>
    </div>
  );
}

function StatusBar() {
  return (
    <footer className="ide-status ths-status" aria-label="Status (sample)">
      <div className="ide-status-start">
        <span className="ide-st-item ide-st-agents waits"><Users size={12} aria-hidden />2 of 3 teammates available</span>
      </div>
      <div className="ide-status-mid">
        <span className="ide-st-grow" />
        <span className="ide-st-item">TypeScript</span>
        <span className="ide-st-item">Ln 12, Col 4</span>
        <span className="ide-st-item">UTF-8</span>
        <span className="ide-st-item">LF</span>
      </div>
      <div className="ide-status-end">
        <span className="ide-st-item ide-st-health ok"><i className="ide-st-dot" aria-hidden />Local service online · notes folder ready</span>
      </div>
    </footer>
  );
}

const PALETTE: Array<{ group: string; items: Array<{ label: string; icon: React.ReactNode; hint?: string; sel?: boolean; off?: boolean }> }> = [
  { group: 'Tools', items: [
    { label: 'Open Sample panel', icon: <SquareKanban size={14} />, hint: 'Ctrl I', sel: true },
    { label: 'Open a sample terminal', icon: <SquareTerminal size={14} /> },
  ] },
  { group: 'Workspaces', items: [
    { label: 'Switch to Sample workspace', icon: <LayoutGrid size={14} /> },
    { label: 'Restore a saved copy (none saved)', icon: <LayoutGrid size={14} />, off: true },
  ] },
];

function Palette() {
  return (
    <div className="sw-palette ths-palette" role="dialog" aria-label="Command palette (sample)">
      <label className="sw-palette-input">
        <Command size={15} aria-hidden />
        <input type="text" role="combobox" aria-expanded="true" aria-label="Command or search" defaultValue="sample" readOnly placeholder="Open a tool, change the layout, switch workspace, or search" />
        <Search size={14} aria-hidden className="faint" />
      </label>
      <div className="sw-palette-list" role="listbox" aria-label="Results">
        {PALETTE.map((g) => (
          <div key={g.group}>
            <div className="sw-palette-group">{g.group}</div>
            {g.items.map((c) => (
              <button key={c.label} type="button" role="option" aria-selected={!!c.sel} className={`sw-palette-item${c.sel ? ' sel' : ''}${c.off ? ' off' : ''}`} disabled={c.off}>
                <span className="pi-icon">{c.icon}</span>
                <span className="pi-label">{c.label}</span>
                {c.hint ? <kbd>{c.hint}</kbd> : null}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function render({ narrow }: SceneProps) {
  return (
    <SceneRoot id="chrome" label="Workspace" narrow={narrow}>
      <div className="ths-chrome-frame">
        <TopBar />
        <div className="ths-chrome-body">
          <NavRail />
          <div className="ths-chrome-main">
            <AgentStrip narrow={narrow} />
            <Dock />
          </div>
        </div>
        <StatusBar />
      </div>
      <Part title="Command palette · one row selected, one disabled" className="ths-palette-wrap">
        <Palette />
      </Part>
    </SceneRoot>
  );
}

export const chromeScene: Scene = {
  id: 'chrome',
  label: 'Workspace',
  about: 'The top bar, navigation, agent strip, docked panels with their tabs, status bar and command palette.',
  render,
};
