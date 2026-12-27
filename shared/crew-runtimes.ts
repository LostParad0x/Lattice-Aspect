import type { Backend, ManagedConfig } from './unified.js';
import type { AccessAvailability, AccessMode, AccessSummary, Approvals, NetworkMode, PermissionOptions } from './access.js';

/** Grok runs in Standard Local on Windows. The historical Cursor identifier remains readable in saved configurations. */
export type CrewRuntime = 'grok' | 'cursor';
export const CREW_RUNTIMES: readonly CrewRuntime[] = ['grok'];
/** Every runtime the New agent panel offers, in its toggle's order. */
export const MANAGED_RUNTIMES: readonly Backend[] = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'];
export const isCrewRuntime = (p: Backend | string): p is CrewRuntime => p === 'grok' || p === 'cursor';
/** Runtimes that run only as managed agents (no observed CLI sessions, no Terminal command, no account route); Local
 * (WP11, 2026-11-04) is one too: it runs on the Strata server through Agentic OS's own adapter. */
export const managedOnly = (p: Backend | string): p is 'antigravity' | 'opencode' | 'local' | CrewRuntime => p === 'antigravity' || p === 'opencode' || p === 'local' || isCrewRuntime(p);

/** Its runtime name and the provider label (the Grok CLI's own callsign is the owner’s to name; Polaris is Cursor's crew name). */
export const CREW_NAME: Record<CrewRuntime, string> = { grok: 'Grok', cursor: 'Cursor (removed)' };

/** What each can be asked to do (roles), as enforced. Both review and edit; both are handed Agentic OS's own tools through
 * the tool bridge (Grok since 2026-11-10, Cursor since 2026-11-20). */
export function crewConfigProblem(provider: CrewRuntime, config: Partial<ManagedConfig>): string | undefined {
  if (provider === 'cursor') return 'Cursor (removed)';
  const name = CREW_NAME[provider];
  if ((config.access ?? 'standard') !== 'standard') return `${name} can't be kept inside its folder on Windows, so it only runs in Standard Local.`;
  if (config.role && !['review', 'edit'].includes(config.role)) return `${name} can review or edit. Testing and coordinating aren't offered for it yet.`;
  // the owner's MCP servers named for it (2026-11-20; refused until then): handed, read and act, Grok's through its ACP
  // session as the tool bridge is, Cursor's in the plugin folder of the conversation's; neither can be held to reading
  if (config.mcpRead?.length) return CREW_MCP_READ[provider];
  if (config.tools?.length) return `${name} has no development tools here.`;
  if (config.domains?.length) return `${name} can't be limited to certain websites.`;
  // approved locations (2026-11-20; refused until then): Grok's requests in them are answered as inside its folder, Cursor
  // has its writable ones added to its workspace (--add-dir)
  if (config.grants?.length) return `${name} has no extra tools to turn on here.`;
  // 2026-11-10 (the owner: "each agent to be able to use what ever tool I need them to use"): Grok's web tools and both
  // approvals beyond Ask, Cursor's Trusted. What stays refused is what neither can honour.
  if (provider === 'grok' && config.network === 'ask') return GROK_NO_ASK;
  // Trusted in any role (the owner, 2026-11-10; every runtime gets what the others get), and
  // since 2026-11-12 with every tool (shared/access.ts runsTrusted): a Trusted Grok or Cursor reviewer runs as its Edit role
  // does, no plan mode and nothing refused for its role
  return undefined;
}

const GROK_NO_ASK = 'It isn\'t known whether Grok asks before web search and web fetch, so the app can\'t hold them for your approval. Choose On or Off.';
/** Why a server named for Grok or Cursor cannot be held to reading (2026-11-20): what decides each of its tool calls is the
 * runtime's own, not Agentic OS's. */
export const CREW_MCP_READ: Record<CrewRuntime, string> = {
  grok: 'Grok gets the server directly, so the app only sees a tool call when Grok asks. It can\'t refuse the tools you didn\'t mark as reading, so it can\'t limit Grok to reading. Choose Read and act or Off.',
  cursor: 'Cursor (removed)',
};
const choice = <T>(value: T, available: boolean, note: string, reason?: string) => ({ value, available, note, ...(available || !reason ? {} : { reason }) });

/** The permission editor's choices for a crew runtime (shared/access.ts permissionOptions hands these over). Grok (2026-11-10):
 * its web tools follow its network (On lifts --disable-web-search and the WebFetch and WebSearch denies), and Agentic OS
 * answers its ACP permission requests itself for Within scope and Trusted, so neither needs Grok's own always-approve. */
