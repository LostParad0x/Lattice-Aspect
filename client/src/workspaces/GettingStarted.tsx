import { panelModuleOff } from '../panels/registry';
import { ArrowLeft, ArrowRight, Bell, BookOpen, Bot, CircleCheck, CircleDashed, Compass, FolderKanban, LayoutPanelLeft, MessagesSquare, Network, Plug, Sparkles, Users, X } from 'lucide-react';
import { Modal } from '../components/ui';
import { useApp } from '../store';
import { useWorkspaces } from './store';
import { useLiveProjects } from './hooks';
import { dock } from './dock';
import { cliName, runtimeList } from '../agents/capability';
import { useRuntimeDetection } from '../agents/runtimes';
import { codingTools } from '../setup/FirstRunSetup';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';

/**
 * Getting started (2026-10-27). the owner: "a first run screen that appears when you launch the app for the first time. The
 * user also needs to be able to relaunch it", and "It needs to take the users through the different Primary features
 * of the app". A tour, one main feature per step, each showing what this PC already has (the providers check, the
 * projects, the workspaces, the vault). "Show me" opens that feature's tool and pauses the tour behind a small
 * "Continue" button; opening a tool is a layout action, so nothing here starts, sends or installs anything. Closing it
 * marks it seen; Settings and the palette open it again. The same ground, longer, is in docs/GETTING-STARTED.md.
 */

interface Step {
  id: string;
  title: string;
  icon: React.ComponentType<{ size?: number }>;
  /** The tools "Show me" opens, with their button labels. */
  show?: Array<{ type: string; label: string }>;
}

export const TOUR: Step[] = [
  { id: 'welcome', title: 'Welcome to Lattice Aspect', icon: Sparkles },
  { id: 'agents', title: 'Your agents', icon: Bot, show: [{ type: 'agents', label: 'Show me the Agents tool' }] },
  { id: 'connect', title: 'Connect your AI tools', icon: Plug },
  { id: 'projects', title: 'Projects', icon: FolderKanban, show: [{ type: 'projects', label: 'Show me Projects' }] },
  { id: 'workspaces', title: 'Workspaces', icon: LayoutPanelLeft },
  { id: 'talk', title: 'Talk to your agents', icon: MessagesSquare, show: [{ type: 'agents', label: 'Show me the Agents tool' }] },
  { id: 'managed', title: 'Agents and teams you start', icon: Users, show: [{ type: 'new-managed', label: 'Show me New agent' }] },
  { id: 'watch', title: 'See the work happen', icon: Network, show: [{ type: 'canvas', label: 'Show me the Canvas' }, { type: 'activity', label: 'Show me Live Activity' }] },
  { id: 'needs', title: 'What needs you', icon: Bell },
  { id: 'notes', title: 'Your notes', icon: BookOpen, show: [{ type: 'notes', label: 'Show me Notes' }] },
  { id: 'done', title: 'You’re set', icon: Compass },
];

