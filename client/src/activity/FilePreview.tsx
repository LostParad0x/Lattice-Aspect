import { useEffect, useMemo, useState } from 'react';
import { Copy, FileCode2, LocateFixed, MessageSquareText, Network, SquareTerminal } from 'lucide-react';
import type { ActivityEvent, ActivityEvidence } from '@shared/activity';
import { lineStat, opLabel, statusWord, targetLabel } from '@shared/activity';
import { api, ApiError } from '../api';
import { useApp } from '../store';
import { moduleOn } from '../modules';
import { ago } from './overlay';
import { LineStat, openAt } from './ActivityTrail';
import { EventBadge, FileBadge } from './EventBadge';

/**
 * The file preview (the concept's "File Preview"): one event's evidence, read-only. Each tab is labelled for exactly what
 * it is: the change the provider recorded as applied, the change the tool call asked for (not proof), git's working tree
 * now (every uncommitted change to the file, by anyone), and the result text. It never applies, reverts or edits.
 */

type Tab = 'applied' | 'proposed' | 'tree' | 'result';
const TAB_LABEL: Record<Tab, string> = { applied: 'Applied', proposed: 'Proposed', tree: 'Working tree', result: 'Result' };
const TAB_NOTE: Record<Tab, string> = {
  applied: 'What the provider recorded as applied.',
  proposed: 'What the tool call asked for. Not proof it was applied.',
  tree: "git's uncommitted diff for this file now: every change to it, by anyone. Never credited to one agent.",
  result: 'What the tool returned.',
};

interface Row {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
  text: string;
  n?: number;
}