export function crewPermissionOptions(provider: CrewRuntime, access: AccessMode, availability?: AccessAvailability): PermissionOptions {
  const name = CREW_NAME[provider], usable = access === 'standard' && availability?.available !== false;
  const why = access !== 'standard' ? `${name} can't be kept inside its folder on Windows, so it only runs in Standard Local.` : availability?.reason;
  if (provider === 'grok') return {
    network: [
      choice<NetworkMode>('off', usable, 'Web search and web fetch are switched off and blocked. Its commands can still reach the network.', why),
      choice<NetworkMode>('ask', false, '', GROK_NO_ASK),
      choice<NetworkMode>('on', usable, 'Web search and web fetch run without asking, to any website. Nothing limits it: it runs as you on Windows.', why),
    ],
    domains: { available: false, note: `${name} can't be limited to certain websites.` },
    approvals: [
      choice<Approvals>('ask', usable, 'Every edit and every command it wants to run goes to your Requests panel first. Tools that only read run without asking.', why),
      choice<Approvals>('scoped', usable, `The app answers ${name}'s requests itself. A read, edit, deletion or move runs without asking when every path ${name} names is inside its folder (a move must say where it goes). Commands, and anything outside its folder or without a named path, still go to your Requests panel. Anything in your notes folder or the app's protected folders is refused. ${name}'s own "always allow" is never used.`, why),
      choice<Approvals>('trusted', usable, `The app says yes, once each, to every request ${name} asks about (edits, commands, its other tools), so nothing waits for you. Its commands can do anything you could on this PC, network included. An edit, deletion or move in the app's protected folders is still refused, and in your notes folder too unless you let your agents change your notes. Then it changes notes there (never .obsidian or files that aren't notes), and each change is listed in Memory > Review with an Undo. A request that doesn't name its paths still asks. ${name}'s own "always allow" is never used, and a change of its mode still asks. In any role, Review included, it works like the Edit role, with nothing refused for its role. Every MCP server in your Grok settings runs, and the app doesn't give it a sandbox.`, why),
    ],
    locations: { read: usable, write: usable, note: `The app treats ${name}'s requests in these folders like requests in its own folder: reads and searches in any of them, and edits, deletions and moves in writable ones (Within scope). Its read tools can read anywhere your account can.` },
  };
  return { network: [], approvals: [], domains: { available: false, note: name }, locations: { read: false, write: false, note: name } };
}

/** A new agent's network: the runtime's own start (Grok starts with its web tools off; Cursor's Off is not offered). */
export const crewDefaultNetwork = (provider: CrewRuntime): NetworkMode => (provider === 'cursor' ? 'on' : 'off');
/** Absent: what each ran with before 2026-11-10 (Grok asks for everything; Cursor refuses what needs approval). */
export const crewEffectiveApprovals = (provider: CrewRuntime, config: Partial<Pick<ManagedConfig, 'approvals'>> = {}): Approvals => config.approvals ?? (provider === 'grok' ? 'ask' : 'scoped');
const webOn = (config: Partial<Pick<ManagedConfig, 'network'>>) => config.network === 'on';

