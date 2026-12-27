import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/outfit';
import '@fontsource-variable/jetbrains-mono';
import '../../../styles/theme-tokens.css';
import '../../../styles/base.css';
import '../../../styles/app.css';
import '../../../styles/agents.css';
import '../../../styles/tools.css';
import '../../../styles/spatial.css';
import '../../../styles/spatial-theme.css';
import '../../../styles/ide.css';
import '../../../styles/ide-panels.css';
import '../../../styles/ide-identity.css';
import '../../../styles/ide-frame.css';
import '../../../styles/ide-depth.css';
import '../../../styles/ide-refine.css';
import { themeHosts } from '../../../themes/runtime';
import { SourceTab } from '../SourceTab';
import { stage, type Scene } from './stage';
import { ADA, BEN, CY } from '../__tests__/fixtures';

/**
 * Test-only harness for the source tab's screenshots (package P2): the tab alone, in a panel-sized frame, with the page's
 * requests answered from staged values in the page (stage.ts). `?scene=host|member|empty|disconnected|refused|loading`,
 * `?as=ada|ben|cy` (who this PC is), `?mode=split|unified`. Served by Vite from this folder only for QA; never built
 * into the app (vite.config.ts builds index.html and touch.html only).
 */
const q = new URLSearchParams(location.search);
const scene = (q.get('scene') ?? 'host') as Scene;
const me = { ada: ADA, ben: BEN, cy: CY }[q.get('as') ?? 'ada'] ?? ADA;
try {
  if (q.get('mode')) localStorage.setItem('aos.collab.source.diffMode', q.get('mode')!);
  else localStorage.removeItem('aos.collab.source.diffMode');
} catch { /* storage not available */ }
document.documentElement.setAttribute('data-shell', 'spatial');
// the staged answers first, so everything the page asks (the theme included) is answered in the page
const { projectId } = stage(scene, me);
themeHosts.start('main', () => undefined, () => () => undefined);

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <div className="p2-frame">
      <div className="p2-tabs" role="tablist" aria-label="Project"><span role="tab" aria-selected="false">Overview</span><span role="tab" aria-selected="true">Source</span><span role="tab" aria-selected="false">Room</span></div>
      <SourceTab projectId={projectId} />
    </div>
  </React.StrictMode>,
);
