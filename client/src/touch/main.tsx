import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '../styles/theme-tokens.css';
import './touch.css';
import { TouchApp } from './TouchApp';
import { TouchSession } from './session';
import { themeHosts } from '../themes/runtime';
import { subscribeThemes } from '../queries/live';

/**
 * The touch view's entry (touch.html; Issues and Releases E, 2026-11-20). Deliberately small: no workspace frame, no
 * Dockview, no three.js, only the issues client and the shared issue views. Served only through the remote door.
 */
// the touch page has no workspace: it shows this device's own theme, else the application default (themes/runtime.ts)
themeHosts.start('touch', () => null, (changed) => subscribeThemes(changed));
const session = new TouchSession();
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <TouchApp session={session} />
  </React.StrictMode>,
);
