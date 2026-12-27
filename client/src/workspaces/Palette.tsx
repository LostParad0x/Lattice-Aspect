import { moduleOn } from '../modules';
import { themeHosts, useThemes } from '../themes/runtime';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../components/focus-trap';
import { AppWindow, BookOpen, Bot, Command, FolderKanban, LayoutPanelLeft, MonitorSmartphone, Play, Search, Square } from 'lucide-react';
import { offeredPanelTypes, PANEL_TYPES } from '../panels/registry';
import { api, type SearchResults } from '../api';
import { useApp } from '../store';
import { dock, docks, type DockController } from './dock';
import { useWorkspaces } from './store';
import { windowOf } from './WorkspaceWindows';
import { loadProposals, proposerName, startingPoints, userTemplates } from './templates';
import type { WorkspaceProposal } from '@shared/workspace-proposals';
import { conversationEntries, invoke, issueEntries, paletteEntries, searchEntries, setPaletteOpener, type CommandContext, type PaletteEntry } from './commands';
import { issuesApi } from '../issues/api';
import type { IssueListPage } from '@shared/issues';
import type { ConversationResults } from '@shared/conversation-search';
import { overlays } from './overlays';
import { hasTeams, workspaceIcon } from './LibraryRail';
import { useLiveProjects } from './hooks';
import type { LocalServerState } from '@shared/local-runtimes';
import { managedApi } from '../agents/managed-api';
import { serverCommands } from '../platform/usage-view';
import { useGlide } from '../ui/glide';
import { Highlight, saysNothingFound } from '../ui/search';

const ICONS: Record<string, React.ReactNode> = {
  window: <AppWindow size={14} />,
  preset: <MonitorSmartphone size={14} />,
  layout: <LayoutPanelLeft size={14} />,
  project: <FolderKanban size={14} />,
  play: <Play size={14} />,
  stop: <Square size={13} />,
  guide: <BookOpen size={14} />,
  keys: <Command size={14} />,
  bot: <Bot size={14} />,
  note: <BookOpen size={14} />,
};

/** A row's icon: a workspace's own, a tool's, or one of the palette's. */
function iconFor(name: string | undefined): React.ReactNode {
  if (!name) return null;
  if (name.startsWith('ws:')) {
    const Icon = workspaceIcon(name.slice(3) || undefined);
    return <Icon size={14} />;
  }
  if (name.startsWith('panel:')) {
    const Icon = PANEL_TYPES.find((t) => t.type === name.slice(6))?.icon;
    return Icon ? <Icon size={14} /> : null;
  }
  return ICONS[name] ?? null;
}

/**
 * The command palette: every layout action, tool and workspace by name, plus a search over projects, sessions and notes.
 * It opens in the window it was asked from (2026-11-03: a workspace window has its own), and acts on that window. Every
 * row is a command of the registry (commands.ts) with its arguments; choosing one runs it through `invoke`.
 */
