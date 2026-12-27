import { useEffect, useState } from 'react';
import { useModuleOn } from '../modules';
import './remote.css';

/**
 * The way from the door's workspace to the touch view (Issues and Releases E, 2026-11-20; docs/issues/notes/E.md): on a
 * small or touch screen reached through the remote door, a small link to /touch, which the door serves beside the full
 * workspace. Never on the PC: the local listener is plain http on loopback and does not serve the touch view at all, so
 * the link shows only on the door's https origin. It can be put away for the rest of the visit.
 */
const SMALL = '(max-width: 1100px), (pointer: coarse)';
const HIDE = 'aos-touch-link-hidden';

export function touchLinkWanted(loc: Pick<Location, 'protocol'>, small: boolean, hidden: boolean): boolean {
  return loc.protocol === 'https:' && small && !hidden;
}

export function TouchLink() {
  const issues = useModuleOn('issues');
  const [small, setSmall] = useState(() => window.matchMedia(SMALL).matches);
  const [hidden, setHidden] = useState(() => { try { return sessionStorage.getItem(HIDE) === '1'; } catch { return false; } });
  useEffect(() => { const m = window.matchMedia(SMALL); const on = () => setSmall(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  if (!issues || !touchLinkWanted(window.location, small, hidden)) return null;
  return (
    <div className="rm-touch-link" role="complementary" aria-label="Touch view">
      <a href="/touch">Open the touch view for issues</a>
      <button type="button" aria-label="Hide the touch view link" onClick={() => { setHidden(true); try { sessionStorage.setItem(HIDE, '1'); } catch { /* shown again next time */ } }}>×</button>
    </div>
  );
}
