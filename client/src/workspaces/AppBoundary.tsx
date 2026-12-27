import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';

/** The error in its own words, folded under the plain sentence and the way back: for a report, not for reading first. */
export function ErrorDetails({ text }: { text: string }) {
  return <details className="sw-error-details"><summary>Details</summary><code>{text}</code></details>;
}

/**
 * The last catch for a render error outside any panel (2026-11-20 cross-check, F10): the frame, Home, a menu, Settings or
 * Dockview's own tabs. Without it React unmounts the whole tree and the window goes blank, workspace windows with it,
 * since they are portals of the same root. main.tsx puts one around the shell and WorkspaceWindows.tsx one around each
 * workspace window, so a throw there shows this screen in that window only. Panels keep their own (DockHost.tsx
 * PanelBoundary). It shows one plain sentence, a way back and the error's message folded under Details; nothing is sent or stopped.
 * `redraw`: the way back draws the window's content again (a workspace window, which has no page of its own to reload);
 * otherwise it reloads the page.
 */
export class AppBoundary extends Component<{ children: ReactNode; name: string; redraw?: boolean }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[app]', this.props.name, error, info.componentStack);
  }
  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const redraw = this.props.redraw;
    return (
      <div className="sw-fatal" role="alert">
        <p>{this.props.name} stopped working. {redraw ? 'Draw it again' : 'Reload'} to carry on.</p>
        <button className="btn" onClick={() => (redraw ? this.setState({ error: undefined }) : window.location.reload())}>
          <RotateCcw size={12} /> {redraw ? 'Draw this window again' : 'Reload'}
        </button>
        <ErrorDetails text={error.message || String(error)} />
      </div>
    );
  }
}
