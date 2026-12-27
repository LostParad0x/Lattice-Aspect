import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { UsageAnalytics } from '@shared/usage-analytics';
import { combine, importLimit, parseSummary, type ImportResult } from './usage-import';
import { exact, fmt, totals } from './usage-analysis';

// Owner window only. Nothing goes in layout state, preferences, a service request or a durable file.
const listeners = new Set<() => void>();
let current: ImportResult | undefined;
function publish(next?: ImportResult) {
  current = next;
  listeners.forEach(fn => fn());
}
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
export function useCombined(data?: UsageAnalytics) {
  const extra = useSyncExternalStore(subscribe, () => current, () => undefined);
  return useMemo(() => data && combine(data, extra), [data, extra]);
}
export function clearSummary() { if (current) publish(); }

const openCodeWords = { missing: 'not found on this PC', partial: 'read in part', ready: 'read', unavailable: 'couldn’t be read' };

export function UsageImport({ data }: { data: UsageAnalytics }) {
  const [pending, preview] = useState<ImportResult>();
  const [error, fail] = useState('');
  const sequence = useRef(0);
  const used = useCombined(data);
  const proposal = useMemo(() => pending && combine(data, pending), [data, pending]);
  useEffect(() => () => { sequence.current++; }, []);
  const read = async (file: File) => {
    const id = ++sequence.current;
    preview(undefined); fail('');
    if (file.size > importLimit) { fail('That file is too big. Choose a summary of 16 MB or less.'); return; }
    try {
      const body = await file.text();
      if (sequence.current !== id) return;
      const next = parseSummary(body, data.zone);
      if (next.facts.length) preview(next);
      else fail('No usable hourly rows in that file. Choose an hourly summary, such as queue.jsonl.');
    } catch { if (sequence.current === id) fail('Couldn’t read that file. Check its format and size.'); }
  };
  return <details className="uv-import">
    <summary>Sources &amp; import{current ? ' · ' + exact(used?.added) + (used?.added === 1 ? ' imported row' : ' imported rows') : ''}</summary>
    <p>Claude Code and Codex figures include conversations outside Lattice Aspect. OpenCode history: {data.openCodeHistory ? openCodeWords[data.openCodeHistory.status] : 'not read'}.
      Gemini history from Antigravity: {data.antigravityHistory ? openCodeWords[data.antigravityHistory.status] : 'not read'}. Other tools are counted only when they run here. Anything that can’t be matched stays under Unassigned.</p>
    {data.antigravityHistory && <p>Gemini conversations left out because the app couldn’t read a transcript: {exact(data.antigravityHistory.missing)}.
      Replies left out because they were already counted or had missing details: {exact(data.antigravityHistory.skipped)}.</p>}
    {data.openCodeHistory && data.openCodeHistory.skipped > 0 && <p>{exact(data.openCodeHistory.skipped)} OpenCode replies left out, because they were already counted or had details missing.</p>}
    <p>You can add an hourly summary file (.jsonl), such as queue.jsonl. It only fills days in the last 90 that have no reading for that tool.
      Imported tokens have no project, agent, conversation or confirmed cost. They stay in this window until it reloads, and your file isn’t changed.</p>
    <label className="ua-field">Choose a summary file<input type="file" accept=".jsonl,.ndjson" onChange={e => {
      const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void read(file);
    }} /></label>
    {error && <p role="alert">{error}</p>}
    {pending && proposal && <div className="ua-controls">
      <small role="status">{proposal.added} new {proposal.added === 1 ? 'row' : 'rows'} · {fmt(totals(proposal.data.facts.filter(f => f.origin === 'summary')).total)} tokens · {proposal.excluded} left out (already counted, still being read or older than 90 days) · {pending.replaced} replaced by a later row · {pending.ignored} not usable</small>
      <button className="btn sm" type="button" disabled={!proposal.added} onClick={() => { publish(pending); preview(undefined); }}>{current ? 'Replace import' : 'Include in usage'}</button>
      <button className="btn sm ghost" type="button" onClick={() => preview(undefined)}>Cancel</button>
    </div>}
    {current && <button className="btn sm" type="button" onClick={clearSummary}>Remove import</button>}
  </details>;
}
