import { useEffect } from 'react';
import { desktop } from '../workspaces/desktop';
import { dock } from '../workspaces/dock';
import { requestCollab } from './requests';

/**
 * Join links from the desktop shell (package S1's bridge, `aosDesktop.collab.onJoinLink`), mounted by the shell only while
 * the collaboration module is on (so with it off the page never subscribes, and the shell drops the link after its two
 * minutes). A link never joins anything: its text goes to the same preview as a pasted invitation, in the Shared projects
 * panel, and only the person's Join joins. A refused link is said plainly; it carries no text.
 */
export function handleJoinLink(raw: unknown, open: () => void = openPanel): void {
  if (!raw || typeof raw !== 'object') return;
  const link = raw as { kind?: unknown; text?: unknown; code?: unknown };
  // checked again here: the bridge is a boundary, and the text is untrusted until the service's preview reads it
  if (link.kind === 'join' && typeof link.text === 'string' && link.text.length > 0 && link.text.length <= 4200) requestCollab({ kind: 'join', text: link.text, from: 'link' });
  else if (link.kind === 'refused' && typeof link.code === 'string') requestCollab({ kind: 'link-refused', code: link.code.replace(/[^a-z-]/g, '').slice(0, 40) || 'unknown' });
  else return;
  open();
}

function openPanel(): void {
  const id = dock.open('shared-projects', { view: 'projects' });
  if (id) dock.focus(id);
}

export default function JoinLinks() {
  useEffect(() => {
    const bridge = desktop.bridge?.collab;
    if (!bridge) return;
    return bridge.onJoinLink((link) => handleJoinLink(link));
  }, []);
  return null;
}
