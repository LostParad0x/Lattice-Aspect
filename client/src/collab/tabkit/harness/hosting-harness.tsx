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
import { HostingTab } from '../../hosting';

/**
 * Test-only harness (package 7C): mounts the Hosting tab for a stand-in project, as the shared project's workspace does.
 * Every route it calls is stood in by the screenshot script; nothing here reaches a service. `?project=sp_…`.
 */
document.documentElement.setAttribute('data-shell', 'spatial');
themeHosts.start('main', () => null);

const projectId = new URLSearchParams(location.search).get('project') ?? `sp_${'ab'.repeat(16)}`;
createRoot(document.getElementById('root')!).render(<div className="sw-fill" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
  <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}><HostingTab projectId={projectId} /></div>
</div>);
