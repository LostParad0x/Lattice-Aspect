import { useCallback, useEffect, useState } from 'react';
import { agentDefaultsOf, type AgentDefaults } from '@shared/access';
import { WHOLE_VAULT_FOR_AGENTS, describeGrant, givesAgentsWholeVault, type GrantInput, type GrantView } from '@shared/trust';
import { useApp } from '../store';
import { reloadAgentUpdates } from '../agents/updates';
import { wsApi } from '../workspaces/api';
import { trustApi, type TrustStatusView } from './api';
import { SetGroup, SetLabel, SetNote, SetRow } from '../workspaces/settings/rows';

/**
 * Settings, "Your agents" (2026-11-10; the owner: "don't hold the notes back from personal agents, and I need them to run
 * Network on... Most every Agent I run needs access to all of their tools, the internet, the vault").
 *
 * Two standing choices, both the owner's, both off on a new installation:
 *  - Notes your agents can read: the default scope (the essentials and each agent's own project), or the whole vault.
 *    The whole vault is one grant for every agent the app runs (docs/TRUST-MODEL.md, the agents level), read back as a
 *    sentence before it is given, shown and withdrawn like any other grant. Choosing the default again withdraws it.
 *  - New agents start with: what a new agent's form proposes for its files, its network and (the owner, 2026-11-10) its approvals
 *    (shared/access.ts startingPermissions). The form still shows every choice; an agent that exists is never changed by
 *    this, and a new installation starts with none of them set.
 * Then the assistants that reach Agentic OS through its MCP gateway (Aura, Nova): each reads nothing from the vault
 * until the owner says so here (upgrade plan 2.3b). The choice is a grant to that one assistant, to read and search the
 * essentials or the whole vault; it is off the PC, so the grant always says it holds with the network on. Its key must
 * also carry the vault tools, which Connections gives.
 * Under them, every other grant in force, each as its sentence, with Withdraw. Nothing here starts, sends or changes an
 * agent.
 */
export type VaultReach = 'default' | 'whole' | 'custom';

/** What the standing choice is now, from the grants as listed: the whole vault, another grant for every agent, or neither. */
export function reachOf(grants: readonly GrantView[]): { reach: VaultReach; standing: GrantView[]; others: GrantView[] } {
  const live = grants.filter((g) => g.state === 'live');
  const standing = live.filter((g) => g.subject.level === 'agents'), others = live.filter((g) => g.subject.level !== 'agents');
  return { reach: standing.some(givesAgentsWholeVault) ? 'whole' : standing.length ? 'custom' : 'default', standing, others };
}

export const WHOLE_VAULT_SENTENCE = describeGrant({ ...WHOLE_VAULT_FOR_AGENTS, network: true });

/** An assistant that reaches Agentic OS through its gateway, as the section lists it. */
export interface AssistantRow { id: string; name: string; /** Whether its key carries the vault tools; undefined when the gateway has not said. */ tools?: boolean }
export type AssistantReach = 'none' | 'essentials' | 'whole' | 'custom';
const reads = (g: GrantView) => g.actions.includes('read') && g.actions.includes('search');
const heldBy = (g: GrantView): string | undefined => (g.state === 'live' && g.subject.level === 'agent' && g.subject.holder.kind === 'external' ? g.subject.holder.id : undefined);
/** One assistant's live grants (given to it by name, not through one tool), and what they come to. */
export function assistantReach(grants: readonly GrantView[], id: string): { reach: AssistantReach; held: GrantView[] } {
  const held = grants.filter((g) => heldBy(g) === id);
  const whole = held.some((g) => reads(g) && g.scopes.some((x) => x.area === 'all'));
  const essentials = held.length === 1 && reads(held[0]!) && held[0]!.scopes.length === 1 && held[0]!.scopes[0]!.area === 'essentials' && !held[0]!.scopes[0]!.part;
  return { reach: whole ? 'whole' : essentials ? 'essentials' : held.length ? 'custom' : 'none', held };
}
/** The grant each choice gives: read and search only, and it holds with the network on, as an assistant always is. */
export const assistantGrant = (id: string, reach: 'essentials' | 'whole'): GrantInput => ({ subject: { level: 'agent', holder: { kind: 'external', id } }, scopes: [reach === 'whole' ? { area: 'all' } : { area: 'essentials' }], actions: ['read', 'search'], network: true });

