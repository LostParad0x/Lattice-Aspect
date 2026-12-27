import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useApp } from '../../store';
import { useWorkspaces } from '../../workspaces/store';
import { subscribeCollab } from '../../queries/live';
import { createTerminalRenderer, terminalFontSize, type TerminalRenderer } from '../../panels/terminalRenderer';
import { refusalOf } from '../flows';
import { shareApi, type ShareLink, type TerminalItem } from './api';
import { applyOutput, canType } from './flows';
import { inputChunks, linkReasonWords } from './words';

/**
 * A terminal another member offered, watched here (package P3): drawn by the app's one terminal renderer (the Terminal
 * panel's, client/src/panels/terminalRenderer.ts, with its escape-sequence protections: no clipboard writes from the
 * output, links only after a confirm). Watching starts when this mounts and stops when it unmounts; output is read with
 * the offset the route gave, on each live message for the project and once a second while connected. Keys are sent only
 * while this person holds input control; otherwise the view takes no input at all.
 */
const READ_MS = 1_000;

export function SharedTerminal({ projectId, item, me }: { projectId: string; item: TerminalItem; me: string | null }) {
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<TerminalRenderer | null>(null);
  const offset = useRef<number | undefined>(undefined);
  const typing = useRef(false);
  const typable = canType(item, me);
  typing.current = typable;
  const [link, setLink] = useState<ShareLink | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const ask = useApp((s) => s.ask), toast = useApp((s) => s.toast);
  const deps = useRef({ ask, toast });
  deps.current = { ask, toast };

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const r = createTerminalRenderer(el, { fontSize: terminalFontSize(useWorkspaces.getState().prefs.textScale), deps: () => deps.current, disableStdin: false });
    renderer.current = r;
    offset.current = undefined;
    let stopped = false, ended = false, reading = false, again = false, timer = 0;
    // keys go out one request at a time, in order, and only while this person holds control
    let queue: string[] = [], sending = false;
    const flush = async () => {
      if (sending) return;
      sending = true;
      while (queue.length && !stopped) {
        const data = queue.shift()!;
        try { await shareApi.input(projectId, item.terminalId, data); } catch (error) { queue = []; setProblem(refusalOf(error).message); }
      }
      sending = false;
    };
    const keys = r.term.onData((d) => { if (!typing.current) return; queue.push(...inputChunks(d)); void flush(); });
    const read = async () => {
      if (stopped) return;
      if (reading) { again = true; return; }
      reading = true;
      try {
        const out = await shareApi.output(projectId, item.terminalId, offset.current);
        if (stopped) return;
        offset.current = applyOutput(r.term, out);
        setLink(out.watch);
        // access ended (revoked, stopped, host lost): nothing more is read until the person watches again
        if (out.watch?.status === 'disconnected') ended = true;
        setProblem(null);
      } catch (error) {
        if (!stopped) setProblem(refusalOf(error).message);
      } finally {
        reading = false;
        if (again) { again = false; void read(); }
      }
    };
    void shareApi.watch(projectId, item.terminalId, true).then((a) => { if (!stopped) { setLink(a.watch); void read(); } }).catch((error) => !stopped && setProblem(refusalOf(error).message));
    const off = subscribeCollab((c) => { if (c.p === projectId && !ended) void read(); });
    const tick = () => { timer = window.setTimeout(() => { void read().finally(() => { if (!stopped && !ended) tick(); }); }, READ_MS); };
    tick();
    const fit = () => { try { r.fit.fit(); } catch { /* not laid out */ } };
    fit();
    const RO = el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    const ro = new RO(() => fit());
    ro.observe(el);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      off();
      ro.disconnect();
      keys.dispose();
      r.dispose();
      renderer.current = null;
      void shareApi.watch(projectId, item.terminalId, false).catch(() => undefined);
    };
  }, [projectId, item.terminalId, round]);

  useEffect(() => { if (typable) renderer.current?.term.focus(); }, [typable]);

  const down = link?.status === 'disconnected';
  return <div className="p3-term">
    <div className="p3-term-bar" role="status" aria-live="polite">
      <b className="p3-label">{item.label}</b>
      <span className="faint">{down ? 'Disconnected' : link?.status === 'connecting' ? 'Connecting…' : link?.status === 'live' ? (typable ? 'You hold input: keys go to their terminal' : 'Watching: your keys are not sent') : 'Starting to watch…'}</span>
    </div>
    <div className={`p3-term-host${down ? ' dim' : ''}`} ref={host} aria-label={`Terminal ${item.label}, ${typable ? 'you may type' : 'output only'}`} />
    {down ? <div className="shp-banner p3-term-down" role="alert">
      <span className="grow">{linkReasonWords(link?.reason ?? null)} Nothing more is shown until you watch again.</span>
      <button className="btn sm" onClick={() => setRound((n) => n + 1)}><RefreshCw size={12} aria-hidden /> Watch again</button>
    </div> : null}
    {problem && !down ? <p className="shp-error" role="alert">{problem}</p> : null}
  </div>;
}
