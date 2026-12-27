import { useState } from 'react';
import { sharedQuery } from '../queries/shared';
import { CONNECTIONS_CHANGED } from '../share/store';
import { wsApi } from './api';

/** Home and Connections change the same explicit network opt-in. The module switch only makes it available. */
export const newsQuery = sharedQuery(() => wsApi.news(), (last) =>
  last?.refreshing || (last?.enabled && !last.fetchedAt && last.feeds.length) ? 3_000 : 5 * 60_000);

export function NewsReaderButton({ enabled }: { enabled: boolean }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const change = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const next = await wsApi.setNewsReader(!enabled);
      newsQuery.set(next);
      newsQuery.refresh();
      window.dispatchEvent(new Event(CONNECTIONS_CHANGED));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div>
      <button type="button" className="btn sm" disabled={saving} onClick={() => void change()}>
        {saving ? 'Saving…' : enabled ? 'Turn off news reader' : 'Turn on news reader'}
      </button>
      {error && <p className="sy-warn tiny" role="alert">{error}</p>}
    </div>
  );
}
