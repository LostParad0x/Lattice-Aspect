import { MODULES, type ModuleId } from '@shared/modules';

/**
 * The Settings window's map (2026-11-12; the owner: "fix the setting panel and make it more user friendly", then "Yes, that
 * layout" and "Yes, build it" for the two-pane mock): the categories in the order the left pane lists them, the one lead
 * sentence each page opens with, and every setting with the words the search matches. Pure data, read by the window
 * (SettingsWindow.tsx) and the tests; it changes nothing by itself.
 *
 * A setting is listed once, under exactly one category. Its id is the row's data-setting attribute on the page, so a
 * search hit can bring the row into view. A category of an optional module is listed only while the module is on.
 */

export type CategoryId = 'start' | 'appearance' | 'workspaces' | 'agents' | 'notes' | 'usage' | 'notifications' | 'issues' | 'remote' | 'modules' | 'advanced' | 'about';

export interface SettingsCategory {
  id: CategoryId;
  title: string;
  /** The one sentence under the page's title. */
  lead: string;
  /** Listed while any of these modules is on; a category without modules is always listed. */
  modules?: readonly ModuleId[];
  /** Which block of the left pane it sits in; a small gap separates the blocks (as the mock). */
  block: 0 | 1 | 2;
}

export const CATEGORIES: readonly SettingsCategory[] = [
  { id: 'start', title: 'Getting started', block: 0, lead: 'The first-start setup, the tour, and how much of the app is shown while you learn it.' },
  { id: 'appearance', title: 'Appearance', block: 0, lead: 'How the app looks on this screen. Changes apply right away.' },
  { id: 'workspaces', title: 'Workspaces', block: 0, lead: 'Where new tools open, the starting points you saved, and what you can restore, import or open things with.' },
  { id: 'agents', title: 'Agents and access', block: 1, lead: 'What your agents can read from your notes, and what a new agent starts with. Agents you already have don’t change.' },
  { id: 'notes', title: 'Notes and memory', block: 1, lead: 'Where your notes are, which of their folders can be edited here, and how changes your agents suggest reach your notes.' },
  { id: 'usage', title: 'Usage', block: 1, lead: 'Each AI tool’s usage is read with the sign-in that tool already has on this PC. Each one is off until you turn it on.' },
  { id: 'notifications', title: 'Notifications', block: 1, modules: ['notifications'], lead: 'Which Windows notifications Lattice Aspect shows, and a test button.' },
  { id: 'issues', title: 'Issues and Releases', block: 1, modules: ['issues'], lead: 'The issues drop folder, where other AI tools on this PC can leave new issues for the board.' },
  { id: 'remote', title: 'Remote and voice', block: 2, modules: ['remote', 'voice'], lead: 'Remote access for your own devices, and voice calls. Each shows while it’s turned on in Modules.' },
  { id: 'modules', title: 'Modules', block: 2, lead: 'Parts of Lattice Aspect you can turn off. A change takes effect the next time it starts.' },
  { id: 'advanced', title: 'Advanced', block: 2, lead: 'Things you won’t need often: saving and loading your workspaces and projects, recovering misplaced panels, and how agents start.' },
  { id: 'about', title: 'About', block: 2, lead: 'Version, source code and licence for this copy of Lattice Aspect.' },
];

export interface SettingEntry {
  /** The row's data-setting attribute. */
  id: string;
  category: CategoryId;
  name: string;
  /** What the search shows under the name: one plain line. */
  hint: string;
  /** Other words someone might search for. */
  keywords?: readonly string[];
  /** Shown only while this module is on (inside a category that holds more than one module's settings). */
  module?: ModuleId;
  /** Shown only in some setups: the desktop window ('desktop'), or when the setup can be opened again ('setup'). */
  needs?: 'desktop' | 'setup';
}

