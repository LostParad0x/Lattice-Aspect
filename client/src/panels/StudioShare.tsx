import { useState } from 'react';
import { Check, Share2 } from 'lucide-react';
import { autoShareLine, type ShareRecordView, type StudioShareReport } from '@shared/local-media-share';

/**
 * Sharing what you make (2026-11-23; docs/LOCAL-MEDIA.md, "Sharing what you make"), the Studio's part: Share to a project…
 * on a result (the stage and a result opened large), "Shared to <project>" once it is, and the per-project choice beside
 * Create. Nothing here shares by itself: each share is the owner's press, or the choice he turned on.
 */

const KIND = { image: 'picture', video: 'video' } as const;

/** The projects a result was shared to, newest first. */
export const sharesOf = (share: StudioShareReport | undefined, runId: string): ShareRecordView[] => share?.shares.filter((r) => r.runId === runId) ?? [];

/** "Shared to Garden plans", with what that means: it stays there. */
export function SharedLine({ shares, removal }: { shares: ShareRecordView[]; removal: string }) {
  if (!shares.length) return null;
  const names = [...new Set(shares.map((r) => r.projectName))];
  const missed = shares.find((r) => !r.messageId && r.messageProblem);
  return (
    <div className="cs-shared" role="note">
      <span className="cs-shared-head"><Check size={13} aria-hidden /> Shared to {names.join(', ')}</span>
      <span className="cs-shared-note">{removal}</span>
      {missed ? <span className="cs-shared-note sy-warn">The artifact is there; its room message was not posted: {missed.messageProblem}</span> : null}
    </div>
  );
}

/** The button among a result's actions. */
export function ShareButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="btn ghost" aria-expanded={open} onClick={onToggle}>
      <Share2 size={14} aria-hidden /> Share to a project…
    </button>
  );
}

/** What Share to a project… opens: the projects this PC belongs to, or one sentence when there is none. */
export function SharePanel({ runId, kind, share, busy, onShare, onDone }: { runId: string; kind: 'image' | 'video'; share?: StudioShareReport; busy?: string; onShare?: (runId: string, projectId: string) => Promise<unknown>; onDone: () => void }) {
  const [problem, setProblem] = useState<string>();
  if (!share) return <div className="cs-folder" role="note"><span className="faint">Reading your shared projects…</span></div>;
  if (share.none || !share.projects.length) return <div className="cs-folder" role="note"><span>{share.none ?? 'This PC belongs to no shared project yet, so there is nowhere to share it.'}</span></div>;
  const done = new Set(sharesOf(share, runId).map((r) => r.projectId));
  return (
    <div className="cs-folder cs-share" role="group" aria-label="Share to a project">
      <span className="cs-share-what">The {KIND[kind]} goes to every member of the project as an artifact, with its description, model and settings, and one message in its room says it is ready. Members see only that, never this PC.</span>
      <ul className="cs-share-list">
        {share.projects.map((p) => (
          <li key={p.projectId}>
            <b>{p.name}</b>
            {done.has(p.projectId) ? <span className="cs-share-done"><Check size={13} aria-hidden /> Shared</span>
              : p.canShare ? (
                <button type="button" className="btn sm primary" disabled={busy === `${runId}:share`} onClick={() => { setProblem(undefined); void onShare?.(runId, p.projectId)?.then(onDone, (err: Error) => setProblem(err.message)); }}>
                  {busy === `${runId}:share` ? 'Sharing…' : 'Share'}
                </button>
              ) : <span className="cs-share-why">{p.why}</span>}
          </li>
        ))}
      </ul>
      {problem ? <span className="cs-refused" role="alert">{problem}</span> : null}
    </div>
  );
}

/**
 * The per-project choice, beside Create: "While I work in <project>, share what I create to it", off until the owner picks
 * a project, one project at a time; off again at once. Drawn only when there is a project it could share to.
 */
export function AutoShare({ share, busy, onAuto }: { share?: StudioShareReport; busy?: string; onAuto?: (projectId: string | null) => Promise<unknown> }) {
  const [problem, setProblem] = useState<string>();
  const usable = share?.projects.filter((p) => p.canShare) ?? [];
  const auto = share?.auto ?? null;
  if (!share || (!usable.length && !auto)) return null;
  const pick = (v: string) => { setProblem(undefined); void onAuto?.(v || null)?.catch((err: Error) => setProblem(err.message)); };
  return (
    <div className={auto ? 'cs-autoshare on' : 'cs-autoshare'}>
      <label className="cs-autoshare-pick" title="While I work in this project, share what I create to it. Off by default; only what is made after it is turned on.">
        <Share2 size={13} aria-hidden />
        <span>Share what I create to</span>
        <select className="input sm" aria-label="While I work in this project, share what I create to it" value={auto?.projectId ?? ''} disabled={busy === 'auto'} onChange={(e) => pick(e.target.value)}>
          <option value="">no project (off)</option>
          {usable.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          {auto && !usable.some((p) => p.projectId === auto.projectId) ? <option value={auto.projectId}>{auto.name}</option> : null}
        </select>
      </label>
      {auto ? <span className="cs-autoshare-line" role="status">{autoShareLine(auto.name)}</span> : null}
      {auto?.problem ? <span className="cs-refused" role="alert">The last one was not shared: {auto.problem}</span> : null}
      {problem ? <span className="cs-refused" role="alert">{problem}</span> : null}
    </div>
  );
}