/** What the card shows for a crew runtime (shared/access.ts describe hands these over). */
export function crewDescribe(provider: CrewRuntime, write: boolean, config: Partial<Pick<ManagedConfig, 'network' | 'approvals'>> = {}): Pick<AccessSummary, 'reads' | 'network' | 'tools' | 'enforcement' | 'limits'> {
  const name = CREW_NAME[provider], approvals = crewEffectiveApprovals(provider, config);
  if (provider === 'grok') {
    const web = webOn(config);
    const asks = approvals === 'trusted' ? 'the app says yes, once each, to every request it asks about (edits, commands, its other tools), except one that doesn\'t name its paths. Its own "always allow" is never used' : approvals === 'scoped' ? 'the app says yes, once, to a read, edit, deletion or move when every path it names is inside its folder (Within scope). Commands and other requests wait for you in the Requests panel' : 'every edit and command waits for you in the Requests panel';
    return {
      // review of 2026-11-10: with Within scope or Trusted, network Off switches off its web tools only; its commands are
      // not network-confined, so the card does not say "no network" for them
      reads: 'account', network: web || approvals !== 'ask' ? 'on' : 'off',
      tools: `${write ? 'File reads and edits, shell commands' : 'File reads and searches (its built-in read-only commands run without asking)'}; ${web ? 'web search and web fetch' : 'no web search or fetch'}; ${approvals === 'trusted' ? 'every MCP server in your Grok settings (Trusted) and ' : ''}the MCP servers you named for it`,
      enforcement: `Grok's own ask mode: ${asks}${write ? '' : '. In Review, everything but reading and searching is refused'}. ${web ? 'Web tools on (network On)' : 'Web tools switched off and blocked'}. The app's protected folders are blocked by rule, and the app refuses any request that names a path in your notes folder or those folders, whatever its approvals. The exception: with Trusted, and your agents allowed to change your notes, it can change a note`,
      limits: [approvals === 'trusted' ? `Trusted: the app gives ${name} no sandbox, so ${name}'s own setting decides. That's off unless your ${name} settings name one, so it runs as you and its read tools can read anywhere your account can. A conversation started with a sandbox keeps it when resumed (${name}'s own rule).` : `${name}'s sandbox only works on Linux and macOS (its own documentation says so). On Windows it runs as you, and its read tools can read anywhere your account can.`, ...(approvals === 'trusted' ? [`Trusted: every MCP server in your ${name} settings runs as you. Whether ${name} starts them in a reply the app runs hasn't been tested yet.`] : []), `When it's Trusted and runs its own commands (in any role), the requests the app answers for it may also name project settings folders such as .git and .claude. Otherwise those are refused, and at every level your home folder's sign-in folders, files that look like passwords or keys, and the app's own folders are refused.`, approvals === 'trusted' ? `Trusted: its commands run without asking and have no limits. They can do anything you could on this PC${web ? '' : ', and reach the network (Off only switches off its web tools)'}. Only the paths its requests name are checked, so its commands aren't kept out of your notes folder or the protected folders.` : approvals === 'scoped' && !web ? 'A command you approve has no limits: it can do anything you could on this PC and reach the network (Off only switches off its web tools).' : 'A command you approve has no limits: it can do anything you could on this PC.', ...(approvals === 'scoped' ? ['Within scope relies on the paths Grok names with each request, which the app checks against its folder. A request that names none, or a move that doesn\'t say where it goes, waits for you.'] : []), ...(web ? ['Network On: its web tools reach any website. Whether they ask first is up to Grok, and hasn\'t been tested.'] : []), 'Not tested yet. The first real reply waits for your OK.'],
    };
  }
  return { reads: 'account', network: 'off', tools: name, enforcement: name, limits: [name] };
}

export function crewNetworkDetail(provider: CrewRuntime, config: Partial<Pick<ManagedConfig, 'network' | 'approvals'>> = {}): string {
  const approvals = crewEffectiveApprovals(provider, config);
  if (provider === 'grok') return webOn(config) ? 'On: web search and web fetch run without asking, to any website. Its commands can reach the network too.' : approvals === 'trusted' ? 'Its web tools are off, but the network isn\'t blocked: a command it runs (without asking, under Trusted) can reach it.' : approvals === 'scoped' ? 'Its web tools are off, but the network isn\'t blocked: a command it runs, once you approve it, can reach it.' : 'Off for its web tools. A command you approve can still reach the network.';
  return 'Cursor (removed)';
}
export function crewApprovalsDetail(provider: CrewRuntime, config: Partial<Pick<ManagedConfig, 'approvals' | 'policy'>> = {}): string {
  const approvals = crewEffectiveApprovals(provider, config);
  // Trusted gives every tool in any role (2026-11-12): a Trusted Cursor reviewer runs with --force in its default mode, as its
  // Edit role does; only a reviewer below Trusted is in plan mode, where nothing needing approval runs either
  if (provider === 'grok') return approvals === 'trusted' ? 'Nothing waits for you: the app says yes, once each, to every request Grok asks about, and its commands run as you. An edit in the protected folders is still refused, and in your notes folder too unless you let your agents change your notes (then it changes notes directly, each change listed in Memory > Review with an Undo). A request that doesn\'t name its paths still asks.' : approvals === 'scoped' ? 'The app approves reads, edits, deletions and moves once when they\'re wholly inside its folder. Commands and anything else wait for your approval in the Requests panel. Anything in your notes folder or the protected folders is refused.' : 'Every edit and command waits for your approval in the Requests panel.';
  return 'Cursor (removed)';
}