export const SETTINGS: readonly SettingEntry[] = [
  // Getting started
  { id: 'setup', category: 'start', needs: 'setup', name: 'First-start setup', hint: 'Your notes folder, your AI tools and your first project.', keywords: ['set up again', 'wizard', 'onboarding', 'vault', 'first project'] },
  { id: 'guide', category: 'start', name: 'The guide', hint: 'A tour of the interface: your agents, projects, workspaces and notes.', keywords: ['tour', 'help', 'walkthrough', 'open the guide'] },
  { id: 'beginner', category: 'start', name: 'Beginner’s view', hint: 'A plain first screen and fewer tools, growing as you use them.', keywords: ['simple', 'novice', 'show all tools', 'fewer tools'] },
  { id: 'integrations', category: 'start', name: 'Tools & Integrations', hint: 'What this copy of Lattice Aspect is connected to, and how this PC is doing.', keywords: ['connections', 'health', 'status', 'integrations'] },
  // Appearance
  { id: 'scale', category: 'appearance', name: 'Interface scale', hint: 'Scales the whole interface. Automatic picks one for this screen.', keywords: ['zoom', 'size', 'dpi', 'bigger', 'smaller', 'automatic'] },
  { id: 'scale-fine', category: 'appearance', name: 'Fine adjustment', hint: 'Any interface scale from 80% to 160%.', keywords: ['zoom', 'slider', 'scale'] },
  { id: 'text-size', category: 'appearance', name: 'Text size', hint: 'Conversation, editor and terminal text only.', keywords: ['font', 'reading', 'larger', 'smaller'] },
  { id: 'nav-width', category: 'appearance', name: 'Navigation width', hint: 'The column of places on the left.', keywords: ['sidebar', 'navigation', 'column', 'ctrl+b'] },
  { id: 'theme', category: 'appearance', name: 'Theme', hint: 'The colours, materials, corners and faces of the app, and where each choice applies.', keywords: ['colour', 'color', 'palette', 'dark', 'light', 'signal', 'paper', 'contrast', 'ember', 'constellation', 'accent', 'theme studio', 'skin'] },
  { id: 'theme-follow', category: 'appearance', name: 'Follow system', hint: 'One theme in Windows dark mode, another in light mode.', keywords: ['dark mode', 'light mode', 'automatic theme', 'system theme'] },
  { id: 'reduce-transparency', category: 'appearance', name: 'Reduce transparency', hint: 'Solid panels and menus, no blur, on this device.', keywords: ['glass', 'blur', 'opaque', 'solid', 'accessibility'] },
  { id: 'backdrop', category: 'appearance', name: 'Backdrop', hint: 'What shows behind the panels.', keywords: ['background', 'wallpaper', 'scene', 'abstract', 'plain'] },
  { id: 'dim', category: 'appearance', name: 'Dim the backdrop', hint: 'Darker makes panels easier to read.', keywords: ['darken', 'contrast', 'backdrop'] },
  { id: 'motion', category: 'appearance', name: 'Motion', hint: 'Follow Windows, or choose for this app.', keywords: ['animation', 'reduce motion', 'effects', 'accessibility'] },
  // Workspaces
  { id: 'new-tools', category: 'workspaces', name: 'New tools open', hint: 'Beside the focused panel, as a tab, or floating.', keywords: ['panel', 'placement', 'tab', 'floating', 'beside'] },
  { id: 'templates', category: 'workspaces', name: 'Your templates', hint: 'Starting points saved with “Save as template…”, to rename or delete.', keywords: ['template', 'starting point', 'rename', 'delete'] },
  { id: 'removed', category: 'workspaces', name: 'Removed workspaces', hint: 'Workspaces you removed, to restore.', keywords: ['restore', 'deleted', 'undo'] },
  { id: 'shared-setups', category: 'workspaces', name: 'Shared setups', hint: 'Import a team, a workspace or a set of skills someone exported, as one file.', keywords: ['import', 'share', 'team', 'skills', 'file'] },
  { id: 'apps', category: 'workspaces', needs: 'desktop', name: 'Apps to open with', hint: 'Programs that appear as “Open in …” on files and folders.', keywords: ['open with', 'launcher', 'program', 'exe', 'editor'] },
  // Agents and access
  { id: 'agent-notes', category: 'agents', name: 'Notes your agents can read', hint: 'The essentials and each agent’s project, or all your notes.', keywords: ['vault', 'grant', 'whole vault', 'essentials', 'read'] },
  { id: 'assistants', category: 'agents', name: 'Notes your assistants can read', hint: 'What each assistant that connects through the MCP gateway can read.', keywords: ['assistant', 'gateway', 'mcp', 'external', 'vault'] },
  { id: 'agent-files', category: 'agents', name: 'A new agent’s files', hint: 'The AI tool’s default, or Standard Local.', keywords: ['access', 'sandbox', 'standard local', 'default'] },
  { id: 'agent-network', category: 'agents', name: 'A new agent’s network', hint: 'The AI tool’s default, or the network on.', keywords: ['internet', 'web', 'online'] },
  { id: 'agent-approvals', category: 'agents', name: 'A new agent’s approvals', hint: 'The AI tool’s default, or Trusted.', keywords: ['trusted', 'permissions', 'ask'] },
  { id: 'agent-connections', category: 'agents', name: 'A new agent’s connections', hint: 'Off until chosen, or every connection.', keywords: ['mcp', 'servers', 'skills'] },
  { id: 'tool-updates', category: 'agents', name: 'Check for updates of your AI tools', hint: 'Home and your agents’ chats say when a newer version of an AI tool on this PC is out.', keywords: ['update', 'upgrade', 'version', 'newest', 'claude', 'codex', 'check', 'notification'] },
  { id: 'agent-warm', category: 'agents', name: 'Start agents before you send', hint: 'An agent starts while you type to it, so your message goes in straight away.', keywords: ['speed', 'faster', 'warm', 'start', 'send', 'runtime', 'process', 'ready'] },
  // Notes and memory
  { id: 'notes-folder', category: 'notes', name: 'Notes folder', hint: 'Which folder on this PC holds your notes.', keywords: ['vault', 'obsidian', 'folder', 'markdown'] },
  { id: 'vault-editing', category: 'notes', name: 'Note editing', hint: 'The folders in your notes where notes can be edited and created here.', keywords: ['vault', 'edit', 'write', 'folders', 'obsidian', 'read-only'] },
  { id: 'writeback', category: 'notes', name: 'Changes to your notes', hint: 'Whether changes your agents suggest wait for you or are made straight away.', keywords: ['writeback', 'proposals', 'approve', 'apply', 'review', 'memory', 'vault'] },
  // Usage
  { id: 'usage-readings', category: 'usage', name: 'Live usage readings', hint: 'One switch per tool, each off until you turn it on.', keywords: ['claude', 'codex', 'grok', 'antigravity', 'gemini', 'sign-in', 'quota', 'limits', 'live'] },
  // Notifications (the module's own rows, NotificationSettings.tsx CHOICES)
  { id: 'notify-needs', category: 'notifications', name: 'Needs you', hint: 'Agents waiting for you, replies that failed, and requests.', keywords: ['notification', 'toast', 'approval', 'alert'] },
  { id: 'notify-replies', category: 'notifications', name: 'Replies and finished runs', hint: 'Replies to your messages, and Team Runs that finished without you stopping them.', keywords: ['notification', 'reply', 'team run'] },
  { id: 'notify-reminders', category: 'notifications', name: 'Task reminders', hint: 'The reminders you set on checklist items in Tasks.', keywords: ['notification', 'reminder', 'tasks'] },
  { id: 'notify-health', category: 'notifications', name: 'Health warnings', hint: 'When an MCP gateway key is about to expire, and when it has.', keywords: ['notification', 'health', 'gateway key'] },
  { id: 'notify-whenFocused', category: 'notifications', name: 'Also while Lattice Aspect is in front', hint: 'Show them while you are using the app too.', keywords: ['notification', 'focus', 'foreground'] },
  { id: 'notify-test', category: 'notifications', name: 'Send a test notification', hint: 'Shows one notification from this PC.', keywords: ['notification', 'test'] },
  // Issues and Releases (2026-11-20, issues/DropFolderSettings.tsx)
  { id: 'issues-drop-folder', category: 'issues', name: 'Issues drop folder', hint: 'Other AI tools on this PC can file new issues by leaving a file here.', keywords: ['inbox', 'drop', 'import', 'file issues', 'agents', 'claude code', 'codex', 'backlog'] },
  { id: 'issues-drop-folder-path', category: 'issues', name: 'Where the drop folder is', hint: 'Its path, to copy.', keywords: ['path', 'copy', 'folder', 'inbox'] },
  { id: 'issues-drop-folder-last', category: 'issues', name: 'Last read of the drop folder', hint: 'What the last check found, today’s count, and Read now.', keywords: ['read now', 'pass', 'limit', 'result'] },
  // Remote and voice
  { id: 'remote-door', category: 'remote', module: 'remote', name: 'Remote access', hint: 'Use Lattice Aspect from your own devices, through Tailscale Serve.', keywords: ['ipad', 'tailscale', 'door', 'pair', 'phone', 'tablet'] },
  { id: 'remote-devices', category: 'remote', module: 'remote', name: 'Paired devices', hint: 'The devices you approved, with Rename and Revoke.', keywords: ['revoke', 'rename', 'unpair', 'device'] },
  { id: 'voice-show', category: 'remote', module: 'voice', name: 'Show voice calls', hint: 'The call control in the top bar and the Voice tool.', keywords: ['voice', 'call', 'microphone', 'gpt-live'] },
  { id: 'voice-limit-call', category: 'remote', module: 'voice', name: 'One call at most', hint: 'The longest one voice call may run.', keywords: ['voice', 'limit', 'minutes'] },
  { id: 'voice-limit-day', category: 'remote', module: 'voice', name: 'Voice per day', hint: 'The voice minutes allowed in a day.', keywords: ['voice', 'limit', 'daily', 'minutes'] },
  { id: 'voice-limit-quiet', category: 'remote', module: 'voice', name: 'End a quiet call after', hint: 'How long a call may stay quiet before it ends.', keywords: ['voice', 'limit', 'inactivity', 'silence'] },
  { id: 'voice-voice', category: 'remote', module: 'voice', name: 'Voice', hint: 'The voice the call speaks with.', keywords: ['speaker', 'sound'] },
  { id: 'voice-confirm', category: 'remote', module: 'voice', name: 'A spoken “yes” may confirm', hint: 'Some changes a call prepares can be confirmed by voice.', keywords: ['voice', 'confirm', 'spoken'] },
  { id: 'voice-devices', category: 'remote', module: 'voice', name: 'Paired devices can start calls', hint: 'Through remote access.', keywords: ['voice', 'ipad', 'device'] },
  { id: 'voice-talk-path', category: 'remote', module: 'voice-talk', name: 'Voice path for calls', hint: 'GPT-Live, or the talk path on this PC.', keywords: ['voice talk', 'talk path', 'gpt-live', 'local voice'] },
  { id: 'voice-talk-brain', category: 'remote', module: 'voice-talk', name: 'Brain', hint: 'The agent that answers on the talk path.', keywords: ['voice talk', 'codex', 'claude', 'model', 'effort'] },
  { id: 'voice-talk-engine', category: 'remote', module: 'voice-talk', name: 'Speech engine', hint: 'What gives the talk path its voice.', keywords: ['voice talk', 'speech.cpp', 'speech server', 'tts', 'voice file'] },
  { id: 'voice-talk-ears', category: 'remote', module: 'voice-talk', name: 'Hearing models', hint: 'The two model folders the talk path listens with.', keywords: ['voice talk', 'speech recognition', 'parakeet', 'silero', 'microphone'] },
  { id: 'voice-talk-warm', category: 'remote', module: 'voice-talk', name: 'Keep the speech server warm', hint: 'How long the speech server stays ready after a call.', keywords: ['voice talk', 'warm', 'minutes'] },
  { id: 'voice-talk-check', category: 'remote', module: 'voice-talk', name: 'Check the talk path', hint: 'Checks each part on this PC without starting a call.', keywords: ['voice talk', 'check', 'ready', 'test'] },
  { id: 'voice-hermes', category: 'remote', module: 'voice', name: 'Hermes address', hint: 'Where requests go that Lattice Aspect can’t handle itself.', keywords: ['hermes', 'profile', 'voice'] },
  { id: 'voice-hermes-key', category: 'remote', module: 'voice', name: 'Hermes key', hint: 'The key for Hermes’s voice profile, kept on this PC.', keywords: ['hermes', 'api key', 'voice'] },
  // Modules
  { id: 'modules', category: 'modules', name: 'Modules', hint: 'Every optional part with its switch.', keywords: ['optional', 'features', 'enable', 'disable', 'graph', 'canvas', 'news', 'local models', 'mcp gateway', 'previews', 'live activity'] },
  // Advanced
  { id: 'export-import', category: 'advanced', name: 'Export and import', hint: 'Save all your workspaces to a file, or add workspaces from one.', keywords: ['backup', 'json', 'workspaces file'] },
  { id: 'projects-backup', category: 'advanced', name: 'Back up your projects', hint: 'Save your projects to a file, or replace them with the ones in a file.', keywords: ['backup', 'export', 'import', 'json', 'restore', 'data'] },
  { id: 'recover-panels', category: 'advanced', name: 'Recover misplaced panels', hint: 'Brings every panel of this workspace back into view.', keywords: ['lost', 'offscreen', 'missing panel', 'reset layout'] },
  { id: 'agent-starter', category: 'advanced', name: 'Start agents in the background', hint: 'Each agent starts without pausing the app. When this is off, each start can pause it for up to a second.', keywords: ['starter', 'spawn', 'process', 'freeze', 'pause', 'slow', 'runtime', 'start'] },
  // About
  { id: 'about-source', category: 'about', name: 'Source', hint: 'The version you have and where it came from.', keywords: ['release', 'tag', 'about'] },
  { id: 'about-licence', category: 'about', name: 'Licence and notices', hint: 'Copyright, licence, additional permission and trademarks.', keywords: ['license', 'agpl', 'sdk', 'beta'] },
];

