import { lazy, Suspense, useState } from 'react';
import { Modal } from '../components/ui';
import { useWorkspaces } from './store';
import { desktop } from './desktop';
import { SignInUsageSettings } from '../platform/SignInUsage';
import { AgentAccessSettings } from '../trust/AgentAccessSettings';
import { WritebackSetting } from '../trust/WritebackSetting';
import { moduleOn } from '../modules';
import { ModuleSettings } from './ModuleSettings';
import { openingCategory, rememberCategory, searchSettings, visibleCategories, type CategoryId, type SettingEntry } from './settings/catalog';
import { SettingsWindow } from './settings/SettingsWindow';
import { InstalledAboutPage } from './settings/AboutPage';
import { AdvancedPage, AppearancePage, GettingStartedPage, NotesFolder, VaultEditing, WorkspacesPage } from './settings/pages';

// each module's own settings (upgrade plan 5.2): shown, and loaded, only while its module is on
const RemoteAccess = lazy(() => import('../remote/RemoteAccess').then((m) => ({ default: m.RemoteAccess })));
const NotificationSettings = lazy(() => import('../notifications/NotificationSettings').then((m) => ({ default: m.NotificationSettings })));
const VoiceSettings = lazy(() => import('../voice/VoiceSettings').then((m) => ({ default: m.VoiceSettings })));
const DropFolderSettings = lazy(() => import('../issues/DropFolderSettings').then((m) => ({ default: m.DropFolderSettings })));

/**
 * The shell's settings, as one window of two panes (2026-11-12, the owner: "fix the setting panel and make it more user
 * friendly", then "Yes, build it" for the mock): a search box and the categories on the left, the chosen category's page
 * on the right (settings/SettingsWindow.tsx; the categories and what the search reads, settings/catalog.ts). Before, it
 * was one narrow scroll of nineteen sections; every setting is kept, calling what it called before.
 *
 * The pages: Getting started (the setup, the guide, the beginner's view, Tools & Integrations); Appearance (interface
 * scale, text size, the navigation's width, the backdrop and its dim, motion); Workspaces (where new tools open, saved
 * templates, removed workspaces, shared setups, the launcher's apps); Agents and access (what the owner's agents read
 * from the vault and what a new agent starts with, 2026-11-10, trust/AgentAccessSettings); Notes and memory (the vault
 * folders that can be edited, 2026-10-22, and whether his agents' proposed changes wait for him, 2026-11-10,
 * trust/WritebackSetting); Usage (each tool's live reading, platform/SignInUsage); Notifications (2026-10-27), Issues and
 * Releases (the issues drop folder, 2026-11-20), Remote and voice (2026-10-22, 2026-10-29) while their modules are on; Modules (upgrade plan 5.2); Advanced (2026-11-03: export and
 * import, recovering misplaced panels, the workspaces file's recovery details). The settings of a module that is off are
 * not shown, and a category with nothing left in it is not listed.
 *
 * `focus` opens the page a link names (Needs you's remote request, a switched-off panel's "Turn it on"); without it the
 * window opens where it was left in this session.
 */
export function ShellSettings({ onClose, focus, onOpenGuide, onOpenSetup }: { onClose: () => void; focus?: 'remote' | 'voice' | 'modules' | 'usage'; onOpenGuide: () => void; onOpenSetup?: () => void }) {
  const readOnly = useWorkspaces((s) => s.readOnly);
  const recovery = useWorkspaces((s) => s.recovery);
  const scope = { moduleOn, desktop: !!desktop.bridge?.apps, setup: !!onOpenSetup };
  const categories = visibleCategories(scope);
  const [category, setCategory] = useState<CategoryId>(() => openingCategory(focus, !!recovery, categories));
  const [query, setQuery] = useState('');
  const [reveal, setReveal] = useState<string>();

  const pick = (id: CategoryId) => {
    setCategory(id);
    rememberCategory(id);
  };
  const open = (hit: SettingEntry) => {
    setQuery('');
    pick(hit.category);
    setReveal(hit.id);
  };

  return (
    <Modal title="Settings" onClose={onClose} size="settings" footer={<><span className="grow" /><button className="btn" onClick={onClose}>Done</button></>}>
      <SettingsWindow
        categories={categories}
        current={category}
        onPick={pick}
        query={query}
        onQuery={setQuery}
        results={searchSettings(query, scope)}
        onOpen={open}
        reveal={reveal}
        onRevealed={() => setReveal(undefined)}
        banner={readOnly ? <div className="sw-banner warn">{readOnly}</div> : null}
      >
        <SettingsPage category={category} focus={focus} onClose={onClose} onOpenGuide={onOpenGuide} onOpenSetup={onOpenSetup} />
      </SettingsWindow>
    </Modal>
  );
}

/** One category's page. Exported for the tests, which draw a page without the dialog layer around it. */
export function SettingsPage({ category, focus, onClose, onOpenGuide, onOpenSetup }: { category: CategoryId; focus?: 'remote' | 'voice' | 'modules' | 'usage'; onClose: () => void; onOpenGuide: () => void; onOpenSetup?: () => void }) {
  switch (category) {
    case 'start':
      return <GettingStartedPage onOpenGuide={onOpenGuide} onOpenSetup={onOpenSetup} onClose={onClose} />;
    case 'appearance':
      return <AppearancePage onClose={onClose} />;
    case 'workspaces':
      return <WorkspacesPage onClose={onClose} />;
    case 'agents':
      return <AgentAccessSettings />;
    case 'notes':
      return (
        <>
          <NotesFolder />
          <VaultEditing />
          <WritebackSetting />
        </>
      );
    case 'usage':
      return <SignInUsageSettings />;
    case 'notifications':
      return moduleOn('notifications') ? <Suspense fallback={null}><NotificationSettings /></Suspense> : null;
    case 'issues':
      return moduleOn('issues') ? <Suspense fallback={null}><DropFolderSettings /></Suspense> : null;
    case 'remote':
      return (
        <>
          {moduleOn('remote') ? <Suspense fallback={null}><RemoteAccess focus={focus === 'remote'} /></Suspense> : null}
          {moduleOn('voice') ? <Suspense fallback={null}><VoiceSettings focus={focus === 'voice'} /></Suspense> : null}
        </>
      );
    case 'modules':
      return <ModuleSettings focus={focus === 'modules'} />;
    case 'advanced':
      return <AdvancedPage />;
    case 'about':
      return <InstalledAboutPage />;
  }
}
