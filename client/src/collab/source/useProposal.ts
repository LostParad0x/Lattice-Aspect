import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sourceApi, type SourceProposalView } from './api';
import { completeLines, parseDiff, type FileDiff } from './diff';
import { sourceRefusalOf, type SourceRefusal } from './flows';

/**
 * One proposal read for the tab (package P2): its view, read again whenever the queue says it changed, and one revision's
 * diff a page at a time (each page at most 96 K characters; the first page is read at once, the rest on request or, for
 * small diffs, straight after). A member that does not hold the content yet gets it from the host on the first read, which
 * can take a while: the tab says so rather than showing an empty diff.
 */

/** Pages read without asking: a diff up to this many pages arrives whole; past it the person asks for more. */
const AUTO_PAGES = 3;

export interface DiffState { rev: number; files: FileDiff[]; partial: boolean; loading: boolean; binary: number; error: SourceRefusal | null; pages: number }

export function useProposal(projectId: string, proposalId: string | null, version: number) {
  const [view, setView] = useState<SourceProposalView | null>(null);
  const [error, setError] = useState<SourceRefusal | null>(null);
  const [rev, setRev] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [next, setNext] = useState<number | null>(null);
  const [diffMeta, setDiffMeta] = useState<{ rev: number; loading: boolean; binary: number; error: SourceRefusal | null; pages: number }>({ rev: 0, loading: false, binary: 0, error: null, pages: 0 });
  const live = useRef(0);

  const readView = useCallback(async () => {
    if (!proposalId) return;
    const mine = live.current;
    try { const v = await sourceApi.proposal(projectId, proposalId); if (mine === live.current) { setView(v); setError(null); } }
    catch (e) { if (mine === live.current) setError(sourceRefusalOf(e)); }
  }, [projectId, proposalId]);

  // a different proposal: start again
  useEffect(() => { live.current++; setView(null); setError(null); setRev(null); setText(''); setNext(null); setDiffMeta({ rev: 0, loading: false, binary: 0, error: null, pages: 0 }); }, [projectId, proposalId]);
  useEffect(() => { void readView(); }, [readView, version]);

  const shownRev = rev ?? view?.rev ?? null;
  const readPage = useCallback(async (r: number, offset: number, pages: number) => {
    if (!proposalId) return;
    const mine = live.current;
    setDiffMeta((m) => ({ ...m, rev: r, loading: true, error: null }));
    try {
      const page = await sourceApi.diff(projectId, proposalId, r, offset);
      if (mine !== live.current) return;
      setText((t) => (offset === 0 ? page.text : t + page.text));
      setNext(page.next);
      setDiffMeta({ rev: r, loading: false, binary: page.binary, error: null, pages });
      if (page.next !== null && pages < AUTO_PAGES) void readPage(r, page.next, pages + 1);
    } catch (e) {
      if (mine === live.current) setDiffMeta((m) => ({ ...m, loading: false, error: sourceRefusalOf(e) }));
    }
  }, [projectId, proposalId]);

  // the revision shown changed (picked, or a new one arrived while the current is shown): read its diff from the start
  const viewRev = view?.rev;
  useEffect(() => {
    if (shownRev === null) return;
    setText(''); setNext(null);
    void readPage(shownRev, 0, 1);
  }, [shownRev, viewRev, readPage]);

  const diff: DiffState = useMemo(() => ({
    rev: diffMeta.rev, files: parseDiff(completeLines(text, next !== null)), partial: next !== null || diffMeta.loading,
    loading: diffMeta.loading, binary: diffMeta.binary, error: diffMeta.error, pages: diffMeta.pages,
  }), [text, next, diffMeta]);

  return {
    view, error, diff, shownRev, more: next !== null && !diffMeta.loading,
    pickRev: (r: number | null) => setRev(r),
    readMore: () => { if (next !== null && shownRev !== null) void readPage(shownRev, next, diffMeta.pages + 1); },
    retryDiff: () => { if (shownRev !== null) { setText(''); setNext(null); void readPage(shownRev, 0, 1); } },
    reload: readView,
  };
}
