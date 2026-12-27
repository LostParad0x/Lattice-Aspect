import { useEffect, useState } from 'react';
import { FileDiff, Link2 } from 'lucide-react';
import type { ActivityEvidence } from '@shared/activity';
import { api } from '../api';
import { FilePreview } from '../activity/FilePreview';
import { useWorkspaces } from '../workspaces/store';
import type { PanelProps } from './types';

/**
 * The evidence for one activity event: the change the provider reported as applied, the change asked for (not proof
 * it was applied), the file's uncommitted diff now, and the way back to the exact conversation record. In a link group
 * it follows the group's selected event; pinned, it keeps the one it was opened with. It reads; it never changes a file.
 */
export default function ChangesPanel({ params, context, setTitle }: PanelProps<{ eventId?: string }>) {
  const linked = useWorkspaces((s) => (context.mode === 'linked' ? s.links[context.group ?? 'a'] : undefined));
  const eventId = context.mode === 'linked' ? (linked?.eventId ?? params.eventId) : params.eventId;
  const [ev, setEv] = useState<ActivityEvidence | undefined>();
  const [err, setErr] = useState<string | undefined>();
  useEffect(() => {
    setEv(undefined);
    setErr(undefined);
    if (!eventId) return;
    let alive = true;
    api
      .activityEvent(eventId)
      .then((r) => alive && setEv(r))
      .catch((e) => alive && setErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [eventId, linked?.seq]);
  useEffect(() => {
    const t = ev?.event.target;
    setTitle(t?.rel ? `Change: ${t.rel.split('/').pop()}` : 'Change preview');
  }, [ev, setTitle]);
  if (!eventId)
    return (
      <div className="sw-panel-unavailable" role="note">
        {context.mode === 'linked' ? <Link2 size={20} aria-hidden /> : <FileDiff size={20} aria-hidden />}
        <p>
          {context.mode === 'linked'
            ? `Select an event in a Live Activity panel linked to group ${(context.group ?? 'a').toUpperCase()}: its evidence shows here.`
            : 'To see what happened in an event, open it from a Live Activity panel (its ⋯ menu, Show the evidence).'}
        </p>
      </div>
    );
  return (
    <div className="sw-fill sw-changes">
      {err ? <div className="sw-quiet err">{err}</div> : null}
      <FilePreview event={ev?.event} projectId={context.projectId ?? ev?.event.target.projectId} compact />
    </div>
  );
}
