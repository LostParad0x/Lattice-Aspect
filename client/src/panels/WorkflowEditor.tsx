import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ShieldAlert, Sparkles, Workflow } from 'lucide-react';
import { AddToStudio } from './AddToStudio';
import { desktop, type BrowserState } from '../workspaces/desktop';
import { MANAGER_WHY, MEMORY_OPTIONS, NEW_PROFILE_MEMORY, QUICK_PORT_FIRST, QUICK_PORT_LAST, guardLine, guardStopText, newProfileManager, statsLine, type MediaProfileView, type MediaReport } from '@shared/local-media';
import { FRAME_ALLOW, FRAME_SANDBOX, editorEmbed, editorState, nativeViewId, type EditorEmbed, type EditorState } from './media-modes';
import { useLaidPage } from './laid-page';

/**
 * Image and video, the Advanced Workflow Editor (the owner, 2026-11-22; docs/LOCAL-MEDIA.md, "Two modes"). ComfyUI's own page, the one the app
 * started on 127.0.0.1, fills the panel with nothing removed or wrapped: the app adds no filter between the owner and the
 * page, hides nothing of it (its manager included) and restricts no workflow. How it is shown depends on the window
 * (media-modes.ts editorEmbed): a view of its own laid over the panel in the desktop app (the Browser panel's mechanism),
 * an iframe in a browser tab on the PC, nothing through the remote door.
 *  - No ComfyUI running: one card with one button, in the style of Local models' one-press card. With an install known,
 *    "Start ComfyUI and open the editor" (the saved profile, or a new one with dynamic VRAM, disk offload and ComfyUI-Manager
 *    on); with none, one sentence and the Setup door. Nothing starts without the press.
 *  - Running: a slim bar above the page with its health line, the memory guard's reading (it still ends ComfyUI when RAM
 *    runs out) and Stop. A restart ComfyUI asks for keeps the page; ComfyUI's page reconnects by itself.
 *  - Add to Creative Studio on the bar (2026-11-23, AddToStudio.tsx): a sheet under it that reads ComfyUI's own history
 *    through the service and makes the workflow just run here a model of Creative Studio, asking only for a name.
 */

export interface WorkflowEditorProps {
  report?: MediaReport;
  error?: string;
  /** The panel's own action in progress (the press is 'quick', a profile's `${id}:stop`). */
  busy?: string;
  /** A refusal of the press or of Stop. */
  actionError?: string;
  /** Shown now (its mode chosen, Setup closed, the panel visible). Hidden, ComfyUI's page stays open out of sight. */
  shown: boolean;
  panelId: string;
  popout?: boolean;
  /** The profile chosen for the editor (the panel's parameter). */
  chosen?: string;
  onChoose?: (id: string) => void;
  onQuickStart?: (profile?: string) => void;
  onStop?: (id: string) => void;
  onSetup?: () => void;
  /** Opens a page in a Browser panel (the desktop app). */
  onOpen?: (url: string) => void;
  /** Tests name the window; otherwise it is this one's. */
  embed?: EditorEmbed;
  now?: number;
  /** With no ComfyUI added, the card shows this (the panel's find card, 2026-11-23) in place of the Setup sentence. */
  noComfy?: ReactNode;
  /** The line after an install ended or Use this one added one (MediaFind.tsx, FindNotice), in the card above its facts. */
  notice?: ReactNode;
  /** Switches to Creative Studio, with a model picked (after Add to Creative Studio, 2026-11-23). */
  onStudio?: (recipe?: string) => void;
  /** The Add to Creative Studio sheet open to begin with (tests). */
  adding?: boolean;
}

