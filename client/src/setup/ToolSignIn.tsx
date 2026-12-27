import { useState } from 'react';
import type { RuntimeStatus } from '@shared/runtime-contract';
import { useApp } from '../store';

/** Opens the app's Terminal in a workspace; false when it can't. The shell starts only when the person presses Start in it. */
export async function openSetupTerminal(): Promise<boolean> {
  const [{ intoWorkspace }, { dock }] = await Promise.all([import('../workspaces/into-workspace'), import('../workspaces/dock')]);
  return (await intoWorkspace()) && !!dock.open('terminal', {}, { another: true });
}

/** The app's Terminal starts in a project's folder, so without one the setup names Windows Terminal instead (2026-12-23). */
export const useProjectFolder = (): boolean => useApp((s) => !!s.ws?.projects.some((p) => !p.archived && !!p.rootPath));

/**
 * A tool that said it is not signed in: its own command, copied for the person to run. The app runs nothing. The app's
 * Terminal opens behind the setup, so `onOpenTerminal` is given only when it can start, and closes the setup.
 */
export function ToolSignIn({ command, onOpenTerminal }: { command: string; onOpenTerminal?: () => Promise<boolean> }) {
  const [copied, setCopied] = useState<boolean>(), [failed, setFailed] = useState(false);
  const copy = () => {
    if (!navigator.clipboard) return setCopied(false);
    void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <div className="su-signin">
      <p className="tiny">To sign in, run this in a terminal: <code>{command}</code></p>
      <div className="sw-tour-actions">
        <button type="button" className="btn sm" onClick={copy}>{copied ? 'Copied' : 'Copy the command'}</button>
        {onOpenTerminal ? <button type="button" className="btn sm ghost" onClick={() => void onOpenTerminal().then((ok) => setFailed(!ok), () => setFailed(true))}>Open a terminal</button> : null}
      </div>
      {failed ? <p className="sy-bad tiny" role="alert">The terminal couldn’t open here. Open Windows Terminal from the Start menu instead.</p> : null}
      <p className="faint tiny">{copied === false ? 'Copying isn’t available here. Type the command yourself. ' : ''}{onOpenTerminal ? 'Opening a terminal closes this setup. Click Start there, paste the command and press Enter.' : 'Open Windows Terminal from the Start menu, paste the command and press Enter.'} The tool opens its sign-in page, usually in your browser. When you’re signed in, come back and click Check again.</p>
    </div>
  );
}

/** The sign-in block for a tool in a list, only when the tool itself said it is not signed in. */
export const signInFor = (r: RuntimeStatus, onOpenTerminal?: () => Promise<boolean>) => r.signedIn === 'no' && r.signInCommand ? <ToolSignIn command={r.signInCommand} onOpenTerminal={onOpenTerminal} /> : null;

/** The desktop apps alone don't bring the program Lattice Aspect works with. Named when the Claude app was found here. */
export const desktopAppLine = (claudeApp: boolean): string => claudeApp
  ? 'The Claude desktop app is on this PC, but it isn’t enough by itself. Lattice Aspect also needs Claude Code, its command-line program.'
  : 'If you already use the Claude or Codex desktop app, it isn’t enough by itself. Lattice Aspect also needs the command-line program, Claude Code or Codex CLI.';
