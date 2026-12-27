import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { desktop } from '../workspaces/desktop';
import type { CollabPersonView, CollabProjectDetail } from '@shared/collab/api';
import type { PanelProps } from './types';
import { useShared } from '../queries/shared';
import { useApp } from '../store';
import { useLiveProjects } from '../workspaces/hooks';
import { collabApi } from '../collab/api';
import { connectionQuery, detailQuery, projectsQuery, refreshAfterChange } from '../collab/data';
import { afterLeave, forgetProject, leaveQuestion, otherActiveMembers, refusalOf, type Refusal } from '../collab/flows';
import { onCollabRequest, takeCollabRequest } from '../collab/requests';
import { PanelHead, ProjectDetail, ProjectList, projectName, type DetailFocus } from '../collab/ProjectsView';
import { AttachDialog, FloorDialog, InviteDialog, JoinDialog, ShareDialog } from '../collab/Dialogs';
import { IdentityView } from '../collab/IdentityView';
import { OVERVIEW_TAB, ProjectWorkspace } from '../collab/project/ProjectWorkspace';
import { ConnectionView } from '../collab/ConnectionView';
import { linkRefusedWords, nextStep, type StateAction } from '../collab/words';
import '../collab/shared-projects.css';

/**
 * Shared projects (package 3A, 2026-11-22; docs/collab/progress/3A.md): the list of shared projects, one project's
 * detail, the identity and the connection settings, in one panel of the collaboration module. Opening, moving or
 * restoring it only reads; sharing, inviting, joining, leaving and forgetting each happen only when the person presses
 * that action's own button, through the app's request helper with this start's approval token.
 */
type View = 'projects' | 'identity' | 'connection';
type Params = { projectId?: string; view?: View; tab?: string };
type Dialog = { kind: 'share'; localProjectId?: string } | { kind: 'invite'; projectId: string; name: string } | { kind: 'join'; text?: string; fromLink: boolean } | { kind: 'floor'; project: CollabProjectDetail } | { kind: 'attach'; projectId: string; name: string } | null;

const JOIN_STATE = {
  here: 'Windows opens invitation links in this installation.',
  other: 'Another app opens invitation links on this PC. Choose Join and paste your invitation here.',
  off: 'This profile does not register invitation links. Choose Join to paste an invitation.',
  unavailable: 'Windows could not confirm invitation links. Choose Join to paste an invitation.',
};

const NO_LOCAL: Array<{ id: string; name: string }> = [];