/** What decides which categories and settings are offered: the modules that are on, and this setup. */
export interface SettingsScope {
  moduleOn: (id: ModuleId) => boolean;
  /** The desktop window, where the launcher's apps are offered. */
  desktop: boolean;
  /** Whether the first-start setup can be opened from here. */
  setup: boolean;
}

/** The categories the left pane lists, in order. */
export function visibleCategories(scope: Pick<SettingsScope, 'moduleOn'>): SettingsCategory[] {
  return CATEGORIES.filter((c) => !c.modules || c.modules.some(scope.moduleOn));
}

/** The settings offered in this setup, in the catalog's order. */
export function offeredSettings(scope: SettingsScope): SettingEntry[] {
  const cats = new Set(visibleCategories(scope).map((c) => c.id));
  // a module that needs another (Voice talk needs Voice) is off with it, as the service reports it
  const usable = (id: ModuleId) => scope.moduleOn(id) && (MODULES.find((m) => m.id === id)?.needs ?? []).every(scope.moduleOn);
  return SETTINGS.filter((s) => cats.has(s.category) && (!s.module || usable(s.module)) && (s.needs !== 'desktop' || scope.desktop) && (s.needs !== 'setup' || scope.setup));
}

/** Lower case, accents and curly quotes plain, so “yes” finds a spoken "yes" and Beginner's finds Beginner’s. */
export const fold = (s: string): string => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').toLowerCase();