export function AgentAccessSettings() {
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const savePrefs = useApp((s) => s.savePrefs);
  const defaults = agentDefaultsOf(useApp((s) => s.ws?.preferences.agentDefaults)) ?? {};
  const [status, setStatus] = useState<TrustStatusView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [assistants, setAssistants] = useState<AssistantRow[]>([]);

  const load = useCallback(async () => {
    try { setStatus(await trustApi.status()); setError(''); }
    catch (e) { setError((e as Error).message); }
    // the gateway's assistants, as Connections lists them; without that list the section still shows any grant one holds
    try { setAssistants((await wsApi.connections()).rows.filter((r) => r.assistant && !r.assistant.revoked).map((r) => ({ id: r.assistant!.clientId, name: r.manifest.name || r.assistant!.clientId, ...(r.assistant!.scopes ? { tools: r.assistant!.scopes.includes('vault_search') && r.assistant!.scopes.includes('vault_read') } : {}) }))); }
    catch { /* Connections is a module that can be off */ }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await work(); toast(done, 'ok'); }
    catch (e) { toast((e as Error).message, 'danger'); }
    finally { setBusy(false); await load(); }
  };

  const { reach, standing } = reachOf(status?.grants ?? []);
  const chooseWhole = async () => {
    if (reach === 'whole') return;
    if (!(await ask({ title: 'Let your agents read all your notes?', confirmLabel: 'Allow all your notes', message: `${WHOLE_VAULT_SENTENCE} That covers every agent the app runs now and every one you start later, until you choose the default again. An agent that can reach the network can pass on what it reads. An agent you set to Trusted, in a role that edits, then changes your notes directly with its own tools, and each change made during its reply is listed in Memory > Review with an Undo. Any other agent, including one that only reviews, suggests a change and the app makes it. Every read through the app’s tools, and every change an agent’s own tools reported, is recorded.` })).ok) return;
    await act(() => trustApi.give(WHOLE_VAULT_FOR_AGENTS), 'Your agents can read all your notes.');
  };
  const chooseDefault = async () => {
    if (reach === 'default') return;
    await act(async () => { for (const g of standing) await trustApi.withdraw(g.id); }, 'Your agents are back to the essentials and their own project.');
  };
  const withdraw = async (g: GrantView) => {
    if (!(await ask({ title: 'Withdraw this grant?', message: `${g.summary} It ends at once.`, confirmLabel: 'Withdraw', danger: true })).ok) return;
    await act(() => trustApi.withdraw(g.id), 'Withdrawn.');
  };
  const setDefault = (patch: StartPatch) => void savePrefs({ agentDefaults: patch });
  const chooseAssistant = async (a: AssistantRow, to: 'none' | 'essentials' | 'whole') => {
    const { reach: now, held } = assistantReach(status?.grants ?? [], a.id);
    if (now === to) return;
    const what = to === 'whole' ? 'all your notes' : 'the essentials';
    if (to === 'none') return act(async () => { for (const g of held) await trustApi.withdraw(g.id); }, `${a.name} reads none of your notes.`);
    const next = assistantGrant(a.id, to);
    if (!(await ask({ title: `Let ${a.name} read ${what}?`, confirmLabel: to === 'whole' ? 'Allow all your notes' : 'Allow the essentials', message: `${describeGrant({ ...next, network: true })} ${a.name} isn’t on this PC, so what it reads leaves this PC. It can’t write to your notes. Every read is recorded, and you can take this back here at any time.` })).ok) return;
    // what it held is withdrawn first, so it never holds more than the new choice
    return act(async () => { for (const g of held) await trustApi.withdraw(g.id); await trustApi.give(next); }, `${a.name} can read ${what}.`);
  };

  // Start agents before you send (package C): on unless he turned it off; the service reads the same setting
  const warmStart = useApp((s) => s.ws?.preferences.warmStart) !== false;
  const toolUpdates = useApp((s) => s.ws?.preferences.toolUpdates) !== false;
  return <AgentAccessView status={status} error={error} busy={busy} defaults={defaults} assistants={assistants} onWhole={() => void chooseWhole()} onDefault={() => void chooseDefault()} onWithdraw={(g) => void withdraw(g)} onStart={setDefault} onAssistant={(a, to) => void chooseAssistant(a, to)} warmStart={warmStart} onWarm={(on) => void savePrefs({ warmStart: on })} toolUpdates={toolUpdates} onToolUpdates={(on) => void savePrefs({ toolUpdates: on }).then(reloadAgentUpdates)} />;
}