export default function SharedProjectsPanel({ params, setParams, visible, setTitle }: PanelProps<Params>) {
  const view: View = params.view ?? 'projects';
  const selected = view === 'projects' ? params.projectId : undefined;
  const { data: answer, error } = useShared(projectsQuery, visible);
  const local = useLiveProjects();
  const localList = useMemo(() => (local.length ? local.map((p) => ({ id: p.id, name: p.name })) : NO_LOCAL), [local]);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [handler, setHandler] = useState<keyof typeof JOIN_STATE | null>(null);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    void desktop.bridge?.collab?.joinStatus?.().then(status => { if (current) setHandler(status); })
      .catch(() => { if (current) setHandler('unavailable'); });
    return () => { current = false; };
  }, [visible]);
  // what a notification was about in the project it opened (page memory only; dropped when another project is opened)
  const [focus, setFocus] = useState<{ projectId: string; focus: DetailFocus } | null>(null);
  const ask = useApp((s) => s.ask);
  const root = useRef<HTMLDivElement>(null);
  const doc = () => root.current?.ownerDocument ?? document;

  useEffect(() => { setTitle(answer?.projects.length ? `Shared projects · ${answer.projects.length}` : 'Shared projects'); }, [answer?.projects.length, setTitle]);

  // a palette command, a notification or a join link left a request for this panel: taken once, shown as a dialog (changes nothing)
  useEffect(() => {
    const take = () => {
      const r = takeCollabRequest();
      if (!r) return;
      if (r.kind === 'share') setDialog({ kind: 'share', ...(r.localProjectId ? { localProjectId: r.localProjectId } : {}) });
      else if (r.kind === 'join') setDialog({ kind: 'join', ...(r.text ? { text: r.text } : {}), fromLink: r.from === 'link' });
      else if (r.kind === 'link-refused') setNotice(linkRefusedWords(r.code));
      else { setFocus(r.focus ? { projectId: r.projectId, focus: r.focus } : null); setParams({ view: 'projects', projectId: r.projectId, tab: undefined }); }
    };
    take();
    return onCollabRequest(take);
  }, [setParams]);

  const open = useCallback((projectId: string | undefined) => setParams({ view: 'projects', projectId, tab: undefined }), [setParams]);
  const act = async (key: string, work: () => Promise<unknown>, projectId?: string) => {
    setBusy(key); setProblem(null);
    try { await work(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(undefined); refreshAfterChange(projectId); }
  };

  return <div className="shp sw-fill" ref={root}>
    <PanelHead view={view} onView={(v) => setParams({ view: v, projectId: undefined })} onShare={() => setDialog({ kind: 'share' })} onJoin={() => setDialog({ kind: 'join', fromLink: false })} />
    <div className={`shp-scroll${selected ? ' has-ws' : ''}`} tabIndex={-1}>
      {/* the panel's own messages sit within the page's measure, as banners, not as one line across a 3440 panel */}
      {handler && view === 'projects' && !selected ? <div className="shp-page shp-msgs"><p className="faint">{JOIN_STATE[handler]}</p></div> : null}
      {notice || problem ? <div className="shp-page shp-msgs">
        {notice ? <div className="shp-banner" role="status"><span className="grow">{notice}</span><button className="btn sm ghost" onClick={() => setNotice(null)}>Dismiss</button></div> : null}
        {problem ? <div className="shp-banner bad" role="alert"><span className="grow">{problem.message}{nextStep(problem.code) ? ` ${nextStep(problem.code)}` : ''}</span><button className="btn sm ghost" onClick={() => setProblem(null)}>Dismiss</button></div> : null}
      </div> : null}
      {view === 'identity' ? <IdentityView gate={answer?.identity} visible={visible} /> : view === 'connection' ? <ConnectionView visible={visible} /> : selected ? (
        <SelectedProject projectId={selected} visible={visible} busy={busy} summary={answer?.projects.find((p) => p.projectId === selected)}
          focus={focus?.projectId === selected ? focus.focus : null} tab={params.tab} onTab={(tab) => { setFocus(null); setParams({ ...params, tab: tab === OVERVIEW_TAB ? undefined : tab }); }}
          onBack={() => { setFocus(null); open(undefined); }} onInvite={(name) => setDialog({ kind: 'invite', projectId: selected, name })}
          onAttach={(name) => setDialog({ kind: 'attach', projectId: selected, name })}
          onCancelInvitation={(invitationId) => void act('cancel', () => collabApi.cancelInvitation(selected, invitationId), selected)}
          onAction={async (a, project) => {
            const name = project ? projectName(project) : 'this project';
            if (a === 'retry') return void act(a, () => collabApi.retry(selected), selected);
            if (a === 'open') {
              // an ended project cannot be opened again: the service says why, as a state, and Forget is what remains
              return void act(a, async () => { const r = await collabApi.open(selected); if (!r.opened && r.endedReason) setNotice(r.endedReason); }, selected);
            }
            if (a === 'identity') return setParams({ view: 'identity', projectId: undefined });
            if (a === 'join-again') return setDialog({ kind: 'join', fromLink: false });
            if (a === 'raise-floor') return project?.floor ? setDialog({ kind: 'floor', project }) : setProblem({ message: 'The host’s floor is not in the project’s detail yet. Read it again in a moment.' });
            if (a === 'leave') {
              const host = project?.role === 'host';
              const r = await ask({ ...leaveQuestion(name, host, host ? otherActiveMembers(project?.people ?? null) : null), doc: doc() });
              if (r.ok) void act(a, async () => setNotice(afterLeave(name, await collabApi.leave(selected))), selected);
              return;
            }
            if (a === 'forget') {
              setBusy(a); setProblem(null);
              try {
                const out = await forgetProject(collabApi, { projectId: selected, name }, async (q) => (await ask({ ...q, danger: true, doc: doc() })).ok);
                if (out.done) { setFocus(null); open(undefined); setNotice(out.answer.deferred && out.answer.note ? `“${name}” was forgotten on this PC. ${out.answer.note}` : `“${name}” was forgotten on this PC.${out.answer.localProjectId ? ' Its local project and folder are still there.' : ''}`); }
              } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(undefined); refreshAfterChange(); }
            }
          }} />
      ) : (
        <div className="shp-pad shp-page">
          <ProjectList {...(answer ? { answer } : {})} {...(error ? { error } : {})} onOpen={open} onShare={() => setDialog({ kind: 'share' })} onJoin={() => setDialog({ kind: 'join', fromLink: false })} onIdentity={() => setParams({ view: 'identity', projectId: undefined })} onReload={() => projectsQuery.refresh()} onUnlock={() => void act('unlock', () => collabApi.unlock())} />
        </div>
      )}
    </div>
    {dialog?.kind === 'share' ? <ShareDialog projects={localList} {...(dialog.localProjectId ? { initial: dialog.localProjectId } : {})} onClose={() => setDialog(null)} onShared={(a, inviteNow) => { setDialog(inviteNow ? { kind: 'invite', projectId: a.projectId, name: a.name } : null); open(a.projectId); }} /> : null}
    {dialog?.kind === 'invite' ? <InviteWithConnection projectId={dialog.projectId} name={dialog.name} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'join' ? <JoinDialog {...(dialog.text ? { initialText: dialog.text } : {})} fromLink={dialog.fromLink} projects={localList} onClose={() => setDialog(null)} onOpenProject={(id) => open(id)} /> : null}
    {dialog?.kind === 'floor' ? <FloorDialog project={dialog.project} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'attach' ? <AttachDialog projectId={dialog.projectId} name={dialog.name} projects={localList} onClose={() => setDialog(null)} /> : null}
  </div>;
}

