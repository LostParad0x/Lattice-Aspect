/*
 * The layout command registry (Herdr H6, 2026-11-07; pattern after herdr-app 207dbdc (Apache-2.0), its one command table
 * in src/commands.rs, rewritten here: nothing of Herdr's code is copied).
 *
 * One table of named commands, each `{id, group, label, about, args (zod), layoutOnly, run}`. The palette, the keyboard
 * shortcuts, the shortcut sheet and the menus in LibraryRail.tsx and WorkspaceWindows.tsx all name a command here and
 * call `invoke`; none builds its own closure. `invoke` refuses an unknown command, an unknown argument or a wrongly typed
 * one before any default to the focused panel applies, so a caller that names a panel always gets that panel or an error.
 *
 * `layoutOnly` marks a command that touches only the workspace and dock APIs (and the ask, confirm and toast dialogs): it
 * never sends, starts, grants or retargets anything (AGENTS.md rule 7). commands.test.ts runs every one of them against
 * recording stand-ins and fails if one reaches anything else. DockHost.tsx's menus (H4's file this round) migrate later.
 */
import { z } from 'zod';
import { TEXT_SCALE_PRESETS, UI_SCALE_PRESETS, WORKSPACE_WINDOW_PREFIX, PANEL_TYPE_RE, WS_ID_RE, type PrefsPatch, type ShellPrefs, type WindowPreset, type WorkspaceRecord, type WorkspaceSnapshot } from '@shared/workspaces';
import { scanWords, type ConversationHit, type ConversationResults } from '@shared/conversation-search';
import type { MenuItem } from './Menu';
import type { ServerCommand } from '../platform/usage-view';
import type { StartingPoint } from './templates';
import { dock, docks, type DockController } from './dock';
import { useWorkspaces } from './store';
import { rememberCategory } from './settings/catalog';
import { useApp } from '../store';
import { wsApi } from './api';
import { dismissProposal, instantiateProposal, proposals, proposerName, saveAsTemplate } from './templates';
import { PANEL_TYPES } from '../panels/registry';
import { OPEN_PRESETS, restorePreset, saveCurrentAs } from './presets';
import { workspaceWindows } from './ownWindows';
import { NAV_ITEM_RE, NAV_ITEMS_MAX } from '@shared/nav-tools';
import { EDIT_NAV_TOOLS, keepNavTool, resetNav, setNavOrder } from './nav-tools';
import { startLocalServer, stopLocalServer } from '../agents/LocalServer';
import { moduleOn } from '../modules';
import { newDraft } from '../issues/drafts';
import { requestIssueDialog } from '../issues/dialogs';
import { requestCollab } from '../collab/requests';
import type { IssueListItem } from '@shared/issues';
import { THEME_ID_RE } from '@shared/themes';
import { saysNothingFound } from '../ui/search';
import { applyThemeHere, exitPreviewHere, restoreSignalHere, toggleSafeAppearance } from '../themes/commands';

// ---------------------------------------------------------------- the context a command runs in

/** Where a command acts: the window it was asked from (the palette's, the key's, the menu's). */
export interface CommandContext {
  target: DockController;
  /** The window a key was pressed in, for the commands that act on the window itself (Ctrl+B, the shortcut sheet). */
  win?: Window;
  /** Where a dialog opens when it is not the main page (a workspace window's own document). */
  doc?: Document;
  /** Settings and Getting started, which the shell opens. */
  ui?: { openSettings?: () => void; openGuide?: () => void };
}

/** What `run` returns: `false` when there was nothing to act on (no focused panel, no nth workspace), so a key is left alone. */
type Ran = void | false | Promise<unknown>;

export const COMMAND_GROUPS = ['Workspaces', 'Layout', 'New workspace', 'Windows', 'Project context', 'Local servers', 'View', 'App', 'Issues', 'Shared projects', 'Tools', 'Panels', 'Conversation'] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface Command {
  id: string;
  group: CommandGroup;
  label: string;
  about: string;
  args: z.ZodType<Record<string, unknown>>;
  /** Touches only the workspace and dock APIs: never sends, starts, grants or retargets (tested in commands.test.ts). */
  layoutOnly: boolean;
  run: (args: Record<string, unknown>, ctx: CommandContext) => Ran;
}

function def<S extends z.ZodObject>(c: { id: string; group: CommandGroup; label: string; about: string; args: S; layoutOnly: boolean; run: (args: z.output<S>, ctx: CommandContext) => Ran }): Command {
  return c as unknown as Command;
}

const none = z.strictObject({});
const wsId = z.string().regex(WS_ID_RE);
const panelArg = { panel: wsId.optional() };
const way = z.enum(['right', 'left', 'above', 'below']);
const panelType = z.string().regex(PANEL_TYPE_RE);

/** The focused panel of the command's window, the default when no panel is named. */
const focused = (ctx: CommandContext): string | undefined => ctx.target.api?.activePanel?.id;
const isWorkspaceWindow = (win: Window) => {
  try {
    return win.name.startsWith(WORKSPACE_WINDOW_PREFIX);
  } catch {
    return false;
  }
};

/** The interface scale and text size, saved at once and kept across restarts (ScaleControls.tsx's usePrefsPatch, outside React). */
function patchPrefs(p: PrefsPatch): void {
  const local: Partial<ShellPrefs> = {
    ...(p.uiScale !== undefined ? { uiScale: p.uiScale } : {}),
    ...(p.uiScaleMode !== undefined ? { uiScaleMode: p.uiScaleMode } : {}),
    ...(p.textScale !== undefined ? { textScale: p.textScale } : {}),
  };
  useWorkspaces.getState().setPrefs(local);
  void wsApi.prefs(p).catch((e) => useApp.getState().toast(`Not saved: ${(e as Error).message}`, 'warn'));
}

// ---------------------------------------------------------------- openers the shell registers

let paletteOpener: (() => void) | undefined;
export function setPaletteOpener(fn: (() => void) | undefined): void {
  paletteOpener = fn;
}
export function openPalette(): void {
  paletteOpener?.();
}

/** Opens the cheat sheet in the window used last (the palette's "Keyboard shortcuts" sends it). */
export const OPEN_SHORTCUTS = 'aos:shortcuts';
let shortcutsOpener: ((win: Window) => void) | undefined;
export function setShortcutsOpener(fn: ((win: Window) => void) | undefined): void {
  shortcutsOpener = fn;
}
/** The cheat sheet, in this window (the window used last when none is named). */
export function openShortcuts(win?: Window): void {
  shortcutsOpener?.(win ?? docks.lastWindow());
}

const CONVERSATIONS = ['conversation', 'shared-conversation'];

/**
 * Ctrl+Shift+M: the message box of the focused conversation panel, else of the first conversation panel in this window
 * (brought forward first). Only the cursor moves: nothing is typed or sent.
 */
export function focusComposer(ctrl: DockController): boolean {
  const api = ctrl.api;
  const records = ctrl.ws()?.panels ?? {};
  if (!api) return false;
  const isConv = (id: string) => CONVERSATIONS.includes(records[id]?.type ?? '');
  const active = api.activePanel && isConv(api.activePanel.id) ? api.activePanel : undefined;
  const panel = active ?? api.panels.find((p) => isConv(p.id));
  if (!panel) return false;
  if (!active) ctrl.focus(panel.id);
  const doc = panel.group?.element?.ownerDocument ?? (ctrl.win ?? window).document;
  const field = () => {
    const root = (panel as unknown as { view?: { content?: { element?: HTMLElement } } }).view?.content?.element;
    if (root?.isConnected) return root.querySelector<HTMLTextAreaElement>('.ag-composer textarea:not([disabled])');
    return doc.querySelector<HTMLTextAreaElement>(`.sw-panel[data-type="${records[panel.id]?.type}"] .ag-composer textarea:not([disabled])`);
  };
  const go = () => field()?.focus();
  // a panel just brought forward draws its body on the next frame
  if (active) go();
  else (doc.defaultView ?? window).requestAnimationFrame(go);
  return true;
}

/** "Save as template…": this arrangement as a starting point, named by the owner (templates.ts). */
export async function askSaveTemplate(workspaceId: string, name: string): Promise<void> {
  const r = await useApp.getState().ask({ title: 'Save as template', message: 'Saves which tools there are and where they sit, in both window shapes. Conversations, files, terminals and addresses aren’t saved, so each tool starts empty.', input: { label: 'Name', initial: name, required: true }, confirmLabel: 'Save template' });
  if (!r.ok || !r.value) return;
  await dock.flush();
  await saveAsTemplate(workspaceId, r.value);
}

