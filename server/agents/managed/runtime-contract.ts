import { claudeSdkBuild } from './claude-preflight.js';
import { activityReach } from '../../../shared/activity.js';
import { type RuntimeDeclaration } from '../../../shared/runtime-contract.js';
import { RUNTIME_KEYS, type RuntimeKey } from '../../../shared/runtimes.js';

/** Without --standalone, even a status check can start OpenCode's shared service and keep it alive after quit.
 * Never retry without the flag. An older CLI may still report its version even if these checks are unavailable. */
export function openCodeDiscoveryArgs(check: 'accounts' | 'models'): string[] {
  return check === 'accounts' ? ['auth', 'list', '--format', 'json', '--standalone'] : ['models', '--standalone'];
}

/**
 * The runtime-adapter contract, filled for every runtime (upgrade plan 3.1, 2026-11-10; shared/runtime-contract.ts). The
 * research is docs/research/runtime-sign-in-probes.md; where it and the adapters in this folder disagree, the adapter wins
 * and the declaration's notes say so. Team, activity and attachments were rechecked in code for every runtime by upgrade plan 3.3
 * (2026-11-11): leading a team follows appToolsChannel, activity activityReach, attachments the adapters' own handling. The
 * version rules call the adapters' own checks, so "accepted" here is what a turn start accepts.
 *
 * Nothing here runs anything. Detection (runtime-detection.ts, upgrade plan 3.2) runs the version command and the
 * declared probe, whose answers sign-in-probes.ts reads.
 *
 * No adapter compares versions any more (Codex since 2026-11-10, the others since 2026-11-11): any release runs, a Codex
 * turn checks what it uses against the schema Codex generates for itself (codex-contract.ts), the others' turns check the
 * options they use against the CLI's own help (cli-checks.ts), and each reads back what the runtime reports.
 */

/** A runtime's Live Activity, in the words its sessions show (shared/activity.ts activityReach; upgrade plan 3.3). */
const reach = (r: Parameters<typeof activityReach>[0], local?: 'strata' | 'hermes') => { const x = activityReach(r, local); return `${x.reports}; not known: ${x.unknown}`; };

const ANY = (what: string) => `Any release: its help is checked for the options a turn uses, and ${what} read back each turn`;

