import { useState, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/outfit';
import '@fontsource-variable/jetbrains-mono';
import '../../../styles/theme-tokens.css';
import '../../../styles/base.css';
import '../../../styles/app.css';
import '../../../styles/spatial.css';
import '../../../styles/tools.css';
import '../../../styles/spatial-theme.css';
import '../../../styles/ide.css';
import '../../../styles/ide-panels.css';
import '../../../styles/ide-identity.css';
import '../../../styles/ide-frame.css';
import '../../../styles/settings.css';
import '../../../styles/ide-depth.css';
import '../../../styles/ide-refine.css';
import { themeHosts } from '../../../themes/runtime';
import { AskDialog } from '../../../components/ui';
import { useApp } from '../../../store';
import { AgentsTab } from '../../agents';
import { ComputersTab, PreviewsTab, TerminalsTab } from '../../share';
import { AdminTab } from '../../admin';

/**
 * Test-only harness (package P3): mounts one of the four tabs for a stand-in project, as the shared project's workspace
 * will (3E's tab registry, not merged yet). Every route it calls is stood in by the screenshot script; nothing here reaches
 * a service. `?tab=agents|terminals|previews|computers|admin&project=sp_…`.
 */
document.documentElement.setAttribute('data-shell', 'spatial');
themeHosts.start('main', () => null);

const TABS: Record<string, { label: string; component: ComponentType<{ projectId: string }> }> = {
  agents: { label: 'Agents', component: AgentsTab },
  terminals: { label: 'Terminals', component: TerminalsTab },
  previews: { label: 'Previews', component: PreviewsTab },
  computers: { label: 'Computers', component: ComputersTab },
  admin: { label: 'Administration', component: AdminTab },
};

function Harness() {
  const q = new URLSearchParams(location.search);
  const projectId = q.get('project') ?? `sp_${'ab'.repeat(16)}`;
  const [tab, setTab] = useState(q.get('tab') ?? 'agents');
  const askState = useApp((s) => s.askState), settleAsk = useApp((s) => s.settleAsk);
  const T = TABS[tab]?.component ?? AgentsTab;
  return <div className="sw-fill" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
    <div className="seg" role="tablist" aria-label="Shared project" style={{ padding: '8px 12px', borderBottom: '1px solid var(--line-1)' }}>
      {Object.entries(TABS).map(([id, t]) => <button key={id} role="tab" aria-selected={tab === id} className={`btn sm ${tab === id ? 'primary' : 'ghost'}`} onClick={() => setTab(id)}>{t.label}</button>)}
    </div>
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}><T projectId={projectId} /></div>
    {askState ? <AskDialog req={askState} onSettle={settleAsk} /> : null}
  </div>;
}

createRoot(document.getElementById('root')!).render(<Harness />);