/** One change to the starting point: a choice set, or 'runtime' to leave it as each runtime starts. connections (4b.5):
 * 'all' starts a new agent with every connection, read and act; 'runtime' with every connection off until chosen. */
export interface StartPatch { access?: 'runtime' | 'standard'; network?: 'runtime' | 'on'; approvals?: 'runtime' | 'trusted'; connections?: 'runtime' | 'all' }

export interface AgentAccessViewProps {
  status?: TrustStatusView;
  error?: string;
  busy?: boolean;
  defaults: AgentDefaults;
  onWhole: () => void;
  onDefault: () => void;
  onWithdraw: (g: GrantView) => void;
  onStart: (patch: StartPatch) => void;
  assistants?: AssistantRow[];
  onAssistant?: (a: AssistantRow, to: 'none' | 'essentials' | 'whole') => void;
  /** Start agents before you send (package C): absent is on, as the setting itself is. */
  warmStart?: boolean;
  onWarm?: (on: boolean) => void;
  /** Check for updates of your AI tools (2026-12-23): absent is on. */
  toolUpdates?: boolean;
  onToolUpdates?: (on: boolean) => void;
}

/** The section as drawn, from what is in force. It holds no state and calls nothing by itself. */
export function AgentAccessView({ status, error, busy, defaults, onWhole, onDefault, onWithdraw, onStart, assistants = [], onAssistant, warmStart = true, onWarm, toolUpdates = true, onToolUpdates }: AgentAccessViewProps) {
  const all = status?.grants ?? [], { reach, standing } = reachOf(all);
  // an assistant that holds a grant is listed even when Connections did not name it
  const known = new Set(assistants.map((a) => a.id));
  const rows: AssistantRow[] = [...assistants, ...[...new Set(all.map(heldBy).filter((id): id is string => !!id && !known.has(id)))].map((id) => ({ id, name: id }))];
  const choice = new Map(rows.map((a) => [a.id, assistantReach(all, a.id).reach] as const));
  // a grant that is exactly one of an assistant's choices is shown by that choice, not again in the list below
  const others = reachOf(all).others.filter((g) => { const id = heldBy(g); return !id || choice.get(id) === 'custom'; });
  const setDefault = onStart, chooseWhole = onWhole, chooseDefault = onDefault, withdraw = onWithdraw;
  const locked = !!busy || !status || !!status.unavailable;
  // Settings › Agents and access (2026-11-12): the page's lead says what this is and that nothing here starts, messages or
  // changes an agent; each row says its one line, and the long sentences that were under each choice are its detail
  return (
    <>
      {error ? <SetNote tone="err">{error}</SetNote> : null}
      {status?.unavailable ? <div className="sw-banner warn">{status.unavailable}</div> : null}
      {status?.unsaved ? <div className="sw-banner warn">{status.unsaved}</div> : null}

      <SetLabel>Your agents</SetLabel>
      <SetGroup>
        <SetRow id="agent-notes" name="Notes your agents can read" hint={reachHint(reach, status)} detail={status ? reachLine(reach, status, standing) : undefined}>
          <div className="seg" role="group" aria-label="Notes your agents can read">
            <button aria-pressed={reach === 'default'} disabled={locked} onClick={() => void chooseDefault()} title="Each agent reads the essentials and the notes of its own project. Anything more needs a grant from you.">
              Essentials and their project
            </button>
            <button aria-pressed={reach === 'whole'} disabled={locked} onClick={() => void chooseWhole()} title="Every agent the app runs can read, search and suggest changes to all of it, even with the network on.">
              All your notes
            </button>
          </div>
        </SetRow>
      </SetGroup>

      {rows.length ? (
        <>
          <SetLabel setting="assistants">Your assistants</SetLabel>
          <SetNote>Assistants reach Lattice Aspect through its MCP server and aren’t on this PC. Each reads nothing from your notes unless you choose it here.</SetNote>
          <SetGroup label="Notes your assistants can read">
            {rows.map((a) => {
              const now = choice.get(a.id);
              return (
                <SetRow
                  key={a.id}
                  name={a.name}
                  hint={now === 'custom' ? 'It already has another permission, listed below. Choosing one here replaces it.' : now === 'whole' ? 'Reads and searches all your notes.' : now === 'essentials' ? 'Reads and searches the essentials.' : 'Reads nothing from your notes.'}
                  extra={now !== 'none' && a.tools === false ? <SetNote tone="warn">Its key doesn’t include the notes tools yet, so it still can’t read. Add “Read your notes” to it in Connections.</SetNote> : undefined}
                >
                  <div className="seg" role="group" aria-label={`Notes ${a.name} can read`}>
                    {(['none', 'essentials', 'whole'] as const).map((to) => (
                      <button key={to} aria-pressed={now === to} disabled={locked || !onAssistant} onClick={() => onAssistant?.(a, to)}>
                        {to === 'none' ? 'Nothing' : to === 'essentials' ? 'Essentials' : 'All your notes'}
                      </button>
                    ))}
                  </div>
                </SetRow>
              );
            })}
          </SetGroup>
        </>
      ) : null}

      <SetLabel>New agents start with</SetLabel>
      <SetGroup>
        <SetRow id="agent-files" name="A new agent’s files" hint="What a new agent’s form suggests for its files. Agents you already have don’t change." detail={startLine(defaults)}>
          <div className="seg" role="group" aria-label="A new agent's files">
            <button aria-pressed={!defaults.access} onClick={() => setDefault({ access: 'runtime' })} title="As each AI tool starts: Claude and Gemini kept to the project folder, the others as they run.">
              As its AI tool starts
            </button>
            <button aria-pressed={defaults.access === 'standard'} onClick={() => setDefault({ access: 'standard' })} title="Standard Local wherever an AI tool offers it: its own tools on this PC, not kept to the project folder.">
              Standard Local
            </button>
          </div>
        </SetRow>
        <SetRow id="agent-network" name="A new agent’s network" hint="What a new agent’s form suggests for its network. Most AI tools start with it off.">
          <div className="seg" role="group" aria-label="A new agent's network">
            <button aria-pressed={!defaults.network} onClick={() => setDefault({ network: 'runtime' })} title="As each AI tool starts, off for most.">
              As its AI tool starts
            </button>
            <button aria-pressed={defaults.network === 'on'} onClick={() => setDefault({ network: 'on' })} title="On wherever the AI tool offers it in the mode it starts in.">
              Network on
            </button>
          </div>
        </SetRow>
        <SetRow id="agent-approvals" name="A new agent’s approvals" hint={defaults.approvals === 'trusted' ? 'A new agent’s form starts on Trusted wherever its AI tool offers it for the agent’s role.' : 'Each AI tool asks as it normally does. You set Trusted for each agent in its form.'} detail={approvalsLine(defaults)}>
          <div className="seg" role="group" aria-label="A new agent's approvals">
            <button aria-pressed={!defaults.approvals} onClick={() => setDefault({ approvals: 'runtime' })} title="Each AI tool asks as it normally does. Set Trusted for each agent in its form.">
              As its AI tool starts
            </button>
            <button aria-pressed={defaults.approvals === 'trusted'} onClick={() => setDefault({ approvals: 'trusted' })} title="Trusted wherever the AI tool offers it for the agent's role: its edits and commands run without asking you.">
              Trusted
            </button>
          </div>
        </SetRow>
        <SetRow id="agent-connections" name="A new agent’s connections" hint={defaults.connections === 'all' ? 'Every MCP server, read and act, and Your skills, wherever its AI tool can use them.' : 'Every MCP server and Your skills off until you choose them in its form.'} detail={connectionsLine(defaults)}>
          <div className="seg" role="group" aria-label="A new agent's connections">
            <button aria-pressed={!defaults.connections} onClick={() => setDefault({ connections: 'runtime' })} title="Every MCP server and Your skills off until you choose them in the agent's form.">
              Off until chosen
            </button>
            <button aria-pressed={defaults.connections === 'all'} onClick={() => setDefault({ connections: 'all' })} title="Every MCP server set up in its AI tool, read and act (including ones you add later), and Your skills, wherever its AI tool can use them.">
              Every connection, read and act
            </button>
          </div>
        </SetRow>
      </SetGroup>

      {/* Start agents before you send (package C, 2026-11-13): what it does and what it costs, in one line */}
      <SetLabel>Sending</SetLabel>
      <SetGroup>
        <SetRow id="agent-warm" name="Start agents before you send" hint={warmStart ? 'While you type to an agent, its AI tool starts, so your message goes in straight away. One program per conversation you’re typing in, two at most, each closed after three idle minutes. Starting one doesn’t use the model.' : 'Each agent’s AI tool starts when you send.'}>
          <div className="seg" role="group" aria-label="Start agents before you send">
            <button aria-pressed={warmStart} onClick={() => onWarm?.(true)} title="While you type in a conversation, its AI tool starts and waits for your message. Grok still starts when you send.">
              On
            </button>
            <button aria-pressed={!warmStart} onClick={() => onWarm?.(false)} title="Nothing starts until you click Send.">
              Off
            </button>
          </div>
        </SetRow>
      </SetGroup>

      <SetLabel>Updates</SetLabel>
      <SetGroup>
        <SetRow id="tool-updates" name="Check for updates of your AI tools" hint={toolUpdates ? 'Home and your agents’ chats say when a newer version of an AI tool on this PC is out. They’re checked at most every six hours, and nothing about you is sent.' : 'Nothing is checked by itself. Check again, under AI tools, still looks.'}>
          <div className="seg" role="group" aria-label="Check for updates of your AI tools">
            <button aria-pressed={toolUpdates} onClick={() => onToolUpdates?.(true)}>
              On
            </button>
            <button aria-pressed={!toolUpdates} onClick={() => onToolUpdates?.(false)}>
              Off
            </button>
          </div>
        </SetRow>
      </SetGroup>

      {others.length ? (
        <>
          <SetLabel>Other permissions you gave</SetLabel>
          <SetGroup label="Other permissions you gave">
            {others.map((g) => (
              <SetRow key={g.id} className="set-sentence" name={g.summary} hint={g.note}>
                <button className="btn sm ghost" disabled={locked} onClick={() => void withdraw(g)}>Withdraw</button>
              </SetRow>
            ))}
          </SetGroup>
        </>
      ) : null}
    </>
  );
}

