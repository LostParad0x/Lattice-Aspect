import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/outfit';
import '@fontsource-variable/jetbrains-mono';
import 'dockview-react/dist/styles/dockview.css';
import './styles/theme-tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/command.css';
import './styles/command-halo.css';
import './styles/agents.css';
import './styles/agents-halo.css';
import './styles/projects.css';
import './styles/projects-halo.css';
import './styles/orchestration.css';
import './styles/activity.css';
import './styles/halo.css';
import './styles/dash.css';
import './styles/spatial.css';
import './styles/tools.css';
import './styles/spatial-theme.css';
import './styles/ide.css';
import './styles/ide-panels.css';
import './styles/ide-horizon.css';
import './styles/ide-identity.css';
import './styles/ide-frame.css';
import './styles/settings.css';
import './styles/browse-path.css';
import './styles/ide-depth.css';
import './styles/ide-refine.css';
import { Shell } from './workspaces/Shell';
import { AppBoundary } from './workspaces/AppBoundary';
import { NoKeyScreen, pageHoldsKey } from './workspaces/NoKeyScreen';
import { listenForNoticeClicks } from './notifications/open';
import { themeHosts } from './themes/runtime';
import { startNativeAppearance } from './themes/native';
import { startSafeStrip } from './themes/safeStrip';
import { subscribeThemes } from './queries/live';
import { mainThemeWorkspace, useWorkspaces } from './workspaces/store';
import { applyFrame } from './workspaces/frame';
import { TouchLink } from './remote/TouchLink';

/**
 * The spatial workspace is the interface (the owner’s direction, 2026-10-08). The previous four-view interface, kept for a
 * while as a recovery path, was removed on 2026-11-10 (the owner: "I'm fine removing it."): every page opens the workspace,
 * whatever an older workspaces file or address (?shell=legacy) still says.
 */
// the stylesheets scope the workspace's look to this attribute, set before the first paint
document.documentElement.setAttribute('data-shell', 'spatial');
// the theme, before the first paint (themes/boot.ts): the appearance this browser last committed, else Signal; then the
// main document's theme host, which follows the workspace on screen. ?theme=safe shows Signal whatever is saved, and
// ?identity=constellation|ember|signal still shows that built-in for this page (?identity=off: the older look).
themeHosts.start('main', () => mainThemeWorkspace(useWorkspaces.getState()), (changed) => subscribeThemes(changed));
// the desktop app's window frame (background and title bar) in the main window's theme; nothing in a browser tab
startNativeAppearance();
// while the safe appearance is on (?theme=safe, Ctrl+Alt+Shift+0), a strip in its own colours says so and offers the ways on
startSafeStrip();
// another workspace on screen, or a workspace window given another one: each document resolves its theme again
useWorkspaces.subscribe((s, p) => {
  if (mainThemeWorkspace(s) !== mainThemeWorkspace(p) || s.wins !== p.wins) themeHosts.refreshAll();
});
// the workspace frame from Aura's reference, on unless ?frame=off (frame.ts, ide-frame.css)
applyFrame(window);

// a click on a Windows notification opens what it is about (2026-10-27)
listenForNoticeClicks();

// A tab without the key gets one plain screen, not a workspace of failing panels (NoKeyScreen.tsx). A failed ask mounts
// the workspace, which says what is wrong as before.
const root = createRoot(document.getElementById('root')!);
void fetch('/api/page/approval', { credentials: 'same-origin' }).then((r) => pageHoldsKey(r.status), () => true).then((held) => root.render(held ? (
  <React.StrictMode>
    {/* a render error outside any panel shows what happened and Reload, not a blank window (AppBoundary.tsx) */}
    <AppBoundary name="Lattice Aspect">
      <Shell />
    </AppBoundary>
    {/* through the remote door on a small screen only: the way to the touch view (remote/TouchLink.tsx) */}
    <TouchLink />
  </React.StrictMode>
) : <NoKeyScreen origin={window.location.origin} />));
