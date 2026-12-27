import { useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { useApp } from '../store';
import { collabApi } from './api';
import { refusalOf } from './flows';

/**
 * Package Z2: "Copy a reconnect link", on a project this PC hosts. When this PC's address changed and a member's did too,
 * neither can find the other by itself; the host sends this link (it names where this PC is reached now and the host's
 * key, never a secret) and the member pastes it into Join. The link is copied straight to the clipboard and kept nowhere.
 */
export function ReconnectLinkButton({ projectId, disabled }: { projectId: string; disabled?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null);
  const toast = useApp((s) => s.toast);
  const [busy, setBusy] = useState(false);
  const copy = async () => {
    setBusy(true);
    try {
      const r = await collabApi.reconnectLink(projectId);
      const nav = ref.current?.ownerDocument.defaultView?.navigator ?? navigator;
      try { await nav.clipboard.writeText(r.link); toast('Reconnect link copied: send it to the member who cannot reach this PC.', 'ok'); }
      catch { toast('The clipboard is not available here.', 'warn'); }
    } catch (e) { toast(refusalOf(e).message, 'warn'); } finally { setBusy(false); }
  };
  return <button ref={ref} type="button" className="btn sm ghost" disabled={disabled || busy} onClick={() => void copy()} title="For a member whose address changed while this PC’s did too"><Link2 size={12} aria-hidden /> {busy ? 'Copying…' : 'Copy a reconnect link'}</button>;
}