export function Palette({ onOpenSettings, onOpenGuide }: { onOpenSettings: () => void; onOpenGuide: () => void }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<DockController>(docks.main);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [found, setFound] = useState<SearchResults | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const workspaces = useWorkspaces((s) => s.workspaces);
  const activeId = useWorkspaces((s) => (target.isMain ? s.activeId : s.wins[target.name]?.workspaceId));
  const snapshots = useWorkspaces((s) => s.snapshots);
  const history = useWorkspaces((s) => (target.isMain ? s.history : s.wins[target.name]?.history)) ?? { canUndo: false, canRedo: false };
  const closed = useWorkspaces((s) => s.closed);
  const presets = useWorkspaces((s) => s.prefs.presets);
  const templates = useWorkspaces((s) => s.prefs.templates);
  const [teams, setTeams] = useState(false);
  const projects = useLiveProjects();
  const [servers, setServers] = useState<LocalServerState[]>([]);
  // starting points agents proposed (Herdr H6): read once at start and again as the palette opens
  const [proposed, setProposed] = useState<WorkspaceProposal[]>([]);
  useEffect(() => {
    if (open || !proposed.length) void loadProposals().then(setProposed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    setPaletteOpener(() => {
      void hasTeams().then(setTeams);
      setTarget(docks.current());
      setOpen((o) => !o);
      setQ('');
      setSel(0);
    });
    return () => setPaletteOpener(undefined);
  }, []);
  // Tab stays in the palette and focus returns to where it was when it closes (focus-trap.ts); a layout effect, so it sees
  // the opener before the frame below focuses the input
  const boxRef = useRef<HTMLDivElement>(null);
  useFocusTrap(boxRef, open);
  const listId = useId();
  useEffect(() => {
    if (!open) return;
    const release = overlays.push('palette');
    (target.win ?? window).requestAnimationFrame(() => inputRef.current?.focus());
    return release;
  }, [open, target]);

  // the Local servers' states as the palette opens (wave 5 P2), for "Start <server>" and "Stop <server>"
  // (none asked, and none offered, while the Local models module is off: upgrade plan 5.2)
  useEffect(() => {
    if (!open || !moduleOn('local-models')) return;
    let alive = true;
    managedApi
      .localEndpoints()
      .then((r) => alive && setServers(r.endpoints))
      .catch(() => alive && setServers([]));
    return () => {
      alive = false;
    };
  }, [open]);

  // content search (projects, sessions, vault notes) once a couple of letters are typed
  useEffect(() => {
    if (!open || q.trim().length < 2) {
      setFound(undefined);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api
        .search(q.trim())
        .then((r) => alive && setFound(r))
        .catch(() => alive && setFound(undefined));
    }, 160);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, open]);
  // issues (2026-11-19, package B1): the first matching issues of every project, while the Issues module is on
  const [issueHits, setIssueHits] = useState<IssueListPage | undefined>();
  useEffect(() => {
    if (!open || q.trim().length < 2 || !moduleOn('issues')) {
      setIssueHits(undefined);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      issuesApi
        .list({ text: q.trim(), limit: 6, sort: 'updated' })
        .then((r) => alive && setIssueHits(r))
        .catch(() => alive && setIssueHits(undefined));
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, open]);
  // inside conversations (upgrade plan 2.5): its own, slower reading, shown after the rows above as it arrives; the
  // service runs one at a time, so a newer search cancels the older there too
  const [said, setSaid] = useState<ConversationResults | undefined>();
  useEffect(() => {
    if (!open || q.trim().length < 2) {
      setSaid(undefined);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api
        .searchConversations(q.trim())
        .then((r) => alive && r.scan.stopped !== 'cancelled' && setSaid(r))
        .catch(() => alive && setSaid(undefined));
    }, 280);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, open]);

  const ctx = (): CommandContext => ({ target, ...(target.win && !target.isMain ? { doc: target.win.document } : {}), ui: { openSettings: onOpenSettings, openGuide: onOpenGuide } });
  const cmds = useMemo<PaletteEntry[]>(() => {
    // The owner’s saved starting points first, then Coordinate, Build, Empty and the rest (Team only when a team exists)
    const starts = startingPoints(userTemplates(), teams);
    return paletteEntries({
      workspaces,
      activeId,
      snapshots,
      history,
      closed,
      presets: presets ?? [],
      starts: [...starts.main, ...starts.more],
      proposed: proposed.map((p) => ({ id: p.id, name: p.template.name, proposedBy: proposerName(p.proposedBy) })),
      projects,
      servers: serverCommands(servers),
      // only the tools whose module is on (upgrade plan 1.10): no "Open Graph" while the Graph is switched off
      panelTypes: offeredPanelTypes(),
      openTypes: Object.values(useWorkspaces.getState().workspaces.find((w) => w.id === activeId)?.panels ?? {}).map((p) => p.type),
      isMain: target.isMain,
      issues: moduleOn('issues'),
      shared: moduleOn('collaboration'),
      localModels: moduleOn('local-models'),
      // the saved themes as they are when the palette opens (it is rebuilt then, below)
      themes: (useThemes.getState().payload?.themes ?? []).map((t) => ({ id: t.id, name: t.name })),
      themePreview: !!themeHosts.of(target.win && !target.isMain ? target.win.document : document)?.view.previewing,
      arrangement: target.arrangement(),
      hasActivePanel: !!dock.api?.activePanel?.id,
      windowOf,
    });
    // rebuilt whenever the palette opens: the dock's own state (the focused panel, popouts) changes without React knowing
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaces, activeId, snapshots, history, closed, projects, presets, target, open, teams, templates, servers, proposed]);

  const needle = q.trim().toLowerCase();
  const words = useMemo(() => needle.split(/\s+/).filter(Boolean), [needle]);
  const shown = useMemo(() => {
    const base = cmds.filter((c) => !words.length || words.every((w) => c.label.toLowerCase().includes(w) || c.group.toLowerCase().includes(w))).slice(0, needle ? 40 : 30);
    return [...base, ...issueEntries(issueHits), ...searchEntries(found), ...conversationEntries(said && said.q.toLowerCase() === needle ? said : undefined)];
  }, [cmds, needle, words, found, said, issueHits]);

  useEffect(() => setSel(0), [needle]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);
  // one highlight glides to the selected result, which the arrows and the pointer both move (UI package 2, ui/glide.ts)
  useGlide(listRef, { rows: '.sw-palette-item', active: '.sel', className: 'g-palette', enabled: open });

  if (!open) return null;
  const close = () => setOpen(false);
  const run = (c: PaletteEntry | undefined) => {
    if (!c || c.disabled) return;
    close();
    const r = invoke(c.cmd, c.args ?? {}, ctx());
    if (!r.ok) useApp.getState().toast(r.error, 'warn');
  };
  let lastGroup = '';
  return createPortal(
    <div className="sw-palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="sw-palette" role="dialog" aria-modal="true" aria-label="Command palette" ref={boxRef}>
        <label className="sw-palette-input">
          <Command size={15} aria-hidden />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={shown[sel] ? `${listId}-${sel}` : undefined}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Open a tool, change the layout, switch workspace, or search projects, notes and conversations"
            aria-label="Command or search"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                close();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => Math.min(shown.length - 1, s + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => Math.max(0, s - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                run(shown[sel]);
              }
            }}
          />
          <Search size={14} aria-hidden className="faint" />
        </label>
        <div className={`sw-palette-list${words.length ? ' q' : ''}`} ref={listRef} role="listbox" aria-label="Results" id={listId}>
          {/* "nothing matches" only once the query means something (UI package 2); a shorter one asks for a little more */}
          {shown.length === 0 ? <div className={`sw-palette-none${saysNothingFound(q) ? '' : ' quiet'}`}>{saysNothingFound(q) ? 'Nothing matches.' : 'Keep typing to search projects, notes and conversations.'}</div> : null}
          {shown.map((c, i) => {
            const head = c.group !== lastGroup ? c.group : undefined;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {head ? <div className="sw-palette-group">{head}</div> : null}
                <button data-i={i} id={`${listId}-${i}`} role="option" aria-selected={i === sel} className={`sw-palette-item${i === sel ? ' sel' : ''}${c.disabled ? ' off' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => run(c)} disabled={c.disabled}>
                  <span className="pi-icon">{iconFor(c.icon)}</span>
                  <span className="pi-label">{words.length ? <Highlight text={c.label} words={words} /> : c.label}</span>
                  {c.hint ? <kbd>{c.hint}</kbd> : null}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    target.win && !target.win.closed ? target.win.document.body : document.body,
  );
}
