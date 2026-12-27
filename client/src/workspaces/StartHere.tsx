import { intoWorkspace } from './into-workspace';
import { useNewcomerChoices } from '../setup/newcomer-choices';
import { GitSetup } from '../setup/GitSetup';
import { moduleOn } from '../modules';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, BookOpen, Bot, Clapperboard, Cpu,FileText, FolderKanban, FolderOpen, Globe, LayoutGrid, Plus, RefreshCw, Rocket, Search, Wrench } from 'lucide-react';
import type { RuntimeKey } from '@shared/runtimes';
import { RUNTIME_SHORT, type RuntimeChoice, type Starter, type StarterId, type StarterResult } from '@shared/starters';
import { type SetupStatus } from '@shared/setup';
import { AgentOrb } from '../components/AgentOrb';
import { useApp } from '../store';
import { useRuntimeDetection } from '../agents/runtimes';
import { agentsQuery } from '../queries/shared';
import { setupApi } from '../setup/api';
import { VaultSettings } from '../vault/VaultSettings';
import { dock } from './dock';
import { useWorkspaces } from './store';
import { useLiveProjects } from './hooks';
import { workspaceIcon } from './LibraryRail';
import { HomeLight, useGlassPointer, useHomeLive } from './HomeGlass';
import { chipColumns, setBeginner, talkSays } from './beginner';
import { runtimeSlot, StarterDialog, startersApi } from './StarterProject';
import { GuideBand } from '../guide/SetupGuide';
import '../styles/home.css';
import '../styles/home-glass.css';
import '../styles/setup.css';
import '../styles/start-here.css';

/**
 * The beginner's first screen (upgrade plan 5.4, with addition C; 2026-11-10). It takes Home's place while the beginner's
 * view is on (shared/beginner.ts) and no workspace is open, in the same frame, with Home's glass and light: four plain
 * starting points, each saying in one sentence what it will do before anything happens, and each doing it through what
 * the app already has. Talk to an agent opens New agent for a tool detection found (the person writes the first message
 * and presses Start there); a project is opened in its Projects page or added with the New project dialog; the notes are
 * opened in Memory or set up in Vault settings; a starter project is made by /api/starters (StarterProject.tsx).
 *
 * Opening a tool here is a layout action: the workspace shown last comes back, or one is made. Nothing on this screen
 * sends, starts, grants or retargets anything; Create in a starter's dialog makes a project and a team and sends nothing.
 *
 * Above them, the setup guide's band (addition B, client/src/guide/SetupGuide.tsx): the main way in, a conversation with one
 * agent the newcomer starts himself. The four cards stay as they are for anyone who would sooner click.
 */

/** The row into Image and video (2026-11-23): Creative Studio, the mode a newcomer starts in. */
export const STUDIO_PARAMS = { mediaMode: 'studio' } as const;
export const MAKE_PICTURE_HINT = 'Opens Creative Studio in Image and video. Nothing happens until you click its button there.';

const STARTER_ICON: Record<StarterId, typeof Globe> ={ 'web-app': Globe, research: Search, writing: FileText, 'existing-code': Wrench };
const SIGNED: Record<RuntimeChoice['signedIn'], string> = { yes: 'signed in', no: 'not signed in', unknown: 'sign-in unknown', 'not-needed': 'no sign-in needed' };

/**
 * After a starter is made (2026-11-10, the review: "land them somewhere lighter"): a workspace bound to the new team that
 * holds only the team conversation, its first message waiting as a draft. The agent strip above shows the teammates; the
 * full team layout stays one click away (the Team panel's "Team layout"). A layout action: nothing is sent.
 */
export async function landOnTeam(r: StarterResult): Promise<void> {
  if (!r.team) return;
  const made = await dock.createFromTemplate('empty', r.team.name, r.project.id, { teamId: r.team.id });
  if (!made) return;
  for (let i = 0; i < 40 && !dock.api; i++) await new Promise((res) => setTimeout(res, 25));
  if (r.team.roomId) dock.open('shared-conversation', { roomId: r.team.roomId });
}