/** Diff text as rows with line numbers from its hunk headers (new side for kept and added lines, old side for removed). */
export function diffRows(text: string): Row[] {
  const rows: Row[] = [];
  let oldN = 0;
  let newN = 0;
  let inHunk = false;
  for (const l of text.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      oldN = Number(h[1]);
      newN = Number(h[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', text: l });
      continue;
    }
    if (l.startsWith('@@')) {
      inHunk = true;
      rows.push({ kind: 'hunk', text: l });
      continue;
    }
    if (!inHunk && (l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index '))) {
      rows.push({ kind: 'meta', text: l });
      continue;
    }
    if (l.startsWith('+')) rows.push({ kind: 'add', text: l, ...(newN ? { n: newN++ } : {}) });
    else if (l.startsWith('-')) rows.push({ kind: 'del', text: l, ...(oldN ? { n: oldN++ } : {}) });
    else {
      rows.push({ kind: 'ctx', text: l, ...(newN ? { n: newN } : {}) });
      if (newN) newN++;
      if (oldN) oldN++;
    }
  }
  return rows;
}

function Code({ text, diff }: { text: string; diff: boolean }) {
  const rows = useMemo(() => (diff ? diffRows(text) : text.split('\n').map((t, i): Row => ({ kind: 'ctx', text: t, n: i + 1 }))), [text, diff]);
  return (
    <div className="fp-code" role="region" aria-label="Code">
      {rows.map((r, i) => (
        <div key={i} className={`fp-line ${r.kind}`}>
          <span className="fp-n" aria-hidden>
            {r.n ?? ''}
          </span>
          <span className="fp-t">{r.text || ' '}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * `compact` (Command's dashboard, the concept's "File Detail"): the evidence tabs sit in the panel's title row and the
 * path's tools beside the file's name, so the code gets the room.
 */
export function FilePreview({ event, projectId, nodeId, onShowNode, compact }: { event?: ActivityEvent; projectId?: string; nodeId?: string; onShowNode?: (nodeId: string) => void; compact?: boolean }) {
  const openAgentAt = useApp((s) => s.openAgentAt);
  const openCanvas = useApp((s) => s.openCanvas);
  const toast = useApp((s) => s.toast);
  const [ev, setEv] = useState<ActivityEvidence | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const [tab, setTab] = useState<Tab | undefined>();
  const id = event?.id;
  const rev = event?.rev;
  useEffect(() => {
    setEv(undefined);
    setErr(undefined);
    setTab(undefined);
    if (!id) return;
    let alive = true;
    api
      .activityEvent(id)
      .then((r) => alive && setEv(r))
      .catch((e) => alive && setErr(e instanceof ApiError ? e.message : (e as Error).message));
    return () => {
      alive = false;
    };
  }, [id, rev]);

  if (!event) {
    return (
      <>
        <header className="panel-head">
          <h2 className="halo-title">File detail</h2>
        </header>
        <div className="fp-empty">
          <FileCode2 size={18} aria-hidden />
          <span>Select an activity to see its details: the change made, the change asked for, and what git shows now.</span>
        </div>
      </>
    );
  }
  const e = ev?.event ?? event;
  const t = e.target;
  const tabs: Tab[] = [];
  if (ev?.applied) tabs.push('applied');
  if (ev?.proposed) tabs.push('proposed');
  if (ev?.workingTree?.text) tabs.push('tree');
  if (ev?.result?.text && !(e.category === 'edit' && ev?.applied)) tabs.push('result');
  const shown = tab && tabs.includes(tab) ? tab : tabs[0];
  const stat = lineStat(e);
  const name = e.category === 'command' ? targetLabel(e, 80) : t.sensitive ? 'a credentials-like file' : (t.path?.split(/[\\/]/).pop() ?? targetLabel(e));
  const where = e.category === 'command' ? (t.cwd ?? '') : t.rel && t.worktree ? t.rel : (t.path ?? t.cwd ?? '');
  const body = shown === 'applied' ? ev?.applied?.text : shown === 'proposed' ? ev?.proposed?.text : shown === 'tree' ? ev?.workingTree?.text : ev?.result?.text;
  const truncated = shown === 'applied' ? ev?.applied?.truncated : shown === 'proposed' ? ev?.proposed?.truncated : shown === 'tree' ? ev?.workingTree?.truncated : false;
  const isDiff = shown === 'applied' || shown === 'tree' || (shown === 'proposed' && ev?.proposed?.format !== 'write');
  const copy = () => void navigator.clipboard?.writeText(t.path ?? t.command ?? '').then(() => toast('Copied', 'ok'));
  const tone = e.category === 'edit' ? (e.change?.applied === 'confirmed' ? 'ok' : e.change?.applied === 'failed' || e.change?.applied === 'declined' ? 'bad' : 'open') : e.status === 'failed' || e.status === 'declined' ? 'bad' : e.status === 'succeeded' ? 'ok' : 'open';
  const why = `${statusWord(e)}${e.basis === 'provider-parsed' ? ' · Codex’s own reading of the command' : ''}${e.coverage === 'call-only' ? ' · no result yet' : e.coverage === 'result-only' ? ' · call recorded before observation began' : ''}${e.late ? ' · recorded while Lattice Aspect wasn\'t watching' : ''}`;
  const tools = (
    <>
      {t.path || t.command ? (
        <button className="fp-tool" onClick={copy} title={t.path ? 'Copy the path' : 'Copy the command'} aria-label={t.path ? 'Copy the path' : 'Copy the command'}>
          <Copy size={14} />
        </button>
      ) : null}
      {nodeId && onShowNode ? (
        <button className="fp-tool" onClick={() => onShowNode(nodeId)} title="Select its node on the map" aria-label="Select its node on the map">
          <LocateFixed size={14} />
        </button>
      ) : null}
      {moduleOn('canvas') ? (
        <button className="fp-tool" onClick={() => openCanvas(projectId ? `project:${projectId}` : 'all', `agent:${e.sessionKey}`)} title="Show this agent on the Canvas (nothing is sent)" aria-label="Show this agent on the Canvas">
          <Network size={14} />
        </button>
      ) : null}
    </>
  );
  const tabRow =
    tabs.length > 1 ? (
      <div className="fp-tabs" role="tablist" aria-label="Evidence">
        {tabs.map((k) => (
          <button key={k} role="tab" aria-selected={k === shown} className={k === shown ? 'on' : ''} onClick={() => setTab(k)} title={TAB_NOTE[k]}>
            {TAB_LABEL[k]}
          </button>
        ))}
      </div>
    ) : null;
  return (
    <>
      <header className="panel-head">
        <h2 className="halo-title">File detail</h2>
        <span className="grow" />
        {compact ? tabRow : tools}
      </header>
      <div className="fp" aria-label="Evidence">
        <div className="fp-head">
          {compact ? (
            t.kind === 'file' ? (
              <FileBadge path={t.path ?? t.rel} />
            ) : (
              <EventBadge e={e} />
            )
          ) : (
            <span className={`fp-icon c-${e.category}`} aria-hidden>
              {e.category === 'command' ? <SquareTerminal size={16} /> : <FileCode2 size={16} />}
            </span>
          )}
          <span className="fp-name">
            <b title={t.path ?? t.command}>{name}</b>
            <span className="mono" title={where}>
              {where}
            </span>
          </span>
          {compact ? <span className="fp-tools">{tools}</span> : tabRow}
        </div>
        <div className="fp-meta">
          <span className={`fp-op tone-${tone}`}>{opLabel(e)}</span>
          {stat ? <LineStat add={stat.add} del={stat.del} /> : null}
          <span className="fp-why" title={why}>
            {why}
          </span>
          <span className="fp-when" title={`Recorded ${new Date(e.at).toLocaleString()} · observed ${new Date(e.observedAt).toLocaleString()}`}>
            {ago(e.status === 'requested' || e.status === 'running' ? e.at : (e.endedAt ?? e.at))}
          </span>
        </div>
        {e.error ? <div className="fp-err">{e.error}</div> : null}
        {err ? <div className="fp-note err">{err}</div> : !ev ? <div className="fp-note pulse">Reading the record…</div> : null}
        {ev?.withheld ? <div className="fp-note warn">{ev.withheld}</div> : null}
        {shown ? (
          <>
            <div className="fp-note">{shown === 'tree' ? (ev?.workingTree?.note ?? TAB_NOTE.tree) : shown === 'applied' ? `${TAB_LABEL.applied}: ${TAB_NOTE.applied} (${ev?.applied?.source})` : `${TAB_LABEL[shown]}: ${TAB_NOTE[shown]}`}</div>
            {body ? <Code text={body} diff={isDiff} /> : null}
            {truncated ? <div className="fp-note">Shortened; the full record is in the conversation.</div> : null}
          </>
        ) : ev && e.category === 'edit' && (e.change?.applied === 'failed' || e.change?.applied === 'declined') ? (
          <div className="fp-note bad">Not applied: the provider recorded it as {e.change.applied}.</div>
        ) : ev?.workingTree && !ev.workingTree.text ? (
          <div className="fp-note">{ev.workingTree.state === 'clean' ? 'git shows no uncommitted change to this file now.' : ev.workingTree.note}</div>
        ) : null}
        <button className="btn sm primary fp-open" onClick={() => openAgentAt(e.sessionKey, openAt(e, ev))} title={ev?.open.note ?? 'Opens this agent’s conversation at this point.'}>
          <MessageSquareText size={13} /> Open conversation here
        </button>
        {ev?.open.note ? <div className="fp-note">{ev.open.note}</div> : null}
      </div>
    </>
  );
}