/** The one line beside the choice: what is in force, in a few words (reachLine, its detail, says it in full). */
function reachHint(reach: VaultReach, status: TrustStatusView | undefined): string {
  if (!status) return 'Checking…';
  if (reach === 'whole') return 'Active: all your notes, for every agent the app runs.';
  if (reach === 'custom') return 'Active: a permission you gave every agent.';
  return 'Active: the essentials and each agent’s own project.';
}

function reachLine(reach: VaultReach, status: TrustStatusView | undefined, standing: GrantView[]): string {
  if (!status) return 'Checking…';
  if (reach === 'whole') return 'Active: every agent the app runs can read, search and suggest changes to all your notes, even with the network on. An agent set to Trusted (in Standard Local in any role, because that gives every tool, or in Project Restricted in a role that edits) changes notes directly, and each change made during its reply is listed in Memory > Review with an Undo. Reads through the app’s tools, and changes an agent’s own tools reported, are recorded.';
  if (reach === 'custom') return `Active for every agent: ${standing.map((g) => g.summary).join(' ')} Choosing the default withdraws it.`;
  return 'Active: an agent reads and searches the essentials and its own project’s notes. Anything more needs your permission. This decides what the app gives an agent and whether its file tools can open your notes folder. It doesn’t stop a command that an agent without limits runs on this PC.';
}