export function StartHere({ onOpenSetup }: { onOpenSetup: (step?: 'tools') => void }) {
  const stage = useRef<HTMLDivElement>(null);
  useGlassPointer(stage);
  useHomeLive(stage);
  const { detection, error: detectionError, checking, checkAgain } = useRuntimeDetection(true);
  // a tool of a module that is off is not offered, nor given a role in a starter (upgrade plan 5.2: Local models)
  const { allChoices, choices, localModel } = useNewcomerChoices(detection);
  const [pick, setPick] = useState<RuntimeKey>();
  const chosen = choices.find((c) => c.key === pick) ?? choices[0];
  const [status, setStatus] = useState<SetupStatus>();
  const [info, setInfo] = useState<{ starters: readonly Starter[]; folderRoot: string }>();
  const [starter, setStarter] = useState<Starter>();
  const [notes, setNotes] = useState(false);
  const projects = useLiveProjects();
  const workspaces = useWorkspaces((s) => s.workspaces);
  const toast = useApp((s) => s.toast);
  useEffect(() => {
    let live = true;
    void setupApi.status().then((s) => live && setStatus(s), () => undefined);
    void startersApi.info().then((i) => live && setInfo(i), () => undefined);
    return () => { live = false; };
  }, []);

  const talk = async (c: RuntimeChoice) => {
    if (!(await intoWorkspace())) return;
    // a New agent form already set to this tool comes forward; otherwise one opens set to it (its runtime is read as it opens)
    const same = Object.values(useWorkspaces.getState().active()?.panels ?? {}).find((r) => r.type === 'new-managed' && r.params.provider === c.backend && (!c.localRuntime || r.params.localRuntime === c.localRuntime) && (!c.localModel || r.params.localModel === c.localModel && r.params.localEndpoint === c.localEndpoint));
    if (same) dock.focus(same.id);
    else dock.open('new-managed', { provider: c.backend, ...(c.localRuntime ? { localRuntime: c.localRuntime } : {}), ...(c.localModel ? { localModel: c.localModel, localEndpoint: c.localEndpoint } : {}) }, { another: true });
  };
  const openProject = async (id: string) => { if (await intoWorkspace(id)) dock.open('projects', { projectId: id }); };
  const openNotes = async () => { if (await intoWorkspace()) dock.open('memory', {}); };
  // The Terminal panel starts blank PowerShell only after the person presses Start; it never launches Claude Code.
  const openNativeClaudeTerminal = async () => { if (await intoWorkspace()) dock.open('terminal', {}, { another: true }); };
  // cockpit plan C7: the Local models panel on the walk (a layout action: the walk itself starts nothing)
  const openLocalSetup = async () => { if (await intoWorkspace()) dock.open('local-models', { localTab: 'setup' }); };
  // 2026-11-23: Image and video on Creative Studio (a layout action: the Studio starts nothing until Create or its card's button)
  const openStudio = async () => { if (await intoWorkspace()) dock.open('local-media', STUDIO_PARAMS); };
  const made = (r: StarterResult) => {
    setStarter(undefined);
    void useApp.getState().load();
    agentsQuery.refresh();
    toast(r.message, 'ok');
    if (r.team) void landOnTeam(r);
    else void openProject(r.project.id);
  };
  const recent = useMemo(() => [...workspaces].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4), [workspaces]);

  return (
    <div className="hm-stage sh-stage" ref={stage}>
      <HomeLight />
      <div className="sh" aria-label="Start here">
        <header className="sh-head">
          <div className="sh-head-text">
            <span className="sh-label">Start here</span>
            <h1>What would you like to do first?</h1>
            <p>Pick one to get started. Nothing goes to an agent until you write to it.</p>
          </div>
          <button className="hm-ghost sh-all" onClick={() => setBeginner(false)} title="Show every tool and the full Home. Switch back with “Fewer tools” or in Settings.">
            <LayoutGrid size={14} aria-hidden /> Show all tools
          </button>
        </header>

        {recent.length ? (
          <nav className="sh-back" aria-label="Pick up where you left off">
            <span className="sh-back-label">Pick up where you left off</span>
            {recent.map((w) => {
              const Icon = workspaceIcon(w.icon);
              return (
                <button key={w.id} className="sh-chip" onClick={() => void dock.switchTo(w.id)} title={`Back to ${w.name}`}>
                  <Icon size={13} aria-hidden /> <b>{w.name}</b>
                </button>
              );
            })}
          </nav>
        ) : null}

        {status?.gitAvailable === false ? <GitSetup onFound={() => void setupApi.status().then(setStatus, () => undefined)} /> : null}
        <GuideBand onLocalSetup={moduleOn('local-models') && !localModel ? openLocalSetup : undefined} choices={choices} detection={detection} detectionError={detectionError} checking={checking} checkAgain={checkAgain} starters={info?.starters ?? []} folderRoot={info?.folderRoot ?? ''} picked={chosen?.key} onTeam={(r) => void landOnTeam(r)} onProject={(id) => void openProject(id)} canOpenNativeTerminal={projects.some((p) => !!p.rootPath)} onOpenNativeTerminal={() => void openNativeClaudeTerminal()} />

        <div className="sh-grid">
          {/* 1. talk to an agent found on this PC */}
          <section className="sh-card hm-glass sh-talk" aria-label="Talk to an agent">
            <CardHead icon={<Bot size={17} />} title="Talk to an agent" />
            <div className="sh-orb-stage">
              <span className={`sh-orb-halo${chosen ? '' : ' off'}`} aria-hidden />
              {chosen ? <AgentOrb slot={runtimeSlot(chosen.key)} tone="busy" size={132} /> : <span className="sh-orb-empty" style={{ width: 96, height: 96 }} aria-hidden />}
              <div className="sh-orb-name">
                {chosen ? <><b>{chosen.localModel ? chosen.label : RUNTIME_SHORT[chosen.key]}</b><span>{chosen.label} · {SIGNED[chosen.signedIn]}</span></> : detection || detectionError ? <><b>No AI tool found yet</b><span>{detectionError ? `Couldn’t check for AI tools: ${detectionError}` : 'Claude Code, Codex, Gemini, Grok, OpenCode or a running local model'}</span></> : <><b>Looking…</b><span>for AI tools on this PC</span></>}
              </div>
            </div>
            {choices.length > 1 ? (
              <div className="sh-choices" role="radiogroup" aria-label="Which agent" style={{ gridTemplateColumns: `repeat(${chipColumns(choices.length)}, minmax(0, 1fr))` }}>
                {choices.map((c) => (
                  <button key={c.key} role="radio" aria-checked={c.key === chosen?.key} className={`sh-choice${c.key === chosen?.key ? ' on' : ''}`} onClick={() => setPick(c.key)} title={`${c.label} · ${SIGNED[c.signedIn]}`}>
                    <AgentOrb slot={runtimeSlot(c.key)} tone="idle" size={20} />
                    <span>{c.localModel ? c.label : RUNTIME_SHORT[c.key]}</span>
                    {c.signedIn === 'no' ? <i className="sh-choice-signal" aria-label="not signed in" /> : null}
                  </button>
                ))}
              </div>
            ) : null}
            <Says text={detection || detectionError ? talkSays(chosen) : 'Looking for AI tools on this PC…'} />
            {moduleOn('local-models') && !localModel ? <button type="button" className="hm-ghost" onClick={() => void openLocalSetup()}>Set up your own local model</button> : null}
            {chosen?.signedIn === 'no' && chosen.signInCommand ? <p className="sh-note sh-signal">{chosen.localModel ? chosen.label : RUNTIME_SHORT[chosen.key]} isn’t signed in. Run <code>{chosen.signInCommand}</code> in a terminal first. It opens a sign-in page.</p> : null}
            <div className="sh-acts">
              {chosen ? (
                <button className="hm-go" onClick={() => void talk(chosen)}>Talk to {chosen.localModel ? chosen.label : RUNTIME_SHORT[chosen.key]} <ArrowRight size={14} aria-hidden /></button>
              ) : detection || detectionError ? (
                <>
                  <button className="hm-go" onClick={() => onOpenSetup('tools')}>Show me how</button>
                  <button className="hm-ghost" onClick={checkAgain} disabled={checking}><RefreshCw size={13} className={checking ? 'spin' : undefined} aria-hidden /> {checking ? 'Checking…' : 'Check again'}</button>
                </>
              ) : null}
            </div>
          </section>

          {/* 2. a starter project */}
          <section className="sh-card hm-glass sh-starters" aria-label="Start from a starter project">
            <CardHead icon={<Rocket size={17} />} title="Start from a starter project" />
            <Says text={choices.length ? 'Choose what you want to make. You’ll see the new folder and project before they’re created. If one of your AI tools can run agents here, you can add a small team too.' : 'Choose what you want to make. You’ll see the new folder and project before they’re created. No AI tool was found on this PC, so there’s no team yet.'} />
            <ul className="sh-list" role="list">
              {(info?.starters ?? []).map((s) => {
                const Icon = STARTER_ICON[s.id];
                return (
                  <li key={s.id}>
                    <button className="sh-row" onClick={() => setStarter(s)} title={`${s.what} Nothing is made until you click Create.`}>
                      <span className="sh-row-icon"><Icon size={15} aria-hidden /></span>
                      <span className="sh-row-text"><b>{s.name}</b><span>{s.what}</span></span>
                      <ArrowRight size={14} className="sh-row-go" aria-hidden />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* 3. a project */}
          <section className="sh-card hm-glass sh-projects" aria-label="Open or add a project">
            <CardHead icon={<FolderKanban size={17} />} title={projects.length ? 'Open a project' : 'Add a project'} />
            <Says text={projects.length ? 'See how a project is going, its agents and its files.' : 'Choose a folder on this PC for your agents to work in. Their conversations are kept together under it. Nothing in the folder changes.'} />
            {projects.length ? (
              <ul className="sh-list" role="list">
                {projects.slice(0, 4).map((p) => (
                  <li key={p.id}>
                    <button className="sh-row" onClick={() => void openProject(p.id)} title={`Open ${p.name}${p.rootPath ? `\n${p.rootPath}` : ''}`}>
                      <span className="sh-row-icon"><FolderOpen size={15} aria-hidden /></span>
                      <span className="sh-row-text"><b>{p.name}</b><span className="mono">{p.rootPath ?? 'no folder'}</span></span>
                      <ArrowRight size={14} className="sh-row-go" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="sh-acts">
              <button className={projects.length ? 'hm-ghost' : 'hm-go'} onClick={() => useApp.getState().setModal({ kind: 'new-project' })}><Plus size={14} aria-hidden /> {projects.length ? 'Add another' : 'Add a project'}</button>
            </div>
          </section>

          {/* 4. your notes */}
          <section className="sh-card hm-glass sh-notes" aria-label="Your notes">
            <CardHead icon={<BookOpen size={17} />} title="Your notes" />
            {!status ? <Says text="Looking for your notes…" /> : status.vault.available && status.vault.path ? (
              <>
                <Says text="Read and search your notes in Memory." />
                <p className="sh-path mono" title={status.vault.path}>{status.vault.path}</p>
                <div className="sh-acts"><button className="hm-go" onClick={() => void openNotes()}>Open my notes <ArrowRight size={14} aria-hidden /></button></div>
              </>
            ) : status.vault.saved ? (
              <>
                <Says text="Your notes folder is saved. Close and reopen Lattice Aspect to see your notes." />
                <p className="sh-path mono" title={status.vault.saved}>{status.vault.saved}</p>
                <div className="sh-acts"><button className="hm-ghost" onClick={() => setNotes(true)}>Notes settings</button></div>
              </>
            ) : (
              <>
                <Says text="Keep plain text notes that you and your agents can read. Use a folder you already have, or start one in an empty folder." />
                <div className="sh-acts"><button className="hm-go" onClick={() => setNotes(true)}>Set up my notes</button></div>
              </>
            )}
          </section>
        </div>

        {/* 5. on this PC: a model (cockpit plan C7: Local models on the walk) and a picture or a video (2026-11-23: Image and
            video's Creative Studio, which shows its find-or-install card while no ComfyUI is known); each only while its
            module is on, side by side where there is room */}
        {moduleOn('local-models') || moduleOn('local-media') ? (
          <div className="sh-extra" aria-label="On this PC">
            {moduleOn('local-models') ? (
              <button className="sh-row" onClick={() => void openLocalSetup()} title="Opens Set up a local model in Local models. Nothing happens until you click its button there.">
                <span className="sh-row-icon"><Cpu size={15} aria-hidden /></span>
                <span className="sh-row-text"><b>Run a model on this PC</b><span>Step by step: check this PC, pick an engine and a model that fits, start a server, then talk to it as a Local agent. Each step tells you what it will do and waits for your click.</span></span>
                <ArrowRight size={14} className="sh-row-go" aria-hidden />
              </button>
            ) : null}
            {moduleOn('local-media') ? (
              <button className="sh-row" onClick={() => void openStudio()} title={MAKE_PICTURE_HINT}>
                <span className="sh-row-icon"><Clapperboard size={15} aria-hidden /></span>
                <span className="sh-row-text"><b>Make a picture or a video</b><span>Describe what you want, pick a model and create it in Creative Studio. It uses ComfyUI. If that isn’t on this PC yet, it finds it or offers to install it. Nothing happens until you click its button.</span></span>
                <ArrowRight size={14} className="sh-row-go" aria-hidden />
              </button>
            ) : null}
          </div>
        ) : null}

        <p className="sh-foot">You’re seeing fewer tools for now. More appear as you use them. Turn this off in Settings › Getting started.</p>
      </div>
      {starter && info ? <StarterDialog starter={starter} folderRoot={info.folderRoot} choices={allChoices} onClose={() => setStarter(undefined)} onMade={made} /> : null}
      {notes ? <VaultSettings onClose={() => { setNotes(false); void setupApi.status().then(setStatus, () => undefined); }} /> : null}
    </div>
  );
}

function CardHead({ icon, title }: { icon: React.ReactNode; title: string }) {
  return (
    <div className="sh-card-head">
      <span className="sh-tile" aria-hidden>{icon}</span>
      <h2>{title}</h2>
    </div>
  );
}

/** The sentence under each starting point. */
function Says({ text }: { text: string }) {
  return <p className="sh-says">{text}</p>;
}