/** The one function that returns every runtime's declaration, in System › Runtimes' order. */
export function runtimeDeclarations(): RuntimeDeclaration[] {
  const all: Record<Exclude<RuntimeKey, 'cursor'>, RuntimeDeclaration> = {
    claude: {
      key: 'claude', label: 'Claude Code', program: 'claude', versionArgs: ['--version'],
      accepts: `Any Claude CLI: managed agents run the Agent SDK’s own build (${claudeSdkBuild().claudeCode ?? 'the one it ships'}), not this CLI, checked against its help and its own reports each turn`,
      signIn: { command: 'claude auth login', how: 'Opens a browser to sign in to claude.ai (claude auth login --console for an API account).', probe: { args: ['auth', 'status', '--json'], kind: 'claude-auth-status' } },
      capabilities: {
        start: { state: 'yes', detail: 'Agent SDK query per turn' },
        resume: { state: 'yes', detail: 'resumes its own session' },
        cancel: { state: 'yes', detail: 'the SDK’s interrupt' },
        attach: { state: 'yes', detail: 'up to four native images, and attachment folders read only' },
        stream: { state: 'yes', detail: 'partial messages and tool events' },
        tools: { state: 'yes', detail: 'Lattice Aspect’s own tools as an in-process MCP server, and the MCP servers you name from your Claude configuration' },
        team: { state: 'yes', detail: 'teammate and Orchestrator (Lattice Aspect’s tools as an in-process MCP server)' },
        activity: { state: 'yes', detail: reach('claude') },
        usage: { state: 'partly', detail: 'after a turn (its rate-limit event) or from the status line; nothing reads it without a session' },
      },
      prerequisites: ['An account route chosen in Lattice Aspect (a Claude sign-in or an API key)', `The Agent SDK’s own build${claudeSdkBuild().claudeCode ? ` (${claudeSdkBuild().claudeCode})` : ''}, which ships with the app`],
      notes: ['Signed in here means this CLI holds a credential. A managed turn still checks the SDK’s account against the chosen route before any input (verifyClaudeAccount).'],
    },
    codex: {
      key: 'codex', label: 'Codex CLI', program: 'codex', versionArgs: ['--version'],
      accepts: 'Any release whose app-server offers what the adapter uses: checked against its own schema the first time each Codex runs, never by its version number',
      signIn: { command: 'codex login', how: 'Opens a browser to sign in with ChatGPT; codex login --device-auth uses a device code instead.', probe: { args: ['login', 'status'], kind: 'codex-login-status' } },
      capabilities: {
        start: { state: 'yes', detail: 'app-server thread/start and turn/start' },
        resume: { state: 'yes', detail: 'thread/resume' },
        cancel: { state: 'yes', detail: 'turn/interrupt' },
        attach: { state: 'yes', detail: 'local images when the model reports image input, and attachment folders on Project Restricted’s read list' },
        stream: { state: 'yes' },
        tools: { state: 'yes', detail: 'Lattice Aspect’s own tools as dynamic tools on a new thread; MCP servers from Codex’s own configuration' },
        team: { state: 'yes', detail: 'teammate and Orchestrator (dynamic tools: an Orchestrator is a Codex conversation that has not run yet, since Codex keeps a thread’s tools with the thread)' },
        activity: { state: 'yes', detail: reach('codex') },
        usage: { state: 'yes', detail: 'account/rateLimits/read, no turn needed' },
      },
      prerequisites: ['An account route chosen in Lattice Aspect (ChatGPT or an API key)', 'A Codex whose own schema (codex app-server generate-json-schema) offers every request, field, value and message the adapter uses; one that lacks any is refused before anything is sent, naming what is missing'],
      notes: [
        'Until 2026-11-10 the adapter accepted exactly 0.160.0, and 0.167.0 (the first codex on PATH that day) was refused. Since then no release number is compared (the owner: “Pinning to one version is not a solution”): 0.160.0 and 0.167.0 both offer everything the adapter uses (checked against their generated schemas).',
        'codex login status prints its answer to stderr, a masked key among it: only the exit code and the state are kept.',
      ],
    },
    grok: {
      key: 'grok', label: 'Grok CLI', program: 'grok', versionArgs: ['--version'],
      accepts: ANY('its ACP protocol and mode'),
      signIn: { command: 'grok login', how: 'A device code by default; grok login --oauth opens the browser.', noProbe: 'grok has no status or whoami command. Its ACP authenticate call could answer, after it is measured on a stand-in and once for real with the owner’s OK.' },
      capabilities: {
        start: { state: 'yes', detail: 'grok agent stdio (ACP), one owned process per turn' },
        resume: { state: 'yes', detail: 'ACP session/load' },
        cancel: { state: 'yes', detail: 'ACP session/cancel; its process is ended only if it does not stop within 10 seconds' },
        attach: { state: 'partly', detail: 'attached files as paths in the message (its reads reach anywhere your account can, so no folder is passed); attached images as ACP image content when it declares image input at the turn’s start, about 1.8 MB in all, otherwise paths only' },
        stream: { state: 'yes' },
        tools: { state: 'partly', detail: 'its own tools, each edit and command asked through the Requests panel; Lattice Aspect’s own tools through the tool bridge (its own MCP servers are then not denied by rule); web search follows its network; a Trusted Grok runs every MCP server of its own configuration and is passed no sandbox profile (2026-11-12)' },
        team: { state: 'yes', detail: 'teammate (review or edit), and Orchestrator through the tool bridge: not yet seen in a real turn, nor whether it calls the tools from a Review turn' },
        activity: { state: 'partly', detail: reach('grok') },
        usage: { state: 'no', detail: 'the adapter reads none; grok usage <session> prints per-session tokens and cost, not plan limits' },
      },
      prerequisites: ['Run by its full path (~/.grok/bin/grok.exe)', 'No sandbox on Windows: an approved command is not confined'],
      notes: [
        'Code differs from the research: grokArgs denies MCPTool(*) below Trusted and passes no attachment folders (--add-dir), so below Trusted its tools are its own without MCP, and attachments are paths in the message only.',
        'Code differs from the research on usage: crew-catalog.ts marks usage unsupported, since only per-session tokens exist.',
      ],
    },
    antigravity: {
      key: 'antigravity', label: 'Antigravity CLI (agy)', program: 'agy', versionArgs: ['--version'],
      accepts: ANY('its conversation, folder and permission mode'),
      signIn: { command: 'agy acp --login', how: 'Signs in with Google in the browser, then exits; the first interactive agy does the same. The sign-in is kept in Windows Credential Manager.', noProbe: 'agy has no status or whoami command. agy models and a stream-json or ACP start are not safe ways to ask: earlier probes left empty conversations in agy’s history.' },
      capabilities: {
        start: { state: 'yes', detail: '-p --output-format stream-json, one owned process per turn' },
        resume: { state: 'yes', detail: '--conversation <id>' },
        cancel: { state: 'partly', detail: 'no mid-step interrupt in print mode: Stop ends its process' },
        attach: { state: 'partly', detail: 'attachment folders go as --add-dir in Standard Local; Project Restricted refuses a message with attachments, saying why (agy keeps it to its folder); images as paths only' },
        stream: { state: 'yes' },
        tools: { state: 'partly', detail: 'its own tools; Lattice Aspect’s own tools through the tool bridge in either mode (in Project Restricted that turn’s rules allow exactly the bridge, 2026-11-20); in Standard Local the MCP servers you name too; in Project Restricted its rules deny every other MCP server' },
        team: { state: 'partly', detail: 'teammate (review or edit); Orchestrator in either mode through the tool bridge (Project Restricted since 2026-11-20; not yet seen in a real turn)' },
        activity: { state: 'partly', detail: reach('antigravity') },
        usage: { state: 'no', detail: 'per-turn figures in the stream only' },
      },
      prerequisites: ['the deny rules in agy’s settings for Project Restricted (System › AI tools adds them)'],
      notes: [
        'Code differs from the research: in Standard Local the MCP servers you name are passed and attachment folders go as --add-dir (antigravity.ts); the research lists none of the app’s tools and folders without that condition.',
        'Gemini CLI (gemini) is not a managed runtime: personal accounts moved to Antigravity on 2026-06-18, and Lattice Aspect only detects it for MCP setup. It has no safe sign-in probe either.',
      ],
    },
    opencode: {
      key: 'opencode', label: 'OpenCode ACP', program: 'opencode', versionArgs: ['--version'],
      accepts: 'Any release with the ACP protocol OpenCode identifies at initialize; each turn reads back the selected model and effort before input, and never starts a command wrapper or JavaScript launcher',
      signIn: { how: 'No OpenCode sign-in is read, selected, or configured by Lattice Aspect. Ask and Within scope use a credential-free Lattice Aspect loopback route; Trusted uses the owner’s existing native OpenCode setup.', probe: { args: openCodeDiscoveryArgs('accounts'), kind: 'opencode-auth-list' } },
      capabilities: {
        start: { state: 'yes', detail: 'ACP over one owned direct-native process per turn' },
        resume: { state: 'yes', detail: 'ACP session/resume or session/load only when OpenCode advertises it; a resume never becomes a fresh session' },
        cancel: { state: 'yes', detail: 'ACP session/cancel, followed by owned-job cleanup only when a receipt does not arrive' },
        attach: { state: 'partly', detail: 'ACP image content only when its initialize answer declares image input; arbitrary attachment folders are not added' },
        stream: { state: 'yes', detail: 'ACP message chunks and redacted tool progress' },
        tools: { state: 'partly', detail: 'OpenCode native tools and named MCP servers; Lattice Aspect’s own tools are handed through the turn-scoped MCP bridge. Native actions not presented as ACP permission requests cannot be mediated.' },
        team: { state: 'partly', detail: 'Private local teammates and Orchestrator calls through the MCP bridge. It is refused before any remote-shared project dispatch.' },
        activity: { state: 'partly', detail: reach('opencode') },
        usage: { state: 'partly', detail: 'ACP prompt response inputTokens, outputTokens and totalTokens when OpenCode reports them; no account or native-session reader is used' },
      },
      prerequisites: ['A direct native OpenCode executable (opencode.exe on Windows), not a command wrapper or JavaScript launcher', 'Private Standard Local with explicit Network On; no destination or offline claim is made', 'Ask and Within scope: a current credential-free Lattice Aspect loopback Cockpit route. Trusted: a provider/model usable through the owner’s existing OpenCode setup.'],
      notes: ['Ask and Within scope use an app-owned controlled profile under Lattice Aspect app data, separate from the project checkout, with generated ask configuration. Trusted keeps its per-agent binding marker there but runs with the owner’s native OpenCode home and setup; native configuration can allow actions without ACP callbacks.', 'A selected ordinary provider/model is not an authentication route managed by Lattice Aspect: it does not read credentials, run login, or make a cloud trial. A stale lattice-local route is refused rather than falling back to another provider.'],
    },
    'local-strata': {
      key: 'local-strata', label: 'Local model server',
      accepts: 'No program: a model server over HTTP on loopback, configured in local.endpoints',
      signIn: { how: 'Nothing to sign in to. A server that wants a key gets it from an environment variable named in the configuration, never stored.', noProbe: 'Not needed: the server answers on its address or it does not.' },
      capabilities: {
        start: { state: 'yes' },
        resume: { state: 'yes', detail: 'Lattice Aspect keeps the conversation' },
        cancel: { state: 'yes', detail: 'the request is aborted' },
        attach: { state: 'yes', detail: 'attached files through its file tools (the attachments folder joins its read folders); pictures as images when its server says the model takes them (its model list or llama.cpp’s /props), else as paths, said once (2026-11-23, local-pictures.ts)' },
        stream: { state: 'yes', detail: 'server-sent events' },
        tools: { state: 'yes', detail: 'Lattice Aspect’s own file tools, confined to its folder, and recall_result for what was left out to fit the model’s window; fetch_page while its network is On; in Standard Local its command tool and the MCP servers named for it, Lattice Aspect being their client (2026-11-11)' },
        team: { state: 'yes', detail: 'teammate for review or edit, and Orchestrator: Lattice Aspect runs its every tool call, an Orchestrator’s included' },
        activity: { state: 'yes', detail: reach('local', 'strata') },
        usage: { state: 'partly', detail: 'token counts per turn; Strata’s /v1/status for speed and memory' },
      },
      prerequisites: ['A model server running on loopback and configured in local.endpoints', 'Project Restricted only', 'To lead a team, a model served with a window of about 8,000 tokens at the least, and more to work in: an Orchestrator’s instructions and its 24 tool definitions by default (its 3 file tools, the team’s 17 and the 4 vault tools) are about 5,100 tokens by Lattice Aspect’s estimate (15,341 characters at 3 characters a token, 2026-11-11) and its kickoff about 6,300, beside the fifth of the window Lattice Aspect keeps for the reply; a smaller one is refused before anything is sent, saying so'],
      notes: [
        'Context (upgrade plan 4.5, 2026-11-11): each request is fitted to the model’s window: the owner’s own figure for the endpoint (local.endpoints’ windowTokens) when set, else the server’s, else the one its launcher is set up for (contextTokens), else one a refusal named; Lattice Aspect keeps a fifth of it for the reply, its own reserve. When the conversation outgrows it, earlier tool results become a note with an id, then the oldest turns are left out (listed in its instructions; the newest context packet is carried whole), then a newest result too long for what is left is cut; recall_result reads any of them again. The saved conversation is kept within 16,000,000 characters, the oldest results the model no longer receives whole going first. Tokens are counted at the ratio the server’s own usage reports measured, which a refusal naming the window already used corrects.',
        'A server that dies, stalls or ends a reply unfinished ends the turn with that reason; what arrived is kept and no tool call from it is run. A call left without a result by a stopped turn is answered “not run”, and one whose arguments cannot be read is not run and goes in later requests as one JSON object, so the conversation stays whole for a strict server.',
      ],
    },
    'local-hermes': {
      key: 'local-hermes', label: 'Hermes', program: 'hermes', versionArgs: ['--version'],
      accepts: 'Any release: its version is read from the ACP initialize answer at each turn',
      signIn: { command: 'hermes model', how: 'Picks a provider and signs in to it (OAuth where the provider has it). With a local model behind it, Hermes needs no sign-in.', noProbe: 'hermes auth status needs a provider named, and its answer is neither documented nor measured.' },
      capabilities: {
        start: { state: 'yes', detail: 'hermes acp, one owned process per turn' },
        resume: { state: 'yes', detail: 'ACP session/load' },
        cancel: { state: 'yes', detail: 'ACP session/cancel' },
        attach: { state: 'partly', detail: 'attached files as paths in the message (it reads anywhere your account can); attached images as ACP image content when it declares image input at the turn’s start, about 1.8 MB in all, otherwise paths only' },
        stream: { state: 'yes' },
        tools: { state: 'partly', detail: 'its own tools and MCP servers, and Lattice Aspect’s own tools through the tool bridge' },
        team: { state: 'yes', detail: 'teammate (review or edit), and Orchestrator through the tool bridge: not yet seen in a real turn, nor whether it calls the tools from a Review turn' },
        activity: { state: 'partly', detail: reach('local', 'hermes') },
        usage: { state: 'partly', detail: 'per-turn usage kept by the adapter; hermes usage --json would call the provider' },
      },
      prerequisites: ['Hermes configured with a model (hermes model or hermes setup)'],
      notes: [
        'Context (upgrade plan 4.5, 2026-11-11): Hermes keeps its own session and context, so Lattice Aspect does not fit them; it sends each message whole within its own bound and records what Hermes reports of its window (ACP usage_update). How Hermes handles a full window is its own and not measured here.',
        'A viewer (hermes acp) that exits in the middle of a turn leaves the outcome unknown, since the turn runs in your Hermes gateway and may go on there: its process custody waits for you to look, and the team says so until you do.',
      ],
    },
  };
  return RUNTIME_KEYS.filter(k => k !== 'cursor').map(k => all[k]);
}

export const runtimeDeclaration = (key: RuntimeKey): RuntimeDeclaration => runtimeDeclarations().find((d) => d.key === key)!;

// ---------------------------------------------------------------- versions

const release = (v: string) => /\d+\.\d+\.\d+(?:-[0-9a-z.]+)?/i.exec(v)?.[0];

/**
 * Whether the adapter accepts what `<program> --version` printed, and whether it is newer than any it accepts. No adapter
 * compares releases any more: Codex's only needs a release to be printed (each turn checks what it offers, 2026-11-10);
 * the others have no rule (undefined): any release runs and its turns check what they use instead (2026-11-11).
 */
export function versionVerdict(key: RuntimeKey, printed: string): { accepted: boolean; newer: boolean } | undefined {
  const text = printed.trim(), rel = release(text);
  switch (key) {
    // no release is compared (2026-11-10): any Codex that prints one is accepted here, and each turn checks what it offers
    case 'codex': return { accepted: !!rel, newer: false };
    default: return undefined;
  }
}
