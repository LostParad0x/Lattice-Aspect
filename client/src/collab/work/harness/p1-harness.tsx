import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '../../../styles/theme-tokens.css';
import '../../../styles/base.css';
import '../../../styles/app.css';
import '../../../styles/tools.css';
import '../../../styles/spatial.css';
import '../../../styles/spatial-theme.css';
import '../../../styles/ide.css';
import '../../../styles/ide-panels.css';
import '../../../styles/ide-identity.css';
import '../../../styles/ide-frame.css';
import '../../../styles/ide-depth.css';
import '../../../styles/ide-refine.css';
import '../../shared-projects.css';
import { applyFrame } from '../../../workspaces/frame';
import { bootTheme } from '../../../themes/boot';
import { KNOWLEDGE_TABS } from '../../knowledge';
import { WORK_TABS } from '..';

/**
 * Test-only harness (package P1): mounts the four tabs the way the shared project's workspace shell (package 3E) will, a
 * row of tabs over the chosen one, for screenshots in a stand-in. ?project=<shared project id>&tab=<id>.
 */
// the app's own theme (Signal unless this browser committed another) and frame, as main.tsx puts them before the first paint
bootTheme(window);
applyFrame(window);
const TABS = [...KNOWLEDGE_TABS, ...WORK_TABS];
const params = new URLSearchParams(location.search);
const projectId = params.get('project') ?? '';

function Harness() {
  const [tab, setTab] = useState(params.get('tab') ?? 'knowledge');
  const Tab = (TABS.find((t) => t.id === tab) ?? TABS[0]!).component;
  return <div className="p1-harness" style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: 'var(--ide-bg, var(--panel-bg))' }}>
    <nav className="seg small" role="tablist" aria-label="Shared project" style={{ margin: '8px 12px', alignSelf: 'flex-start' }}>
      {TABS.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} aria-pressed={tab === t.id} onClick={() => setTab(t.id)}>{t.label}</button>)}
    </nav>
    <div style={{ flex: 1, minHeight: 0, margin: '0 12px 12px', border: '1px solid var(--ide-line, var(--line-1))', borderRadius: 'var(--fr-card-r, 10px)', overflow: 'hidden' }}>
      <Tab key={tab} projectId={projectId} />
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(<Harness />);