/** Under the bar when the install has no ComfyUI-Manager package (2026-11-23): said once, plainly; nothing is installed. */
export const NO_MANAGER_PACKAGE_NOTE = 'This ComfyUI has no ComfyUI-Manager package, so its page has no manager. Lattice Aspect installs nothing for it; the manager_requirements.txt in its ComfyUI folder names what to install if you want it.';
export const EDITOR_LEAD = 'ComfyUI\'s own page, with its whole node graph, menus, manager, custom nodes, LoRAs, saved workflows and queue, opens here. Lattice Aspect adds nothing between you and it.';
export const NONE_TEXT = 'No ComfyUI is added yet: install ComfyUI on this PC if it is not there, then add the folder it is in under Setup.';
export const AWAY_TEXT = 'ComfyUI runs on the PC, and this device can’t reach it through remote access. Open its page on the PC, in the desktop app or a browser tab there.';
export const START_LABEL = 'Start ComfyUI and open the editor';
export const ADD_HINT = 'Makes the workflow you just ran here a model in Creative Studio: read from ComfyUI\'s own history, nothing to export or paste.';

export function WorkflowEditor(p: WorkflowEditorProps) {
  const embed = p.embed ?? editorEmbed({ desktop: desktop.available, hostname: typeof location === 'undefined' ? '' : location.hostname });
  const st = editorState(p.report, p.chosen);
  if (p.error && !p.report) return <div className="mv-editor"><div className="tl-scroll lm-body mv-editor-card"><p className="sy-bad" role="alert">Image and video could not be read: {p.error}</p></div></div>;
  if (st.kind === 'running' || st.kind === 'restarting') return <RunningEditor {...p} embed={embed} view={st.view} />;
  return (
    <div className="mv-editor">
      <div className="tl-scroll lm-body mv-editor-card" tabIndex={0} aria-label="Advanced Workflow Editor">
        <EditorCard {...p} st={st} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ the one-press card

function Head({ title, lead, tone }: { title: string; lead?: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className="oc-head">
      <span className={`oc-icon${tone ? ` oc-icon-${tone}` : ''}`} aria-hidden>
        {tone === 'ok' ? <Check size={18} /> : tone === 'warn' ? <ShieldAlert size={18} /> : <Workflow size={18} />}
      </span>
      <div className="oc-head-text">
        <h3 className="oc-title">{title}</h3>
        {lead ? <p className="oc-lead">{lead}</p> : null}
      </div>
    </div>
  );
}

const memoryWords = (ids: readonly string[]) => {
  const names = MEMORY_OPTIONS.filter((o) => ids.includes(o.id)).map((o) => o.label);
  return names.length ? names.join(', ') : 'ComfyUI\'s own defaults';
};

/** The log's last lines, folded; open when the start failed. */
function LogTail({ v, open }: { v: MediaProfileView; open?: boolean }) {
  if (!v.lines?.length) return null;
  return (
    <details className="mv-log" open={open}>
      <summary className="faint tiny">The log&apos;s last lines</summary>
      <pre className="tiny" aria-label="Last lines of its log">
        {v.lines.join('\n')}
      </pre>
    </details>
  );
}

export function EditorCard(p: WorkflowEditorProps & { st: EditorState }) {
  const { st, report, busy } = p;
  const refusal = p.actionError ? (
    <p className="sy-bad tiny oc-refusal" role="alert">
      {p.actionError}
    </p>
  ) : null;
  if (st.kind === 'reading') return <section className="oc mv-card" aria-label="Advanced Workflow Editor"><Head title="Advanced Workflow Editor" lead="Reading ComfyUI on this PC…" /></section>;
  // just added: the line stays while the panel reads ComfyUI as known, in place of the find card
  if (st.kind === 'none' && p.notice) return <section className="oc mv-card" aria-label="Advanced Workflow Editor"><Head title="Advanced Workflow Editor" lead="Reading ComfyUI on this PC…" />{p.notice}</section>;
  if (st.kind === 'none' && p.noComfy) return <div className="mv-card mv-find">{p.noComfy}</div>;
  if (st.kind === 'none')
    return (
      <section className="oc mv-card" aria-label="Advanced Workflow Editor">
        <Head title="Advanced Workflow Editor" lead={NONE_TEXT} />
        <div className="oc-acts">
          <button type="button" className="btn primary oc-go" onClick={p.onSetup}>
            Open Setup
          </button>
        </div>
        {refusal}
      </section>
    );
  if (st.kind === 'starting' || st.kind === 'stopping') {
    const v = st.view, secs = v.since ? Math.max(0, Math.round(((p.now ?? Date.now()) - Date.parse(v.since)) / 1000)) : undefined;
    return (
      <section className="oc mv-card" aria-label="Advanced Workflow Editor">
        <Head
          title={st.kind === 'starting' ? 'Starting ComfyUI…' : 'Stopping ComfyUI…'}
          lead={st.kind === 'starting' ? `${v.profile.name} is starting on 127.0.0.1:${v.profile.port}${secs !== undefined ? `, ${secs} s so far` : ''}. The editor opens when ComfyUI answers; custom nodes load first, so this can take a minute or two.` : `${v.profile.name} is being stopped.`}
        />
        <p className="tiny">{report ? guardLine(report) : null}</p>
        {st.kind === 'starting' ? (
          <div className="oc-acts">
            <button type="button" className="btn" disabled={!!busy} onClick={() => p.onStop?.(v.profile.id)}>
              {busy === `${v.profile.id}:stop` ? 'Stopping…' : 'Stop'}
            </button>
          </div>
        ) : null}
        <LogTail v={v} />
        {refusal}
      </section>
    );
  }
  // ready: installs are known and nothing runs (the editor draws the page itself while one runs)
  if (st.kind !== 'ready') return null;
  const start = st.start, last = st.last;
  const installView = report?.installs.find((i) => i.install.id === start?.profile.install) ?? report?.installs.find((i) => !i.problem) ?? report?.installs[0];
  const install = installView?.install;
  const startable = report?.profiles.filter((v) => !!v.command) ?? [];
  return (
    <section className="oc mv-card" aria-label="Advanced Workflow Editor">
      <Head title="Advanced Workflow Editor" lead={EDITOR_LEAD} />
      {p.notice}
      <dl className="oc-facts">
        <div className="oc-fact">
          <dt>ComfyUI</dt>
          <dd>
            <b>{install ? `ComfyUI${install.version ? ` ${install.version}` : ''}` : 'ComfyUI'}</b>
            {install ? <span className="oc-sub sy-path" title={install.root}>{`${install.kind === 'portable' ? 'portable build' : 'manual install'} in ${install.root}`}</span> : null}
          </dd>
        </div>
        <div className="oc-fact">
          <dt>Starts</dt>
          <dd>
            <b>{start ? start.profile.name : 'A new profile'}</b>
            <span className="oc-sub">{start ? `on 127.0.0.1:${start.profile.port}${start.profile.card ? `, the ${start.profile.card}` : ''}` : `on the first free port from ${QUICK_PORT_FIRST} to ${QUICK_PORT_LAST}`}</span>
          </dd>
        </div>
        <div className="oc-fact">
          <dt>Memory</dt>
          <dd>
            <b>{memoryWords(start ? start.profile.memory : NEW_PROFILE_MEMORY)}</b>
            <span className="oc-sub">{start ? (start.profile.manager ? 'ComfyUI-Manager on' : 'ComfyUI-Manager off in this profile') : newProfileManager(installView) ? 'ComfyUI-Manager on' : 'ComfyUI-Manager off: this ComfyUI does not have it'}</span>
          </dd>
        </div>
        <div className="oc-fact">
          <dt>Memory guard</dt>
          <dd>
            <b>{report ? `Ends it under ${report.memoryFloorGiB} GiB` : 'On'}</b>
            <span className="oc-sub">{report ? `of available RAM, read every ${report.guard.everySec} s` : null}</span>
          </dd>
        </div>
      </dl>
      {startable.length > 1 ? (
        <label className="lp-field mv-card-pick">
          <span className="lp-cap">Profile</span>
          <select className="select" value={start?.profile.id ?? ''} onChange={(e) => p.onChoose?.(e.target.value)}>
            {startable.map((v) => (
              <option key={v.profile.id} value={v.profile.id}>
                {`${v.profile.name} · 127.0.0.1:${v.profile.port}${v.profile.card ? ` · ${v.profile.card}` : ''}`}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="oc-acts">
        <button type="button" className="btn primary oc-go" disabled={!!busy} onClick={() => p.onQuickStart?.(start?.profile.id)}>
          {busy === 'quick' ? 'Starting…' : START_LABEL}
        </button>
        <button type="button" className="ide-link" onClick={p.onSetup}>
          Setup
        </button>
      </div>
      <p className="faint tiny">Nothing starts until you press it. ComfyUI listens on 127.0.0.1 only, and the memory guard ends it if the PC&apos;s available RAM stays under the floor. {start ? '' : MANAGER_WHY}</p>
      {last?.guardStop ? <p className="sy-warn tiny" role="note">{guardStopText(last.guardStop, last.profile.name)}</p> : last?.state === 'failed' && last.detail ? <p className="sy-bad tiny">{last.detail}</p> : null}
      {last ? <LogTail v={last} open={last.state === 'failed'} /> : null}
      {refusal}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ ComfyUI's page

/** Why the desktop app's embedded page could not do something, and what to do instead. */
export function blockedWords(b: NonNullable<BrowserState['blocked']>): string {
  switch (b.kind) {
    case 'popup':
      return `ComfyUI's page asked to open ${b.detail} in a new window.`;
    case 'download':
      return `ComfyUI's page tried to save ${b.detail}. The desktop app's embedded pages do not save files: ComfyUI keeps what it makes in its output folder, Workflow › Save keeps a workflow in ComfyUI's own user folder, and Open in a new tab in a browser tab of Lattice Aspect saves files as usual.`;
    case 'permission':
      return `ComfyUI's page asked for ${b.detail.replace(/[-_]/g, ' ')}, which the desktop app does not give its embedded pages.`;
    default:
      return `ComfyUI's page tried to go to ${b.detail}, which an embedded page does not load.`;
  }
}

function RunningEditor(p: WorkflowEditorProps & { embed: EditorEmbed; view: MediaProfileView }) {
  const { view, embed, report } = p;
  const url = `http://127.0.0.1:${view.profile.port}`;
  const restarting = view.state !== 'running';
  const host = useRef<HTMLDivElement>(null);
  const [reloads, setReloads] = useState(0);
  // Add to Creative Studio (2026-11-23): a sheet under the bar that reads ComfyUI's own history
  const [adding, setAdding] = useState(!!p.adding);
  const laid = useLaidPage({ id: nativeViewId(p.panelId), url: embed === 'native' ? url : undefined, shown: p.shown, host, popout: p.popout });
  // a restart that ComfyUI asked for keeps the page; once it answers again, a page that failed to load meanwhile is loaded again
  const wasRestarting = useRef(restarting);
  const { command } = laid, pageFailed = !!laid.state?.error;
  useEffect(() => {
    if (wasRestarting.current && !restarting && pageFailed) command('reload');
    wasRestarting.current = restarting;
  }, [restarting, pageFailed, command]);
  const reload = () => (embed === 'native' ? laid.command('reload') : setReloads((n) => n + 1));
  const blocked = laid.state?.blocked;
  const health = restarting ? `Restarting, as ComfyUI asked${view.restarts ? ` (restart ${view.restarts})` : ''}…` : view.stats ? statsLine(view.stats) : 'Reading its health…';
  const guard = report ? guardLine(report) : '';
  return (
    <div className="mv-editor mv-editor-live">
      <div className="mv-bar" role="group" aria-label="ComfyUI">
        <span className={`mv-bar-dot${restarting ? ' mv-bar-wait' : ''}`} aria-hidden />
        <b className="mv-bar-name">{view.profile.name}</b>
        <span className="faint mv-bar-at">127.0.0.1:{view.profile.port}</span>
        <span className="mv-bar-health" aria-label="Health" title={health}>
          {health}
        </span>
        <span className="mv-bar-guard" aria-label="Memory guard" title={guard}>
          {guard}
        </span>
        <span className="mv-bar-acts">
          <button type="button" className="btn sm mv-bar-add" aria-expanded={adding} disabled={restarting} onClick={() => setAdding((a) => !a)} title={ADD_HINT}>
            <Sparkles size={13} aria-hidden /> Add to Creative Studio
          </button>
          <button type="button" className="ide-link" onClick={reload} title="Loads ComfyUI's page again">
            Reload
          </button>
          {embed === 'native' ? (
            <>
              <button type="button" className="ide-link" onClick={() => laid.command('devtools')} title="The page's own developer tools, in a window of their own">
                Page tools
              </button>
              <button type="button" className="ide-link" onClick={() => p.onOpen?.(url)} title={`${url} in a Browser panel of its own`}>
                Open in a Browser panel
              </button>
            </>
          ) : embed === 'frame' ? (
            <a className="ide-link" href={url} target="_blank" rel="noreferrer" title={`${url} in a tab of its own`}>
              Open in a new tab
            </a>
          ) : null}
          <button type="button" className="btn sm" disabled={!!p.busy} onClick={() => p.onStop?.(view.profile.id)}>
            {p.busy === `${view.profile.id}:stop` ? 'Stopping…' : 'Stop'}
          </button>
        </span>
      </div>
      {adding && !restarting ? <div className="mv-bar-note mv-add-at"><AddToStudio profile={view.profile.id} onClose={() => setAdding(false)} onOpenStudio={(recipe) => { setAdding(false); p.onStudio?.(recipe); }} /></div> : null}
      {view.profile.manager !== true && report?.installs.find((i) => i.install.id === view.profile.install)?.managerPackage === false ? (
        <p className="mv-bar-note faint tiny">{NO_MANAGER_PACKAGE_NOTE}</p>
      ) : view.profile.manager !== true ? (
        <p className="mv-bar-note faint tiny">
          ComfyUI-Manager is off in this profile, so its page has no manager.{' '}
          <button type="button" className="ide-link" onClick={p.onSetup}>
            Turn it on in Setup
          </button>{' '}
          (Servers, then Edit while it is stopped).
        </p>
      ) : null}
      {p.actionError ? (
        <p className="mv-bar-note sy-bad tiny" role="alert">
          {p.actionError}
        </p>
      ) : null}
      {blocked ? (
        <div className="sw-banner warn ed-banner mv-bar-note" role="status">
          <ShieldAlert size={13} aria-hidden />
          <span className="grow">{blockedWords(blocked)}</span>
          {blocked.kind === 'popup' && /^https?:\/\//i.test(blocked.detail) ? (
            <button type="button" className="btn sm" onClick={() => (p.onOpen?.(blocked.detail), laid.command('dismiss'))}>
              Open it in a Browser panel
            </button>
          ) : null}
          <button type="button" className="btn sm ghost" onClick={() => laid.command('dismiss')}>
            Dismiss
          </button>
        </div>
      ) : null}
      {laid.error ? (
        <p className="mv-bar-note sy-bad tiny" role="alert">
          ComfyUI&apos;s page could not be opened here: {laid.error}
        </p>
      ) : null}
      {embed === 'away' ? (
        <div className="mv-page mv-page-away">
          <p>{AWAY_TEXT}</p>
        </div>
      ) : embed === 'frame' ? (
        <div className="mv-page">
          <iframe key={reloads} className="mv-frame" src={url} title={`ComfyUI, ${view.profile.name}`} sandbox={FRAME_SANDBOX} allow={FRAME_ALLOW} allowFullScreen />
        </div>
      ) : (
        <div className="mv-page" ref={host} aria-label={`ComfyUI, ${view.profile.name}`}>
          {laid.frozen ? (
            <img className="br-frozen" src={laid.frozen} alt="" draggable={false} />
          ) : laid.frozen === null ? (
            <div className="br-start faint">The page is paused while something covers it.</div>
          ) : laid.state?.error ? (
            <div className="br-start" role="alert">
              <ShieldAlert size={22} aria-hidden />
              <p>{restarting ? 'ComfyUI is restarting; its page comes back when it answers.' : `ComfyUI's page could not be loaded: ${laid.state.error.description || 'unknown error'} (${laid.state.error.code}).`}</p>
              {restarting ? null : (
                <button type="button" className="btn sm" onClick={reload}>
                  Reload
                </button>
              )}
            </div>
          ) : !laid.available ? (
            <div className="br-start faint">The desktop app lays ComfyUI&apos;s page here.</div>
          ) : null}
        </div>
      )}
    </div>
  );
}