/** The invite dialog reads the connection view (this PC's addresses, whether the relay is set up) while it is open. */
function InviteWithConnection({ projectId, name, onClose }: { projectId: string; name: string; onClose: () => void }) {
  const { data } = useShared(connectionQuery);
  return <InviteDialog projectId={projectId} name={name} connection={data} onClose={onClose} />;
}

/**
 * One shared project: its workspace (package 3E), whose first tab is this package's detail (people, connection,
 * invitations) exactly as before, and whose other tabs come from client/src/collab/project/tabs.ts. A notification about
 * a member or an invitation shows the first tab, where that row is marked.
 */
function SelectedProject({ projectId, visible, busy, summary, focus, tab, onTab, onBack, onInvite, onAttach, onCancelInvitation, onAction }: {
  projectId: string; visible: boolean; busy?: string; summary: Parameters<typeof ProjectDetail>[0]['summary']; focus: DetailFocus | null; tab?: string; onTab: (tab: string) => void;
  onBack: () => void; onInvite: (name: string) => void; onAttach: (name: string) => void; onCancelInvitation: (invitationId: string) => void; onAction: (a: StateAction, project: CollabProjectDetail | undefined) => void;
}) {
  const q = detailQuery(projectId);
  const { data, error } = useShared(q, visible);
  // members past the first page, read when the person asks (Show more members); started again when the first page changes
  const [more, setMore] = useState<{ first: string | null; people: CollabPersonView[]; next: string | null } | null>(null);
  const [peopleBusy, setPeopleBusy] = useState(false);
  const first = data?.people?.[0]?.personId ?? null;
  const pages = more && more.first === first ? more : null;
  const morePeople = async () => {
    const after = pages ? pages.next : data?.peopleNext;
    if (!after) return;
    setPeopleBusy(true);
    try { const page = await collabApi.projectPeople(projectId, after); setMore({ first, people: [...(pages?.people ?? []), ...(page.people ?? [])], next: page.peopleNext }); } catch { /* the button stays; the detail's own error line says when reads fail */ } finally { setPeopleBusy(false); }
  };
  const name = projectName(data ?? summary ?? { name: null, localName: null, projectId });
  const overview = <div className="shp-pad shp-page">
    <ProjectDetail {...(summary ? { summary } : {})} {...(data ? { detail: data } : {})} {...(error ? { error } : {})} {...(busy ? { busy } : {})}
      {...(pages ? { morePeople: pages.people, peopleNext: pages.next } : {})} peopleBusy={peopleBusy} focus={focus} bare={!!(data ?? summary)}
      onBack={onBack} onReload={() => q.refresh()} onInvite={() => onInvite(name)} onAttach={() => onAttach(name)} onMorePeople={() => void morePeople()}
      onCancelInvitation={onCancelInvitation} onAction={(a) => onAction(a, data)} />
  </div>;
  return <ProjectWorkspace projectId={projectId} {...(data ? { detail: data } : {})} {...(summary ? { summary } : {})} visible={visible}
    tab={focus ? OVERVIEW_TAB : tab} onTab={onTab} onBack={onBack} overview={overview} />;
}