/** Opens a workspace in a new window (from a menu); the main window keeps its own. */
export function openInWindow(workspaceId: string): void {
  void workspaceWindows.openWorkspace(workspaceId).then((w) => {
    if (w) useApp.getState().toast(`Opened “${w.ctrl.ws()?.name ?? 'the workspace'}” in a new window.`, 'ok');
  });
}

const workspaceNamed = (id: string) => useWorkspaces.getState().workspaces.find((w) => w.id === id);

// ---------------------------------------------------------------- the registry

export const COMMANDS: Command[] = [
  // workspaces
  def({ id: 'workspace.switch', group: 'Workspaces', label: 'Switch to a workspace', about: 'Shows the workspace in the command’s window.', args: z.strictObject({ workspace: wsId }), layoutOnly: true, run: (a, ctx) => ctx.target.switchTo(a.workspace) }),
  def({
    id: 'workspace.switch-nth',
    group: 'Workspaces',
    label: 'Switch to the nth workspace',
    about: 'The nth workspace of the navigation’s list (Ctrl+1 … Ctrl+9).',
    args: z.strictObject({ n: z.number().int().min(1).max(9) }),
    layoutOnly: true,
    run: (a, ctx) => {
      const w = useWorkspaces.getState().workspaces[a.n - 1];
      if (!w) return false;
      return ctx.target.switchTo(w.id);
    },
  }),
  def({
    id: 'workspace.rename',
    group: 'Workspaces',
    label: 'Rename a workspace…',
    about: 'Asks for the new name.',
    args: z.strictObject({ workspace: wsId }),
    layoutOnly: true,
    run: async (a) => {
      const ws = workspaceNamed(a.workspace);
      if (!ws) return;
      const r = await useApp.getState().ask({ title: 'Rename workspace', input: { label: 'Name', initial: ws.name, required: true }, confirmLabel: 'Rename' });
      if (r.ok && r.value) await dock.rename(ws.id, r.value);
    },
  }),
  def({ id: 'workspace.duplicate', group: 'Workspaces', label: 'Duplicate a workspace', about: 'A copy of the arrangement: the same references, never a second process.', args: z.strictObject({ workspace: wsId }), layoutOnly: true, run: (a) => dock.duplicate(a.workspace) }),
  def({
    id: 'workspace.save-template',
    group: 'Workspaces',
    label: 'Save a workspace as a template…',
    about: 'Its tools and where they sit, as a starting point. No conversation, file, terminal or address is kept.',
    args: z.strictObject({ workspace: wsId }),
    layoutOnly: true,
    run: (a) => {
      const ws = workspaceNamed(a.workspace);
      return ws ? askSaveTemplate(ws.id, ws.name) : undefined;
    },
  }),
  def({
    id: 'workspace.snapshot',
    group: 'Workspaces',
    label: 'Save a copy of this layout…',
    about: 'Asks for a name, suggesting `suggested`.',
    args: z.strictObject({ suggested: z.string().max(160).optional() }),
    layoutOnly: true,
    run: async (a) => {
      const r = await useApp.getState().ask({ title: 'Save a copy of this layout', input: { label: 'Name', initial: a.suggested ?? '', required: true }, confirmLabel: 'Save' });
      if (r.ok && r.value) await dock.snapshot(r.value);
    },
  }),
  def({ id: 'workspace.restore-snapshot', group: 'Workspaces', label: 'Restore a saved layout', about: 'Puts back the saved layout. Undo brings the current one back.', args: z.strictObject({ snapshot: wsId }), layoutOnly: true, run: (a) => dock.restoreSnapshot(a.snapshot) }),
  def({
    id: 'workspace.remove',
    group: 'Workspaces',
    label: 'Remove a workspace…',
    about: 'Asks first. Only the arrangement goes (Settings can restore it). Nothing it shows is touched.',
    args: z.strictObject({ workspace: wsId }),
    layoutOnly: true,
    run: async (a) => {
      const ws = workspaceNamed(a.workspace);
      if (!ws) return;
      const ok = await useApp.getState().confirm(`Remove “${ws.name}”?`, 'Only the layout is removed, and you can bring it back from Settings. Its projects, files, conversations, terminals and drafts are kept.', true);
      if (ok) await dock.remove(ws.id);
    },
  }),
  def({ id: 'workspace.export', group: 'Workspaces', label: 'Export arrangements…', about: 'Downloads the arrangements as a file.', args: z.strictObject({ workspaces: z.array(wsId).max(64) }), layoutOnly: false, run: (a) => void window.open(wsApi.exportUrl(a.workspaces), '_blank') }),
  def({ id: 'workspace.new', group: 'New workspace', label: 'New workspace from a starting point', about: 'A new arrangement from a template or a saved starting point. Nothing in it starts.', args: z.strictObject({ template: z.string().regex(WS_ID_RE).max(40), project: z.string().max(200).nullable().optional() }), layoutOnly: true, run: (a, ctx) => ctx.target.createFromTemplate(a.template, undefined, a.project ?? null) }),
  def({
    id: 'proposal.create',
    group: 'New workspace',
    label: 'Create a workspace from a proposal…',
    about: 'Shows who proposed it, why and its tools, then makes the workspace on your yes (fresh ids, every tool empty). Nothing starts, sends or is granted. Dismiss removes the proposal instead.',
    args: z.strictObject({ proposal: z.string().regex(/^wp_[a-z0-9]{6,32}$/), project: z.string().max(200).nullable().optional() }),
    layoutOnly: true,
    run: async (a, ctx) => {
      const p = proposals().find((x) => x.id === a.proposal);
      if (!p) return false;
      const tools = p.template.panels.map((x) => PANEL_TYPES.find((t) => t.type === x.type)?.title ?? x.type);
      const r = await useApp.getState().ask({
        title: `“${p.template.name}”, proposed by ${proposerName(p.proposedBy)}`,
        message: p.reason,
        details: { summary: `${tools.length} tool${tools.length === 1 ? '' : 's'}`, text: `${tools.join(', ')}.\nEach tool opens empty, with no conversations, files, terminals or addresses. Nothing starts and nothing is sent.` },
        choices: [{ id: 'create', label: 'Create workspace', primary: true }, { id: 'dismiss', label: 'Dismiss', danger: true }],
        ...(ctx.doc ? { doc: ctx.doc } : {}),
      });
      if (!r.ok) return;
      try {
        if (r.choice === 'dismiss') {
          await dismissProposal(p.id, p.revision);
          useApp.getState().toast(`Dismissed “${p.template.name}”.`, 'info');
          return;
        }
        const ws = await instantiateProposal(p.id, p.revision, a.project ?? null);
        useWorkspaces.getState().replaceWorkspace(ws);
        await ctx.target.switchTo(ws.id);
      } catch (e) {
        useApp.getState().toast(`“${p.template.name}”: ${(e as Error).message}`, 'warn');
      }
    },
  }),
  def({
    id: 'proposal.dismiss',
    group: 'New workspace',
    label: 'Dismiss a proposal…',
    about: 'Asks first. Removes the proposal and makes nothing.',
    args: z.strictObject({ proposal: z.string().regex(/^wp_[a-z0-9]{6,32}$/) }),
    layoutOnly: true,
    run: async (a) => {
      const p = proposals().find((x) => x.id === a.proposal);
      if (!p) return false;
      if (!(await useApp.getState().confirm(`Dismiss “${p.template.name}”?`, `Proposed by ${proposerName(p.proposedBy)}. Only the proposal is removed.`))) return;
      try {
        await dismissProposal(p.id, p.revision);
      } catch (e) {
        useApp.getState().toast(`“${p.template.name}”: ${(e as Error).message}`, 'warn');
      }
    },
  }),
  def({ id: 'workspace.set-project', group: 'Project context', label: 'Set the workspace project', about: 'The project panels that follow it show (null: none).', args: z.strictObject({ project: z.string().max(200).nullable() }), layoutOnly: true, run: (a, ctx) => ctx.target.setWorkspaceProject(a.project) }),
  // panels and the layout
  def({
    id: 'panel.split',
    group: 'Layout',
    label: 'Split the panel',
    about: 'A new group beside the panel, that way.',
    args: z.strictObject({ ...panelArg, direction: way }),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      dock.split(p, a.direction);
    },
  }),
  def({
    id: 'panel.float',
    group: 'Layout',
    label: 'Float or dock the panel',
    about: 'Floats a docked panel, docks a floating one.',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      dock.toggleFloat(p);
    },
  }),
  def({
    id: 'panel.popout',
    group: 'Layout',
    label: 'Move the panel to a new window',
    about: 'A panel window of its own.',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      return dock.popout(p);
    },
  }),
  def({
    id: 'panel.popout-group',
    group: 'Layout',
    label: 'Move the panel’s group to a new window',
    about: 'The panel and its tabs in a panel window.',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      return dock.popoutGroup(p);
    },
  }),
  def({
    id: 'panel.return-main',
    group: 'Layout',
    label: 'Move the panel to the main window',
    about: 'Back from a panel window.',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      dock.returnToMain(p);
    },
  }),
  def({
    id: 'panel.focus-toggle',
    group: 'Layout',
    label: 'Focus or restore the panel',
    about: 'Enlarges the panel, or restores the layout.',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (p) dock.toggleFocus(p);
      else ctx.target.toggleFocus(undefined);
    },
  }),
  def({
    id: 'panel.close',
    group: 'Layout',
    label: 'Close the panel',
    about: 'Closes the panel (Reopen brings it back).',
    args: z.strictObject(panelArg),
    layoutOnly: true,
    run: (a, ctx) => {
      const p = a.panel ?? focused(ctx);
      if (!p) return false;
      return dock.close(p);
    },
  }),
  def({
    id: 'panel.next-tab',
    group: 'Panels',
    label: 'Next tab in the group',
    about: '`back`: the previous one.',
    args: z.strictObject({ back: z.boolean().optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      const g = ctx.target.api?.activeGroup;
      if (!g || g.panels.length < 2) return false;
      const i = g.panels.findIndex((p) => p.id === g.activePanel?.id);
      const next = g.panels[(i + (a.back ? -1 : 1) + g.panels.length) % g.panels.length];
      if (next) ctx.target.focus(next.id);
    },
  }),
  def({ id: 'panel.focus-group', group: 'Layout', label: 'Move focus to the group that way', about: 'The neighbouring group of the window.', args: z.strictObject({ direction: way }), layoutOnly: true, run: (a, ctx) => ctx.target.focusGroup(a.direction) }),
  def({ id: 'layout.reopen-closed', group: 'Layout', label: 'Reopen closed panel', about: 'The panel closed last, where it was.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.reopenClosed() }),
  def({ id: 'layout.undo', group: 'Layout', label: 'Undo the last layout change', about: 'Layout history only, never a field’s text.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.undo() }),
  def({ id: 'layout.redo', group: 'Layout', label: 'Redo the layout change', about: 'Layout history only.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.redo() }),
  def({ id: 'layout.bring-back', group: 'Layout', label: 'Bring all panels back into this window', about: 'Docks every panel window back.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.bringBackPopouts() }),
  def({ id: 'layout.recover', group: 'Layout', label: 'Recover misplaced panels', about: 'Panels outside the screen come back into view.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.recover() }),
  def({ id: 'layout.tabs', group: 'Layout', label: 'Arrange every panel as tabs', about: 'One group, every panel a tab.', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.arrangeAsTabs() }),
  def({ id: 'layout.restack', group: 'Layout', label: 'Restack from the other arrangement', about: 'This window shape’s arrangement made again from the other one’s, turned (undo brings it back).', args: none, layoutOnly: true, run: (_a, ctx) => ctx.target.restackFromOther() }),
  def({
    id: 'tool.open',
    group: 'Tools',
    label: 'Open a tool',
    about: 'Goes to the tool, or opens it; `another` opens a second one, `floating` floats it, `window` gives it a window, `focus` brings it forward. Opening a tool never starts an agent.',
    args: z.strictObject({ type: panelType, another: z.boolean().optional(), floating: z.boolean().optional(), window: z.boolean().optional(), focus: z.boolean().optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      const id = ctx.target.open(a.type, {}, { ...(a.another || a.window ? { another: true } : {}), ...(a.floating ? { floating: true } : {}) });
      if (!id) return;
      if (a.window) return dock.popout(id);
      if (a.focus) ctx.target.focus(id);
    },
  }),
  // cockpit plan C7: the Local models panel (its own since 2026-11-22) on the walk, Set up a local model; opening it starts nothing
  def({
    id: 'local.setup',
    group: 'Tools',
    label: 'Set up a local model',
    about: 'Opens Local models on its step-by-step walk. The walk reads what is true on this PC; nothing is installed, downloaded or started until you click its button there.',
    args: none,
    layoutOnly: true,
    run: (_a, ctx) => {
      if (!moduleOn('local-models')) return false;
      const id = ctx.target.open('local-models', { localTab: 'setup' });
      if (id) ctx.target.focus(id);
    },
  }),
  def({
    id: 'library.favorite',
    group: 'Tools',
    label: 'Add or remove a favorite tool',
    about: 'Favorites stand first in the Panel Library.',
    args: z.strictObject({ type: panelType, on: z.boolean() }),
    layoutOnly: true,
    run: (a) => {
      const library = useWorkspaces.getState().prefs.library;
      const favorites = a.on ? [...library.favorites.filter((f) => f !== a.type), a.type] : library.favorites.filter((f) => f !== a.type);
      useWorkspaces.getState().setPrefs({ library: { ...library, favorites } });
      void wsApi.prefs({ library: { favorites } }).catch(() => undefined);
    },
  }),
  // the sidebar's tools (2026-12-21, nav-tools.ts): only what the sidebar lists changes
  def({ id: 'nav.tool', group: 'Tools', label: 'Keep a tool in the sidebar', about: 'Adds the tool to the sidebar, or takes it out. Its open panels stay as they are.', args: z.strictObject({ type: panelType, on: z.boolean() }), layoutOnly: true, run: (a) => keepNavTool(a.type, a.on) }),
  def({ id: 'nav.order', group: 'Tools', label: 'Set the sidebar’s tools', about: 'The whole list in order: standard places by id, other tools as tool:<type>. A standard place left out is taken out.', args: z.strictObject({ items: z.array(z.string().regex(NAV_ITEM_RE)).max(NAV_ITEMS_MAX) }), layoutOnly: true, run: (a) => setNavOrder(a.items) }),
  def({ id: 'nav.reset', group: 'Tools', label: 'Go back to the standard sidebar', about: 'The standard tools in their standard order.', args: none, layoutOnly: true, run: () => resetNav() }),
  def({ id: 'nav.edit', group: 'Tools', label: 'Edit the sidebar’s tools', about: 'Opens the list to add, remove and reorder tools.', args: none, layoutOnly: false, run: () => void window.dispatchEvent(new Event(EDIT_NAV_TOOLS)) }),
  // windows
  def({ id: 'window.open-workspace', group: 'Windows', label: 'Open a workspace in a new window', about: 'The main window keeps its own.', args: z.strictObject({ workspace: wsId }), layoutOnly: true, run: (a) => openInWindow(a.workspace) }),
  def({
    id: 'window.to-main',
    group: 'Windows',
    label: 'Show this workspace in the main window',
    about: 'The workspace window closes. Nothing in it stops.',
    args: z.strictObject({ window: z.string().max(80).optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      const name = a.window ?? (ctx.target.isMain ? undefined : ctx.target.name);
      if (!name) return false;
      return workspaceWindows.toMain(name);
    },
  }),
  def({
    id: 'window.close',
    group: 'Windows',
    label: 'Close this window',
    about: 'A workspace window. Nothing in it stops.',
    args: z.strictObject({ window: z.string().max(80).optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      const name = a.window ?? (ctx.target.isMain ? undefined : ctx.target.name);
      if (!name) return false;
      return workspaceWindows.close(name);
    },
  }),
  def({ id: 'window.preset-restore', group: 'Windows', label: 'Restore a window preset', about: 'The windows and what each shows, as the preset kept them.', args: z.strictObject({ preset: wsId }), layoutOnly: true, run: (a) => restorePreset(a.preset) }),
  def({
    id: 'window.preset-save',
    group: 'Windows',
    label: 'Save these windows as a preset…',
    about: 'Asks for a name.',
    args: none,
    layoutOnly: true,
    run: async (_a, ctx) => {
      const r = await useApp.getState().ask({ title: 'Save these windows as a preset', message: 'Saves what each window shows and where it sits on screen.', input: { label: 'Name', placeholder: 'Mission Control', required: true }, confirmLabel: 'Save', ...(ctx.doc ? { doc: ctx.doc } : {}) });
      if (r.ok && r.value) await saveCurrentAs(r.value);
    },
  }),
  def({ id: 'window.presets-manage', group: 'Windows', label: 'Manage window presets…', about: 'Opens the presets dialog.', args: none, layoutOnly: false, run: () => void window.dispatchEvent(new Event(OPEN_PRESETS)) }),
  // Local servers (wave 5 P2): Start runs the configured launcher at once; Stop asks first. Never layout-only.
  def({
    id: 'server.start',
    group: 'Local servers',
    label: 'Start a Local server',
    about: 'Runs its configured launcher.',
    args: z.strictObject({ server: z.string().max(120), label: z.string().max(160) }),
    layoutOnly: false,
    run: async (a) => {
      try {
        const s = await startLocalServer({ id: a.server });
        if (s) useApp.getState().toast(`Starting ${a.label}. It shows under Local servers in the navigation.`, 'info');
      } catch (e) {
        useApp.getState().toast(`Start ${a.label}: ${(e as Error).message}`, 'warn');
      }
    },
  }),
  def({
    id: 'server.stop',
    group: 'Local servers',
    label: 'Stop a Local server…',
    about: 'Asks first, then runs its own clean stop.',
    args: z.strictObject({ server: z.string().max(120), label: z.string().max(160) }),
    layoutOnly: false,
    run: async (a, ctx) => {
      try {
        const s = await stopLocalServer({ id: a.server, label: a.label }, ctx.doc);
        if (s) useApp.getState().toast(`Stopping ${a.label}.`, 'info');
      } catch (e) {
        useApp.getState().toast(`Stop ${a.label}: ${(e as Error).message}`, 'warn');
      }
    },
  }),
  // view
  def({ id: 'view.scale-auto', group: 'View', label: 'Interface scale: Automatic for this screen', about: 'Saved at once.', args: none, layoutOnly: true, run: () => patchPrefs({ uiScaleMode: 'auto' }) }),
  def({ id: 'view.scale', group: 'View', label: 'Interface scale', about: 'One of the scale presets, saved at once.', args: z.strictObject({ scale: z.number().refine((n) => (UI_SCALE_PRESETS as readonly number[]).includes(n), 'Not a scale preset') }), layoutOnly: true, run: (a) => patchPrefs({ uiScaleMode: 'fixed', uiScale: a.scale }) }),
  def({ id: 'view.text-size', group: 'View', label: 'Text size', about: 'One of the text size presets, saved at once.', args: z.strictObject({ scale: z.number().refine((n) => (TEXT_SCALE_PRESETS as readonly number[]).includes(n), 'Not a text size preset') }), layoutOnly: true, run: (a) => patchPrefs({ textScale: a.scale }) }),
  // themes (2026-11-20): appearance only. Opening Theme Studio is the Panel Library's own "Open Theme Studio" row; these
  // are the explicit acts: apply a saved theme where the row says, leave a preview, bring Signal back, the safe appearance
  def({ id: 'theme.apply', group: 'View', label: 'Apply a saved theme', about: 'Applies a saved theme to this window’s workspace, or to the application default when it shows none. Appearance only: no layout, agent or task changes.', args: z.strictObject({ theme: z.string().regex(THEME_ID_RE) }), layoutOnly: false, run: (a, ctx) => applyThemeHere(a.theme as string, ctx.target.wsId(), ctx.doc ?? ctx.win?.document ?? document) }),
  def({ id: 'theme.exit-preview', group: 'View', label: 'Exit theme preview', about: 'Ends a temporary theme preview in this window and shows the saved theme again. The draft stays in Theme Studio.', args: none, layoutOnly: false, run: (_a, ctx) => exitPreviewHere(ctx.doc ?? ctx.win?.document ?? document) }),
  def({ id: 'theme.restore-signal', group: 'View', label: 'Restore the Signal theme here', about: 'Applies Signal to whichever choice this window is showing: its own, its workspace’s or the application default.', args: none, layoutOnly: false, run: (_a, ctx) => restoreSignalHere(ctx.target.wsId(), ctx.doc ?? ctx.win?.document ?? document) }),
  def({ id: 'theme.safe', group: 'View', label: 'Safe appearance on or off', about: 'Shows Signal whatever theme is saved, until it is turned off or the app is closed. Nothing saved is changed.', args: none, layoutOnly: false, run: () => toggleSafeAppearance() }),
  def({
    id: 'view.toggle-navigation',
    group: 'View',
    label: 'Show or hide the navigation',
    about: 'In a workspace window, its header.',
    args: none,
    layoutOnly: true,
    run: (_a, ctx) => {
      const win = ctx.win ?? ctx.target.win ?? window;
      // a workspace window has no navigation: Ctrl+B there shows or hides that window's own header
      if (isWorkspaceWindow(win)) {
        win.document.documentElement.toggleAttribute('data-wswin-bare');
        return;
      }
      const library = useWorkspaces.getState().prefs.library;
      const open = !library.open;
      useWorkspaces.getState().setPrefs({ library: { ...library, open } });
      void wsApi.prefs({ library: { open } }).catch(() => undefined);
    },
  }),
  // the app (none layout-only: they open dialogs or other views)
  def({ id: 'app.palette', group: 'App', label: 'Command palette', about: 'Opens the palette in the window used last.', args: none, layoutOnly: false, run: () => openPalette() }),
  def({ id: 'app.shortcuts', group: 'App', label: 'Keyboard shortcuts', about: 'The cheat sheet, generated from this registry.', args: none, layoutOnly: false, run: (_a, ctx) => openShortcuts(ctx.win) }),
  def({ id: 'app.settings', group: 'App', label: 'Settings', about: 'Scale, backdrop, workspaces file.', args: none, layoutOnly: false, run: (_a, ctx) => (ctx.ui?.openSettings ? ctx.ui.openSettings() : false) }),
  def({ id: 'app.guide', group: 'App', label: 'Getting started', about: 'The guided tour.', args: none, layoutOnly: false, run: (_a, ctx) => (ctx.ui?.openGuide ? ctx.ui.openGuide() : false) }),
  def({ id: 'app.home', group: 'App', label: 'Home', about: 'The dashboard: the time, your threads, projects, to-do list and the news. Your workspaces stay as they are.', args: none, layoutOnly: true, run: () => dock.showHome() }),
  def({ id: 'app.integrations', group: 'App', label: 'Back up your projects', about: 'Opens Settings at Advanced: save your projects to a file, or bring them back from one.', args: none, layoutOnly: false, run: (_a, ctx) => { if (!ctx.ui?.openSettings) return false; rememberCategory('advanced'); return ctx.ui.openSettings(); } }),
  def({ id: 'app.memory', group: 'App', label: 'Memory review', about: 'Opens the memory review.', args: none, layoutOnly: false, run: () => useApp.getState().setModal({ kind: 'memory' }) }),
  def({ id: 'app.new-project', group: 'App', label: 'New project…', about: 'Opens the new project dialog.', args: none, layoutOnly: false, run: () => useApp.getState().setModal({ kind: 'new-project' }) }),
  def({ id: 'app.open-project', group: 'App', label: 'Open a project', about: 'A palette search result.', args: z.strictObject({ project: z.string().max(200) }), layoutOnly: false, run: (a) => useApp.getState().openProject(a.project) }),
  def({ id: 'app.open-session', group: 'App', label: 'Open a session', about: 'A palette search result: shows the session, sends nothing.', args: z.strictObject({ session: z.string().max(400) }), layoutOnly: false, run: (a) => useApp.getState().openAgents(null, a.session) }),
  // a match inside a conversation (upgrade plan 2.5): the conversation opens scrolled to that record, as Live Activity's does
  def({ id: 'app.open-conversation-at', group: 'App', label: 'Open a conversation at a record', about: 'A palette search result inside a conversation: shows the conversation at that record, sends nothing.', args: z.strictObject({ session: z.string().max(400), offset: z.number().int().min(0), event: z.string().max(80) }), layoutOnly: false, run: (a) => useApp.getState().openAgentAt(a.session, { offset: a.offset, eventId: a.event }) }),
  def({ id: 'app.open-note', group: 'App', label: 'Open a note', about: 'A palette search result, read-only.', args: z.strictObject({ path: z.string().max(1000) }), layoutOnly: false, run: (a) => useApp.getState().setModal({ kind: 'note', path: a.path }) }),
  // Issues and Releases (2026-11-19, package B1): opening an issue is a layout action; capture keeps a draft (the service's
  // drafts store) and files nothing until the person saves it. Neither is offered while the issues module is off.
  def({
    id: 'issue.open',
    group: 'Issues',
    label: 'Open an issue',
    about: 'Opens the issue, or goes to the panel already showing it. Changes nothing.',
    args: z.strictObject({ project: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/), issue: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/), key: z.string().max(20).optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      if (!moduleOn('issues')) return false;
      const id = ctx.target.open('issues', { issueProject: a.project, issueId: a.issue, ...(a.key ? { key: a.key } : {}) }, { context: { mode: 'pinned', projectId: a.project } });
      if (id) ctx.target.focus(id);
    },
  }),
  def({
    id: 'issue.capture',
    group: 'Issues',
    label: 'File an issue…',
    about: 'Quick capture, title first, in the workspace’s project. A draft is kept as you type and nothing is filed until you save it. Filing starts nothing.',
    args: z.strictObject({ project: z.string().max(200).nullable().optional() }),
    layoutOnly: false,
    run: (a, ctx) => {
      if (!moduleOn('issues')) return false;
      const project = a.project ?? ctx.target.ws()?.projectId ?? undefined;
      const d = newDraft(project ? { projectId: project } : {});
      const id = ctx.target.open('issues', { capture: d.id });
      if (id) ctx.target.focus(id);
    },
  }),
  // package F's two dialogs, from the palette (2026-11-20, package B2): the Issues panel opens (or the one showing the list
  // is focused) and opens the dialog; neither dialog changes anything until the owner presses its own button
  ...(['export', 'import'] as const).map((kind) => def({
    id: `issue.${kind}`,
    group: 'Issues',
    label: kind === 'export' ? 'Export issues as a bundle…' : 'Import results…',
    about: kind === 'export' ? 'Opens the export dialog in the Issues panel for the workspace’s project: you pick the issues and evidence. Exporting changes no issue.' : 'Opens the result import in the Issues panel: a result file is previewed first, and only the results you accept are applied.',
    args: z.strictObject({ project: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/).nullable().optional() }),
    layoutOnly: false,
    run: (a, ctx) => {
      if (!moduleOn('issues')) return false;
      const project = a.project ?? ctx.target.ws()?.projectId ?? undefined;
      const id = ctx.target.open('issues', {});
      if (!id) return false;
      ctx.target.focus(id);
      requestIssueDialog({ kind, panelId: id, ...(project ? { projectId: project } : {}) });
    },
  })),
  // new issues from a file (2026-11-20; server/issues/import-issues.ts): the Issues panel opens its import dialog; the file
  // names the project, so none is needed first, and the dialog adds nothing until the owner presses Add
  def({
    id: 'issue.import-file',
    group: 'Issues',
    label: 'Import issues from a file…',
    about: 'Opens the issue import in the Issues panel: an .aos-issues.json file is checked first, and only the items you select are added, each once, as imported issues. Nothing is verified, built or started.',
    args: none,
    layoutOnly: false,
    run: (_a, ctx) => {
      if (!moduleOn('issues')) return false;
      const id = ctx.target.open('issues', {});
      if (!id) return false;
      ctx.target.focus(id);
      requestIssueDialog({ kind: 'import-issues', panelId: id });
    },
  }),
  // Shared projects (2026-11-22, package 3A): opening a project is a layout action; Share and Paste invitation open the
  // panel with that dialog, which shares or joins nothing until the person presses its own button. None is offered while
  // the collaboration module is off.
  def({
    id: 'shared.open',
    group: 'Shared projects',
    label: 'Open a shared project',
    about: 'Opens the Shared projects panel on that project, or the list. Reads only.',
    args: z.strictObject({ project: z.string().regex(/^sp_[0-9a-f]{32}$/).optional() }),
    layoutOnly: true,
    run: (a, ctx) => {
      if (!moduleOn('collaboration')) return false;
      const id = ctx.target.open('shared-projects', a.project ? { view: 'projects', projectId: a.project } : {});
      if (!id) return false;
      // a directory panel already open takes the new parameters in open itself (dock.ts), so the project shows there too
      ctx.target.focus(id);
    },
  }),
  ...(['share', 'join'] as const).map((kind) => def({
    id: `shared.${kind}`,
    group: 'Shared projects',
    label: kind === 'share' ? 'Share a project…' : 'Paste an invitation…',
    about: kind === 'share' ? 'Opens Share a project: what sharing does first, then the share only when you click Share it. Shares nothing by itself.' : 'Opens Paste invitation: the invitation is looked at first, and nothing is joined until you click Join.',
    args: none,
    layoutOnly: false,
    run: (_a, ctx) => {
      if (!moduleOn('collaboration')) return false;
      const id = ctx.target.open('shared-projects', {});
      if (!id) return false;
      ctx.target.focus(id);
      requestCollab(kind === 'share' ? { kind: 'share' } : { kind: 'join' });
    },
  })),
  // a conversation: only the cursor moves
  def({ id: 'conversation.focus-composer', group: 'Conversation', label: 'Type in the conversation', about: 'Moves the cursor to the focused conversation’s message box, else the first one. Nothing is typed or sent.', args: none, layoutOnly: true, run: (_a, ctx) => (focusComposer(ctx.target) ? undefined : false) }),
];

export const COMMANDS_BY_ID: ReadonlyMap<string, Command> = new Map(COMMANDS.map((c) => [c.id, c]));

// ---------------------------------------------------------------- invoking

export type Invoked = { ok: true; handled: boolean } | { ok: false; error: string };

function problem(id: string, error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return `${id}: the arguments are not valid.`;
  if (first.code === 'unrecognized_keys') return `${id}: unknown argument${first.keys.length === 1 ? '' : 's'} ${first.keys.map((k) => `“${k}”`).join(', ')}.`;
  return `${id}: ${first.path.length ? `“${first.path.join('.')}”: ` : ''}${first.message}`;
}

/** The command's arguments checked: unknown names and wrong types refused, before any default applies. */
export function checkArgs(id: string, raw: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const c = COMMANDS_BY_ID.get(id);
  if (!c) return { ok: false, error: `Unknown command “${id}”.` };
  const parsed = c.args.safeParse(raw ?? {});
  return parsed.success ? { ok: true, args: parsed.data } : { ok: false, error: problem(id, parsed.error) };
}

/**
 * Runs a command by id. Unknown commands, unknown arguments and wrongly typed ones are refused before the command runs (so
 * before any default to the focused panel). `handled` is false when there was nothing to act on: a key then stays the
 * key's own.
 */
export function invoke(id: string, raw: unknown, ctx: CommandContext): Invoked {
  const checked = checkArgs(id, raw);
  if (!checked.ok) return checked;
  const r = COMMANDS_BY_ID.get(id)!.run(checked.args, ctx);
  if (r instanceof Promise) void r;
  return { ok: true, handled: r !== false };
}

/** A menu entry that runs a registry command (the menus never hold a closure of their own). */
export function menuItem(cmd: string, args: Record<string, unknown> | undefined, ctx: CommandContext | (() => CommandContext), entry: Omit<MenuItem, 'onSelect' | 'items'>): MenuItem {
  return { ...entry, onSelect: () => void invoke(cmd, args ?? {}, typeof ctx === 'function' ? ctx() : ctx) };
}

// ---------------------------------------------------------------- the palette's entries

/** One palette row: a registry command with its arguments, and how the row reads. */
export interface PaletteEntry {
  id: string;
  cmd: string;
  args?: Record<string, unknown>;
  group: string;
  label: string;
  hint?: string;
  /** `ws:<workspace icon>`, `panel:<type>`, or one of the palette's own icon names. */
  icon?: string;
  disabled?: boolean;
}

export interface PaletteInput {
  workspaces: Array<Pick<WorkspaceRecord, 'id' | 'name' | 'icon' | 'projectId' | 'portraitLayout'>>;
  activeId?: string;
  snapshots: Array<Pick<WorkspaceSnapshot, 'id' | 'name' | 'workspaceId'>>;
  history: { canUndo: boolean; canRedo: boolean };
  closed: Array<{ title: string }>;
  presets: Array<Pick<WindowPreset, 'id' | 'name' | 'windows'>>;
  starts: StartingPoint[];
  /** Starting points agents proposed (templates.ts proposals), listed after the others. */
  proposed?: Array<{ id: string; name: string; proposedBy: string }>;
  projects: Array<{ id: string; name: string }>;
  servers: ServerCommand[];
  panelTypes: Array<{ type: string; title: string }>;
  /** The kinds of panel open in the active workspace: "Open another X" is listed only for these. */
  openTypes?: string[];
  isMain: boolean;
  /** Whether the Issues module is on (its rows are offered only then). */
  issues?: boolean;
  /** Whether the collaboration module is on (Shared projects' rows are offered only then). */
  shared?: boolean;
  /** Whether the Local models module is on (Set up a local model is offered only then). */
  localModels?: boolean;
  /** The saved themes, for the rows that apply one. */
  themes?: Array<{ id: string; name: string }>;
  /** Whether the palette's window is showing a temporary theme preview ("Exit theme preview" is offered only then). */
  themePreview?: boolean;
  arrangement: 'landscape' | 'portrait';
  hasActivePanel: boolean;
  windowOf: (workspaceId: string) => string | undefined;
}

export const PALETTE_GROUP_ORDER = ['Workspaces', 'Layout', 'New workspace', 'Windows', 'Project context', 'Local servers', 'View', 'App', 'Issues', 'Shared projects', 'Tools'];

/** The palette's command rows, in its group order; the search results come from `searchEntries`. */
export function paletteEntries(i: PaletteInput): PaletteEntry[] {
  const ws = i.workspaces.find((w) => w.id === i.activeId);
  const list: PaletteEntry[] = [];
  const add = (e: PaletteEntry) => list.push(e);
  const panel = (id: string, cmd: string, label: string, args?: Record<string, unknown>, hint?: string) => add({ id, cmd, ...(args ? { args } : {}), group: 'Layout', label, ...(hint ? { hint } : {}), disabled: !i.hasActivePanel });
  // the empty palette starts with the workspaces and the layout (2026-11-03); the tools ("Open X") come last
  i.workspaces.forEach((w, n) => {
    const hint = i.windowOf(w.id) ?? (n < 9 ? `Ctrl+${n + 1}` : undefined);
    if (w.id !== i.activeId) add({ id: `ws-${w.id}`, cmd: 'workspace.switch', args: { workspace: w.id }, group: 'Workspaces', label: `Switch to ${w.name}`, ...(hint ? { hint } : {}), icon: `ws:${w.icon ?? ''}` });
  });
  panel('split-right', 'panel.split', 'Split the panel right', { direction: 'right' }, 'Ctrl+Alt+→');
  panel('split-down', 'panel.split', 'Split the panel down', { direction: 'below' }, 'Ctrl+Alt+↓');
  panel('split-left', 'panel.split', 'Split the panel left', { direction: 'left' }, 'Ctrl+Alt+←');
  panel('split-up', 'panel.split', 'Split the panel up', { direction: 'above' }, 'Ctrl+Alt+↑');
  panel('float', 'panel.float', 'Float or dock the panel');
  panel('popout', 'panel.popout', 'Move the panel to a new window');
  panel('popout-group', 'panel.popout-group', 'Move the panel’s group to a new window');
  panel('return-main', 'panel.return-main', 'Move the panel to the main window');
  panel('focus', 'panel.focus-toggle', 'Focus or restore the panel', undefined, 'Ctrl+Shift+Enter');
  panel('close', 'panel.close', 'Close the panel', undefined, 'Ctrl+Shift+W');
  add({ id: 'reopen', cmd: 'layout.reopen-closed', group: 'Layout', label: i.closed.length ? `Reopen closed panel (${i.closed[0]!.title})` : 'Reopen closed panel', hint: 'Ctrl+Shift+T', disabled: !i.closed.length || !ws });
  add({ id: 'undo', cmd: 'layout.undo', group: 'Layout', label: 'Undo the last layout change', disabled: !i.history.canUndo });
  add({ id: 'redo', cmd: 'layout.redo', group: 'Layout', label: 'Redo the layout change', disabled: !i.history.canRedo });
  add({ id: 'bring-back', cmd: 'layout.bring-back', group: 'Layout', label: 'Bring all panels back into this window', disabled: !ws });
  add({ id: 'nav-edit', cmd: 'nav.edit', group: 'Tools', label: 'Edit the sidebar’s tools…' });
  add({ id: 'recover', cmd: 'layout.recover', group: 'Layout', label: 'Recover misplaced panels', disabled: !ws });
  add({ id: 'tabs', cmd: 'layout.tabs', group: 'Layout', label: 'Arrange every panel as tabs', disabled: !ws });
  // several windows (2026-11-03): workspaces in windows of their own, and named sets of windows
  for (const w of i.workspaces) if (w.id !== i.activeId && !i.windowOf(w.id)) add({ id: `win-${w.id}`, cmd: 'window.open-workspace', args: { workspace: w.id }, group: 'Windows', label: `Open ${w.name} in a new window`, icon: 'window' });
  if (!i.isMain) {
    add({ id: 'win-to-main', cmd: 'window.to-main', group: 'Windows', label: 'Show this workspace in the main window' });
    add({ id: 'win-close', cmd: 'window.close', group: 'Windows', label: 'Close this window' });
  }
  for (const p of i.presets) add({ id: `wp-${p.id}`, cmd: 'window.preset-restore', args: { preset: p.id }, group: 'Windows', label: `Restore window preset “${p.name}”`, hint: `${1 + p.windows.length} windows`, icon: 'preset' });
  add({ id: 'wp-save', cmd: 'window.preset-save', group: 'Windows', label: 'Save these windows as a preset…' });
  add({ id: 'wp-manage', cmd: 'window.presets-manage', group: 'Windows', label: 'Manage window presets…' });
  if (ws) add({ id: 'restack', cmd: 'layout.restack', group: 'Layout', label: i.arrangement === 'portrait' ? 'Restack from the landscape arrangement' : 'Restack from the portrait arrangement', disabled: i.arrangement === 'landscape' && !ws.portraitLayout });
  // The owner’s saved starting points first, then Coordinate, Build, Empty and the rest (Team only when a team exists)
  for (const t of i.starts) add({ id: `new-${t.id}`, cmd: 'workspace.new', args: { template: t.id, project: ws?.projectId ?? null }, group: 'New workspace', label: `New workspace: ${t.name}`, ...(t.user ? { hint: 'yours' } : {}), icon: 'layout' });
  for (const p of i.proposed ?? []) add({ id: `prop-${p.id}`, cmd: 'proposal.create', args: { proposal: p.id, project: ws?.projectId ?? null }, group: 'New workspace', label: `Proposed: ${p.name}…`, hint: `by ${p.proposedBy}`, icon: 'layout' });
  if (ws) {
    add({ id: 'rename', cmd: 'workspace.rename', args: { workspace: ws.id }, group: 'Workspaces', label: `Rename “${ws.name}”…` });
    add({ id: 'dup', cmd: 'workspace.duplicate', args: { workspace: ws.id }, group: 'Workspaces', label: `Duplicate “${ws.name}”` });
    add({ id: 'save-template', cmd: 'workspace.save-template', args: { workspace: ws.id }, group: 'Workspaces', label: `Save “${ws.name}” as a template…` });
    add({ id: 'snapshot', cmd: 'workspace.snapshot', args: { suggested: `${ws.name} snapshot` }, group: 'Workspaces', label: 'Save a copy of this layout…' });
    for (const s of i.snapshots.filter((x) => x.workspaceId === ws.id).slice(0, 12)) add({ id: `snap-${s.id}`, cmd: 'workspace.restore-snapshot', args: { snapshot: s.id }, group: 'Workspaces', label: `Restore saved layout “${s.name}”` });
    add({ id: 'proj-none', cmd: 'workspace.set-project', args: { project: null }, group: 'Project context', label: 'Workspace project: none', disabled: !ws.projectId });
    for (const p of i.projects) add({ id: `proj-${p.id}`, cmd: 'workspace.set-project', args: { project: p.id }, group: 'Project context', label: `Workspace project: ${p.name}`, icon: 'project', disabled: ws.projectId === p.id });
  }
  // Local servers (wave 5 P2, 2026-11-05): the same Start and Stop as the rail and the conversation's block
  for (const c of i.servers) add({ id: c.id, cmd: c.action === 'start' ? 'server.start' : 'server.stop', args: { server: c.server.id, label: c.server.label }, group: 'Local servers', label: c.label, hint: c.hint, icon: c.action === 'start' ? 'play' : 'stop', disabled: c.disabled });
  // interface scale and text size (2026-10-11): each saved at once and kept across restarts
  add({ id: 'scale-auto', cmd: 'view.scale-auto', group: 'View', label: 'Interface scale: Automatic for this screen' });
  for (const z of UI_SCALE_PRESETS) add({ id: `scale-${z}`, cmd: 'view.scale', args: { scale: z }, group: 'View', label: `Interface scale: ${Math.round(z * 100)}%` });
  for (const z of TEXT_SCALE_PRESETS) add({ id: `text-${z}`, cmd: 'view.text-size', args: { scale: z }, group: 'View', label: `Text size: ${z === 1 ? 'Normal' : `${Math.round(z * 100)}%`}` });
  // themes: choosing one here applies it (to this workspace, or the default with none open); editing is Theme Studio's
  for (const t of i.themes ?? []) add({ id: `theme-${t.id}`, cmd: 'theme.apply', args: { theme: t.id }, group: 'View', label: `Apply theme: ${t.name}`, hint: ws ? 'this workspace' : 'application default' });
  add({ id: 'theme-exit-preview', cmd: 'theme.exit-preview', group: 'View', label: 'Exit theme preview', disabled: !i.themePreview });
  add({ id: 'theme-restore-signal', cmd: 'theme.restore-signal', group: 'View', label: 'Restore the Signal theme here' });
  add({ id: 'theme-safe', cmd: 'theme.safe', group: 'View', label: 'Safe appearance on or off', hint: 'Ctrl+Alt+Shift+0' });
  add({ id: 'home', cmd: 'app.home', group: 'App', label: 'Home', disabled: !ws });
  add({ id: 'settings', cmd: 'app.settings', group: 'App', label: 'Settings' });
  add({ id: 'getting-started', cmd: 'app.guide', group: 'App', label: 'Getting started', icon: 'guide' });
  add({ id: 'shortcuts', cmd: 'app.shortcuts', group: 'App', label: 'Keyboard shortcuts', hint: 'Ctrl+/', icon: 'keys' });
  add({ id: 'integrations', cmd: 'app.integrations', group: 'App', label: 'Back up your projects' });
  add({ id: 'memory-review', cmd: 'app.memory', group: 'App', label: 'Memory review' });
  add({ id: 'new-project', cmd: 'app.new-project', group: 'App', label: 'New project…' });
  if (i.issues) add({ id: 'issue-capture', cmd: 'issue.capture', args: { project: ws?.projectId ?? null }, group: 'Issues', label: 'File an issue…', icon: 'panel:issues', disabled: !ws && !i.workspaces.length });
  if (i.issues) {
    add({ id: 'issue-export', cmd: 'issue.export', args: { project: ws?.projectId ?? null }, group: 'Issues', label: 'Export issues as a bundle…', icon: 'panel:issues', disabled: !ws });
    add({ id: 'issue-import', cmd: 'issue.import', args: { project: ws?.projectId ?? null }, group: 'Issues', label: 'Import results…', icon: 'panel:issues', disabled: !ws });
    add({ id: 'issue-import-file', cmd: 'issue.import-file', group: 'Issues', label: 'Import issues from a file…', icon: 'panel:issues', disabled: !ws && !i.workspaces.length });
  }
  if (i.shared) {
    add({ id: 'shared-share', cmd: 'shared.share', group: 'Shared projects', label: 'Share a project…', icon: 'panel:shared-projects', disabled: !ws && !i.workspaces.length });
    add({ id: 'shared-join', cmd: 'shared.join', group: 'Shared projects', label: 'Paste an invitation…', icon: 'panel:shared-projects', disabled: !ws && !i.workspaces.length });
  }
  if (i.localModels) add({ id: 'local-setup', cmd: 'local.setup', group: 'Tools', label: 'Set up a local model', icon: 'panel:local-models', disabled: !ws && !i.workspaces.length });
  // "Open another X" is offered once an X is open in the workspace (2026-11-09: listed for every tool, it doubled the
  // Tools group). A caller that does not say what is open gets the row for every tool, as before.
  const openTypes = i.openTypes ? new Set(i.openTypes) : undefined;
  for (const t of i.panelTypes) {
    // from Home (no workspace up) a tool still opens: the last workspace comes back first (dock.ts open)
    add({ id: `open-${t.type}`, cmd: 'tool.open', args: { type: t.type }, group: 'Tools', label: `Open ${t.title}`, icon: `panel:${t.type}`, disabled: !ws && !i.workspaces.length });
    if (!openTypes || openTypes.has(t.type)) add({ id: `another-${t.type}`, cmd: 'tool.open', args: { type: t.type, another: true }, group: 'Tools', label: `Open another ${t.title}`, icon: `panel:${t.type}`, disabled: !ws });
  }
  // one heading per group, in this order (a stable sort keeps each group's own order)
  return list.sort((a, b) => PALETTE_GROUP_ORDER.indexOf(a.group) - PALETTE_GROUP_ORDER.indexOf(b.group));
}

/** The palette's search results (projects, sessions, vault notes), as registry commands too. */
export function searchEntries(found: { projects: Array<{ id: string; name: string }>; agents: Array<{ key: string; title: string; state?: string }>; notes: Array<{ path: string; title: string }> } | undefined): PaletteEntry[] {
  const out: PaletteEntry[] = [];
  for (const p of found?.projects.slice(0, 5) ?? []) out.push({ id: `fp-${p.id}`, cmd: 'app.open-project', args: { project: p.id }, group: 'Projects', label: p.name, icon: 'project' });
  for (const a of found?.agents.slice(0, 6) ?? []) out.push({ id: `fa-${a.key}`, cmd: 'app.open-session', args: { session: a.key }, group: 'Sessions', label: a.title, ...(a.state ? { hint: a.state } : {}), icon: 'bot' });
  for (const n of found?.notes.slice(0, 6) ?? []) out.push({ id: `fn-${n.path}`, cmd: 'app.open-note', args: { path: n.path }, group: 'Your notes', label: n.title, hint: n.path, icon: 'note' });
  return out;
}

/** Issues matching the palette's words (2026-11-19, package B1), each opening that issue; only while the module is on. */
export function issueEntries(found: { items: Array<Pick<IssueListItem, 'id' | 'projectId' | 'projectName' | 'key' | 'title' | 'status'>> } | undefined): PaletteEntry[] {
  return (found?.items ?? []).slice(0, 6).map((i) => ({ id: `fi-${i.projectId}-${i.id}`, cmd: 'issue.open', args: { project: i.projectId, issue: i.id, key: i.key }, group: 'Issues', label: `${i.key} ${i.title}`, hint: `${i.projectName} · ${i.status}`, icon: 'panel:issues' }));
}

/** Who said a matched line, in the palette's words. */
const whoSaid = (h: Pick<ConversationHit, 'role' | 'from'>) => (h.from ? h.from : h.role === 'user' ? 'You' : h.role === 'assistant' ? 'Agent' : 'System');

/**
 * Matches inside conversations (upgrade plan 2.5), after the other search results: who said it and a piece around the
 * words, the conversation's title as the hint, each opening the conversation at that record. A last row, which does
 * nothing, says plainly where the scan stopped (or that nothing matched in what it read).
 */
export function conversationEntries(found: ConversationResults | undefined): PaletteEntry[] {
  // with no conversation searched there is nothing to say, so the section is left out (UI package 2)
  if (!found || (!found.hits.length && !found.scan.searched)) return [];
  const out: PaletteEntry[] = found.hits.slice(0, 12).map((h) => ({ id: `fc-${h.key}-${h.locator.eventId}`, cmd: 'app.open-conversation-at', args: { session: h.key, offset: h.locator.offset, event: h.locator.eventId }, group: 'In conversations', label: `${whoSaid(h)}: ${h.snippet}`, hint: h.title, icon: 'bot' }));
  const words = scanWords(found.scan);
  // "nothing said" only once the query means something (three letters, ui/search.tsx), as the palette's own line
  const none = found.hits.length || !saysNothingFound(found.q) ? '' : `Nothing said in ${found.scan.searched === 1 ? 'the one conversation' : `the ${found.scan.searched} conversations`} searched matches.`;
  if (words || none) out.push({ id: 'fc-scan', cmd: 'app.palette', group: 'In conversations', label: [none, words].filter(Boolean).join(' '), disabled: true });
  return out;
}

// ---------------------------------------------------------------- keyboard shortcuts

/** The parts of a key event a binding reads. */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  getModifierState?: (k: string) => boolean;
}

/**
 * One keyboard shortcut (or a mouse gesture drawn elsewhere, which has no `match`): the command it runs and how the sheet
 * reads. By default a shortcut never takes a key from a terminal, never acts while a dialog is open and never acts while
 * text is being typed; `inTerminal`, `withModal` and `whileTyping` lift that for the ones that always did.
 */
export interface KeyBinding {
  keys: string;
  group: string;
  what: string;
  note?: string;
  cmd: string;
  /** The command's arguments when this is the key pressed, else undefined. */
  match?: (e: KeyLike) => Record<string, unknown> | undefined;
  inTerminal?: boolean;
  withModal?: boolean;
  whileTyping?: boolean;
}

const ctrlOf = (e: KeyLike) => e.ctrlKey || e.metaKey;
const plainCtrl = (e: KeyLike) => ctrlOf(e) && !e.shiftKey && !e.altKey;
const ctrlShift = (e: KeyLike) => ctrlOf(e) && e.shiftKey && !e.altKey;
const ARROWS: Record<string, 'right' | 'left' | 'above' | 'below'> = { ArrowRight: 'right', ArrowLeft: 'left', ArrowUp: 'above', ArrowDown: 'below' };
// the key's place as well as its character: Ctrl+Alt+Z is the same key on QWERTZ layouts
const letterOf = (e: KeyLike) => /^Key([A-Z])$/.exec(e.code ?? '')?.[1]?.toLowerCase() ?? e.key.toLowerCase();
// AltGr arrives as Ctrl+Alt: with it held, a letter is a character being typed
const altGr = (e: KeyLike) => typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
const when = (ok: boolean, args: Record<string, unknown> = {}) => (ok ? args : undefined);

export const KEY_BINDINGS: KeyBinding[] = [
  { keys: 'Ctrl+K', group: 'Commands', what: 'Command palette', cmd: 'app.palette', withModal: true, whileTyping: true, match: (e) => when(plainCtrl(e) && e.key.toLowerCase() === 'k') },
  { keys: 'Ctrl+Shift+P', group: 'Commands', what: 'Command palette', note: 'also inside a terminal', cmd: 'app.palette', inTerminal: true, withModal: true, whileTyping: true, match: (e) => when(ctrlShift(e) && e.key.toLowerCase() === 'p') },
  { keys: 'Ctrl+Alt+Shift+0', group: 'Commands', what: 'Safe appearance: show Signal whatever theme is saved', note: 'works anywhere, even if a theme can’t be read', cmd: 'theme.safe', inTerminal: true, withModal: true, whileTyping: true, match: (e) => when(ctrlOf(e) && e.shiftKey && e.altKey && (e.code === 'Digit0' || e.key === '0' || e.key === ')')) },
  { keys: 'Ctrl+/', group: 'Commands', what: 'These keyboard shortcuts', cmd: 'app.shortcuts', match: (e) => when(plainCtrl(e) && (e.key === '/' || e.code === 'Slash')) },
  { keys: 'Ctrl+Shift+W', group: 'Panels', what: 'Close the panel', cmd: 'panel.close', whileTyping: true, match: (e) => when(ctrlShift(e) && e.key.toLowerCase() === 'w') },
  { keys: 'Ctrl+Shift+T', group: 'Panels', what: 'Reopen the last closed panel', cmd: 'layout.reopen-closed', whileTyping: true, match: (e) => when(ctrlShift(e) && e.key.toLowerCase() === 't') },
  { keys: 'Ctrl+Shift+Enter', group: 'Panels', what: 'Focus (enlarge) the panel, or restore the layout', cmd: 'panel.focus-toggle', whileTyping: true, match: (e) => when(ctrlShift(e) && e.key === 'Enter') },
  { keys: 'Ctrl+Tab', group: 'Panels', what: 'Next tab in the group', note: 'Ctrl+Shift+Tab: the previous one', cmd: 'panel.next-tab', whileTyping: true, match: (e) => when(ctrlOf(e) && !e.altKey && e.key === 'Tab', e.shiftKey ? { back: true } : {}) },
  { keys: 'Ctrl+Shift+M', group: 'Panels', what: 'Type in the conversation', note: 'the focused conversation’s message box, else the first one', cmd: 'conversation.focus-composer', whileTyping: true, match: (e) => when(ctrlShift(e) && e.key.toLowerCase() === 'm') },
  { keys: 'Double-click a tab', group: 'Panels', what: 'Focus (enlarge) it, or restore the layout', cmd: 'panel.focus-toggle' },
  { keys: 'Middle-click a tab', group: 'Panels', what: 'Close it', cmd: 'panel.close' },
  { keys: 'Ctrl+Alt+Arrow', group: 'Layout', what: 'Split the panel that way', cmd: 'panel.split', match: (e) => (ctrlOf(e) && e.altKey && !e.shiftKey && ARROWS[e.key] ? { direction: ARROWS[e.key] } : undefined) },
  { keys: 'Ctrl+Alt+Shift+Arrow', group: 'Layout', what: 'Move focus to the group that way', cmd: 'panel.focus-group', match: (e) => (ctrlOf(e) && e.altKey && e.shiftKey && ARROWS[e.key] ? { direction: ARROWS[e.key] } : undefined) },
  { keys: 'Ctrl+Alt+Z', group: 'Layout', what: 'Undo the last layout change', cmd: 'layout.undo', match: (e) => when(ctrlOf(e) && e.altKey && !e.shiftKey && !altGr(e) && letterOf(e) === 'z') },
  { keys: 'Ctrl+Alt+Y', group: 'Layout', what: 'Redo the layout change', cmd: 'layout.redo', match: (e) => when(ctrlOf(e) && e.altKey && !e.shiftKey && !altGr(e) && letterOf(e) === 'y') },
  {
    keys: 'Ctrl+1 … Ctrl+9',
    group: 'Workspaces and windows',
    what: 'Switch to the nth workspace of the navigation’s list',
    cmd: 'workspace.switch-nth',
    // the key's place, not its character: Ctrl+1 is the same key on layouts where the digits need Shift
    match: (e) => {
      const nth = /^Digit([1-9])$/.exec(e.code ?? '')?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : undefined);
      return plainCtrl(e) && nth ? { n: Number(nth) } : undefined;
    },
  },
  { keys: 'Ctrl+B', group: 'Workspaces and windows', what: 'Show or hide the navigation', note: 'in a workspace window, the header', cmd: 'view.toggle-navigation', match: (e) => when(plainCtrl(e) && e.key.toLowerCase() === 'b') },
];

/** The binding a key event is, with its command's arguments (undefined: no shortcut). */
export function bindingFor(e: KeyLike): { binding: KeyBinding; args: Record<string, unknown> } | undefined {
  for (const binding of KEY_BINDINGS) {
    const args = binding.match?.(e);
    if (args) return { binding, args };
  }
  return undefined;
}

export interface Shortcut {
  keys: string;
  what: string;
  /** Said beside it in the cheat sheet. */
  note?: string;
}

/** The cheat sheet, generated from the bindings in their order (Shell.tsx, "Keyboard shortcuts" in the palette). */
export const SHORTCUTS: Array<{ group: string; items: Shortcut[] }> = KEY_BINDINGS.reduce<Array<{ group: string; items: Shortcut[] }>>((out, b) => {
  let g = out.find((x) => x.group === b.group);
  if (!g) out.push((g = { group: b.group, items: [] }));
  g.items.push({ keys: b.keys, what: b.what, ...(b.note ? { note: b.note } : {}) });
  return out;
}, []);