export interface SearchGroup {
  category: SettingsCategory;
  hits: SettingEntry[];
}

/** Whether a word typed starts a word of the text: "scale" finds Interface scale, not Tailscale; "only" finds read-only. */
const startsWord = (hay: string, word: string): boolean => new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(hay);

/**
 * The settings a search finds, under their categories in the left pane's order. Every word typed must start a word of
 * the setting's name, line, keywords or category; within a category, a name that starts with the words comes first, then
 * a name that holds them, then the rest. An empty search finds nothing (the window shows the categories instead).
 */
export function searchSettings(query: string, scope: SettingsScope): SearchGroup[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const cats = visibleCategories(scope);
  const title = new Map(cats.map((c) => [c.id, c.title]));
  const phrase = words.join(' ');
  const rank = (s: SettingEntry): number => {
    const name = fold(s.name);
    return name.startsWith(phrase) ? 0 : startsWord(name, phrase) ? 1 : words.every((w) => startsWord(name, w)) ? 2 : 3;
  };
  const found = offeredSettings(scope).filter((s) => {
    const hay = fold([s.name, s.hint, ...(s.keywords ?? []), title.get(s.category) ?? ''].join(' '));
    return words.every((w) => startsWord(hay, w));
  });
  return cats
    .map((category) => ({ category, hits: found.filter((s) => s.category === category.id).map((s, i) => ({ s, i, r: rank(s) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.s) }))
    .filter((g) => g.hits.length);
}

/** The category a link into Settings names (Needs you's remote request, a switched-off panel's "Turn it on"). */
export function categoryOf(focus: 'remote' | 'voice' | 'modules' | 'usage' | undefined): CategoryId | undefined {
  return focus === 'modules' ? 'modules' : focus === 'usage' ? 'usage' : focus === 'remote' || focus === 'voice' ? 'remote' : undefined;
}

/** The last category shown in this session, so Settings opens where it was left; nothing is saved. */
let lastShown: CategoryId | undefined;
export const rememberCategory = (id: CategoryId): void => { lastShown = id; };
/** For the tests. */
export const forgetCategory = (): void => { lastShown = undefined; };

/**
 * The page Settings opens on: the one a link names, else the one left open earlier in this session, else Advanced when
 * the workspaces file was recovered (its details are there, as the toast says "Details are in Settings"), else Getting
 * started. A category that is not listed (its module is off) is passed over.
 */
export function openingCategory(focus: 'remote' | 'voice' | 'modules' | 'usage' | undefined, recovered: boolean, listed: readonly SettingsCategory[]): CategoryId {
  const ok = (id: CategoryId | undefined): id is CategoryId => !!id && listed.some((c) => c.id === id);
  const named = categoryOf(focus);
  if (ok(named)) return named;
  if (ok(lastShown)) return lastShown;
  return recovered && ok('advanced') ? 'advanced' : 'start';
}