export function GettingStarted({ step, onStep, onClose, onPause, onOpenSetup }: { step: number; onStep: (n: number) => void; onClose: () => void; onPause: () => void; /** Opens Set up, and the tour waits. Absent while nothing can be saved. */ onOpenSetup?: () => void }) {
  const health = useApp((s) => s.health);
  const projects = useLiveProjects();
  const workspaces = useWorkspaces((s) => s.workspaces.length);
  const activeId = useWorkspaces((s) => s.activeId);

  const at = Math.min(Math.max(step, 0), TOUR.length - 1);
  const s = TOUR[at]!;
  const Icon = s.icon;
  // every AI tool the app can run, as Set up finds them; asked only while this step shows
  const { detection, error: detectionError, checkAgain } = useRuntimeDetection(s.id === 'agents');
  const found = codingTools(detection).some((t) => t.installed);
  const vault = health?.vault.available ?? false;
  const last = at === TOUR.length - 1;
  const done: Record<string, boolean | undefined> = { agents: found, projects: projects.length > 0, workspaces: workspaces > 0, notes: vault };

  const show = (type: string) => {
    if (!activeId || !dock.open(type)) return;
    onPause();
  };
  const addProject = () => {
    onPause();
    useApp.getState().setModal({ kind: 'new-project' });
  };
  const startWorkspace = async () => {
    if (await dock.createFromTemplate('build-ide')) onStep(at + 1);
  };

  return (
    <Modal
      title={
        <span className="sw-tour-title">
          Getting started <span className="faint">· {at + 1} of {TOUR.length}</span>
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <div className="sw-tour-dots grow" role="group" aria-label="Tour steps">
            {TOUR.map((t, i) => (
              <button key={t.id} className={i === at ? 'on' : i < at ? 'past' : ''} aria-label={`Step ${i + 1}: ${t.title}`} aria-current={i === at ? 'step' : undefined} onClick={() => onStep(i)} />
            ))}
          </div>
          {at > 0 ? (
            <button className="btn ghost" onClick={() => onStep(at - 1)}>
              <ArrowLeft size={13} /> Back
            </button>
          ) : (
            <button className="btn ghost" onClick={onClose}>
              Skip the tour
            </button>
          )}
          <button className="btn primary" data-autofocus onClick={() => (last ? onClose() : onStep(at + 1))}>
            {last ? 'Finish' : at === 0 ? 'Start the tour' : 'Next'} {last ? null : <ArrowRight size={13} />}
          </button>
        </>
      }
    >
      <div className="sw-guide">
        <div className="sw-tour-head">
          <span className="sw-guide-icon" aria-hidden>
            <Icon size={18} />
          </span>
          <h2>{s.title}</h2>
          {s.id in done ? <State ok={!!done[s.id]} optional={s.id === 'notes'} /> : null}
        </div>

        {s.id === 'welcome' ? (
          <>
            <p>Lattice Aspect keeps your projects and the AI agents working on them in one place. You can see which agents are on which project, what they’re doing, and what needs you.</p>
            <ul className="sw-tour-points">
              <li>It runs only on this PC and reads the records your agents keep. It never signs in for you. It reads an AI tool’s sign-in only if you turn on live usage for that tool, and only to ask for your usage.</li>
              <li>Opening, moving and closing tools doesn’t affect your agents. Anything that acts on an agent asks you first.</li>
              <li>This tour takes a couple of minutes. “Show me” on a step opens that tool, and the tour waits in the corner until you come back.</li>
            </ul>
          </>
        ) : s.id === 'agents' ? (
          <>
            <p>Lattice Aspect works with the AI tools you already use. It finds them on this PC and lists their conversations for you.</p>
            <ToolsFound detection={detection} error={detectionError} onRetry={checkAgain} onOpenSetup={onOpenSetup} />
          </>
        ) : s.id === 'connect' ? (
          <>
            <p>Set up shows which AI tools are ready, helps you install one or sign in, and helps you choose a notes folder and add your first project. The tour waits in the corner while you use it.</p>
            <SetupButton onOpenSetup={onOpenSetup} />
          </>
        ) : s.id === 'projects' ? (
          <>
            <p>A project is a name and a folder. Every agent working in that folder shows up under it, along with how the project is going, what happened this week and what needs you.</p>
            <p className="faint">{projects.length ? `You have ${projects.length} project${projects.length === 1 ? '' : 's'}.` : 'You have no projects yet.'}</p>
            <div className="sw-tour-actions">
              <button className="btn sm" onClick={addProject}>
                New project…
              </button>
            </div>
          </>
        ) : s.id === 'workspaces' ? (
          <>
            <p>A workspace is a set of tools laid out for what you’re doing now. You build it yourself:</p>
            <ul className="sw-tour-points">
              <li>Add tools with “Add a tool” at the foot of the navigation, or press Ctrl+K and type a tool’s name.</li>
              <li>Drag a tool’s tab to dock it, put it beside another tab, split, float, or pop it out into a separate window.</li>
              <li>Your workspaces are listed under the workspace card. Click one, or press Ctrl+1 to Ctrl+9. The card also has the modes (Build, Research, Coordinate, Monitor) and “Save as template…” for a layout you want to reuse.</li>
            </ul>
            {workspaces ? null : (
              <div className="sw-tour-actions">
                <button className="btn sm" onClick={() => void startWorkspace()}>
                  Start with the Build workspace
                </button>
                <span className="faint small">Or pick another example behind this guide.</span>
              </div>
            )}
          </>
        ) : s.id === 'talk' ? (
          <>
            <p>The Agents tool lists every running and recent conversation: the ones {cliName('claude')} and {cliName('codex')} keep on this PC, and the agents you started here with any AI tool. Open one to follow it live in a Conversation, then:</p>
            <ul className="sw-tour-points">
              <li>Continue it, fork it, or send a message into a conversation that’s open in another app.</li>
              <li>Pick the model and reasoning level for each message.</li>
              <li>Start a new agent in a project with a brief you see first. Nothing starts until you click Start.</li>
            </ul>
            <p className="faint small">Messages are read-only by default. Anything that lets an agent change files asks you first.</p>
          </>
        ) : s.id === 'managed' ? (
          <>
            <p>Lattice Aspect can also start agents itself with {runtimeList()}, alone or as a team. You choose the AI tool and model for each agent. For {runtimeList(['claude', 'codex'], 'and')}, you choose which account each one runs on.</p>
            <ul className="sw-tour-points">
              <li>An agent you start here has the permissions you set: which folders it can use, whether it has the network, and what needs your approval.</li>
              <li>A Team Workspace gives several agents one objective, a shared conversation where you tick which of them each message goes to, and a task board.</li>
              <li>Their changes stay in separate copies until you review them in Changes, file by file or line by line.</li>
            </ul>
          </>
        ) : s.id === 'watch' ? (
          <>
            <p>Two ways to see what your agents are doing:</p>
            <ul className="sw-tour-points">
              <li>The Canvas lays agents out as cards around their projects, with lines for reviews, handoffs and what needs you.</li>
              <li>Live Activity shows what each agent is doing as it happens, and where each detail came from.</li>
            </ul>
          </>
        ) : s.id === 'needs' ? (
          <>
            <p>Needs you, in the top bar, collects everything that needs you: questions, approvals, replies ready for review, stops and sign-in problems, each with its details.</p>
            <ul className="sw-tour-points">
              <li>Mark an item Seen, Snooze it for four hours, or Resolve it. This only hides it. It never answers anything for you.</li>
              <li>Hand work from one agent to another, or ask one to review another’s, with “Request a review” in a conversation (switch to Handoff there). You edit the message and confirm before it goes.</li>
            </ul>
          </>
        ) : s.id === 'notes' ? (
          <>
            <p>Keep notes and checklists in the Notes tool. If you keep an Obsidian vault or any folder of Markdown notes, Lattice Aspect can read it too. One note per project feeds that project’s “Where it stands” summary.</p>
            <p className="faint small">{vault ? 'Your notes folder is connected, read-only.' : 'Optional. To connect a folder of notes, use “Set up again” in Settings.'}</p>
          </>
        ) : (
          <>
            <p>That’s the tour. A few things to remember:</p>
            <ul className="sw-tour-points">
              <li>Ctrl+K finds any tool, workspace, project, conversation or note.</li>
              <li>Settings, in the navigation, has the interface scale, backdrop, motion, where new tools open, your templates and remote access.</li>
              <li>This tour is in Settings and in Ctrl+K as “Getting started” whenever you want it again.</li>
            </ul>
          </>
        )}

        {s.show ? (
          <div className="sw-tour-actions">
            {s.show.filter((x) => !panelModuleOff(x.type)).map((x) => (
              <button key={x.type} className="btn sm" disabled={!activeId} onClick={() => show(x.type)}>
                {x.label}
              </button>
            ))}
            {!activeId ? <span className="faint small">Set up a workspace first (step 5).</span> : null}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function SetupButton({ onOpenSetup }: { onOpenSetup?: () => void }) {
  return onOpenSetup ? <div className="sw-tour-actions"><button type="button" className="btn sm" onClick={onOpenSetup}>Open Set up</button></div> : null;
}

/** The AI tools step's list: every tool the app can run and whether it is on this PC. */
export function ToolsFound({ detection, error, onRetry, onOpenSetup }: { detection?: RuntimeDetectionReport; error?: string; onRetry: () => void; onOpenSetup?: () => void }) {
  if (!detection) return error ? <p className="faint" title={error}>Couldn’t check your AI tools. <button type="button" className="ide-link" onClick={onRetry}>Try again</button></p> : <p className="faint">Looking for AI tools on this PC…</p>;
  const tools = codingTools(detection), none = !tools.some((t) => t.installed);
  return (
    <>
      <ul className="sw-guide-list">
        {tools.map((t) => <li key={t.key}><span className={`dot ${t.installed ? 'ok' : 'off'}`} /> {t.key === 'antigravity' ? 'Gemini' : t.label}: {t.installed ? 'found' : 'not installed'}</li>)}
      </ul>
      {none ? <p className="faint small">You need one of these to start an agent. Set up helps you install one.</p> : null}
      {none ? <SetupButton onOpenSetup={onOpenSetup} /> : null}
    </>
  );
}

function State({ ok, optional }: { ok: boolean; optional?: boolean }) {
  return (
    <span className={`sw-guide-state${ok ? ' ok' : ''}`}>
      {ok ? (
        <>
          <CircleCheck size={13} /> Ready
        </>
      ) : (
        <>
          <CircleDashed size={13} /> {optional ? 'Optional' : 'To do'}
        </>
      )}
    </span>
  );
}

/** While the tour waits for the user to look at a tool: back to the step, or end it. */
export function TourResume({ step, onResume, onClose }: { step: number; onResume: () => void; onClose: () => void }) {
  return (
    <div className="sw-tour-resume" role="region" aria-label="Getting started tour">
      <button className="sw-tour-resume-go" onClick={onResume}>
        <Compass size={14} /> Continue the tour <span className="faint">· {Math.min(step, TOUR.length - 1) + 1} of {TOUR.length}</span>
      </button>
      <button className="sw-icon-btn" aria-label="End the tour" title="End the tour" onClick={onClose}>
        <X size={13} />
      </button>
    </div>
  );
}
