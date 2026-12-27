import { useEffect, useState } from 'react';
import { Modal } from '../components/ui';
import { newerVersion as newer } from '@shared/release-version';

interface ChangelogEntry { version: string; date?: string; items: string[] }

const SEEN = 'aos.whatsNew.seen';
// The update service and this dialog use the same release ordering.
const read = () => { try { return localStorage.getItem(SEEN); } catch { return null; } };
const write = (v: string) => { try { localStorage.setItem(SEEN, v); } catch { /* private window: shown again next time */ } };

/**
 * "What's new" (2026-10-27): after an installed build for someone else updates, its first start lists the CHANGELOG.md
 * sections newer than the version this browser last saw, after the Getting started tour when that is open. The owner's
 * own app (no bundle.json) never opens it by itself.
 */
export function WhatsNew() {
  const [entries, setEntries] = useState<ChangelogEntry[]>([]);
  useEffect(() => {
    fetch('/api/changelog')
      .then((r) => (r.ok ? r.json() : null))
      .then((res: { shared: boolean; entries: ChangelogEntry[] } | null) => {
        const latest = res?.entries[0]?.version;
        if (!res?.shared || !latest) return;
        const seen = read();
        // nothing seen yet (a new install, or the first update from 0.2.0, which had no What's new): this version only
        if (!seen) setEntries(res.entries.slice(0, 1));
        else if (newer(latest, seen)) setEntries(res.entries.filter((e) => newer(e.version, seen)));
      }, () => undefined);
  }, []);
  const latest = entries[0];
  if (!latest) return null;
  const close = () => {
    write(latest.version);
    setEntries([]);
  };
  return (
    <Modal title={`What's new in Lattice Aspect ${latest.version}`} onClose={close} footer={<button className="btn primary" onClick={close}>Got it</button>}>
      {entries.map((e) => (
        <section key={e.version}>
          {entries.length > 1 ? <h4>{e.version}{e.date ? <span className="faint"> · {e.date}</span> : null}</h4> : null}
          <ul>
            {e.items.map((item, i) => <li key={i}>{item}</li>)}
          </ul>
        </section>
      ))}
    </Modal>
  );
}