function startLine(d: AgentDefaults): string {
  if (!d.access && !d.network) return 'A new agent’s files and network start as its AI tool does. You can still change every choice in the form.';
  const files = d.access === 'standard' ? 'Standard Local where its AI tool offers it' : 'its AI tool’s own file setting';
  const net = d.network === 'on' ? 'the network on where its AI tool offers it' : 'its AI tool’s own network setting';
  return `A new agent’s form starts with ${files} and ${net}. You can still change every choice in the form, and agents you already have don’t change.`;
}

/** What the connections choice means for a new agent (upgrade plan 4b.5), and what it never does. */
export function connectionsLine(d: AgentDefaults): string {
  return d.connections === 'all'
    ? 'A new agent’s form starts with every MCP server set up in its AI tool, read and act, including servers you add later (“Every server”), and with Your skills on, wherever its AI tool can use them (Claude, Codex, and Gemini in Standard Local. Grok and the local models get no MCP server). They run as you, outside its sandbox. You can still change each in the form, and agents you already have don’t change.'
    : 'A new agent’s form starts with every MCP server and Your skills off. In its form you set each MCP server to off, read, or read and act, and turn Your skills on or off. Agents you already have keep what they have.';
}

/** What the approvals choice means, and what stays closed whatever it is, as enforced (review of 2026-11-10: only the
 * edits Agentic OS checks are refused in the protected folders; a command, and what Gemini approves itself
 * under Trusted, are not seen by it). The vault (the owner, 2026-11-10): a Trusted agent you let change your notes changes
 * them directly, each change listed in Memory > Review with an Undo; any other agent proposes. */
export function approvalsLine(d: AgentDefaults): string {
  const start = d.approvals === 'trusted'
    ? 'A new agent’s form starts on Trusted wherever its AI tool offers it for the agent’s role: its edits and commands run without asking you. You can still change it in each form, and agents you already have are not changed.'
    : 'A new agent asks as its AI tool normally does. You set Trusted for each agent in its form.';
  return `${start} Whatever this is set to, the app refuses every edit it checks in its protected folders (Claude’s, Grok’s, Hermes’ and Strata’s file edits, and Codex in Within scope). In your notes folder, an agent set to Trusted (in Standard Local in any role, because Trusted gives every tool there, or in Project Restricted in a role that edits) that you let change your notes (all your notes, above) changes notes directly, never .obsidian, .git, .trash or files that aren’t notes. Each change made during its reply is listed in Memory > Review with an Undo. Any other agent, including a Review agent that isn’t Trusted, suggests a change. The app can’t check a command an agent runs as you, what Gemini allows itself under Trusted, or anything a Trusted Codex does (full access, with no sandbox), so it can’t keep those out.`;
}
