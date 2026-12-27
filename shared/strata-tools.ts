import type { ManagedConfig } from './unified.js';
import type { Approvals, NetworkMode, PermissionOptions } from './access.js';

/**
 * Local · Strata's command and web fetch tools (the owner, 2026-11-11 to the plan; docs/DECISIONS.md). Until then a
 * Strata agent had only Agentic OS's own file tools; Claude and Codex agents could run a command or a test and fetch a
 * page. The access rules he approved:
 *  - Project Restricted: no command tool. Agentic OS cannot confine a command it runs on Windows, so it offers none where
 *    the agent is meant to be held to its project. Every Strata agent made before this is Project Restricted, so nothing
 *    changes for it until its owner changes its permissions.
 *  - Standard Local (new for Strata): run_command, in a role that writes (Edit or Test; below Trusted a reviewer changes
 *    nothing, and a command can change anything), and since 2026-11-12 for a Trusted agent in any role (the owner: every tool in
 *    every role; shared/access.ts runsTrusted). Each command asks the owner first (Ask every time, Within scope); Trusted
 *    runs them without asking, as a Trusted Codex does. Its file tools stay Agentic OS's own, checked to its folder as before.
 *  - fetch_page in either mode, only while its network is On; http and https only, never this PC (its loopback and every
 *    address its network interfaces hold) or the owner's network (private ranges, and the subnets this PC is on).
 *  - A new user's Strata agent starts in Project Restricted with its network off: no command tool until they choose it.
 * Everything here is read by the server's checks, the permissions editor and the runtime alike, so what is offered is what
 * runs.
 */
export const STRATA_COMMAND_TOOL = 'run_command';
export const STRATA_FETCH_TOOL = 'fetch_page';
/** A command's own time limit when the model names none, Agentic OS's own default. */
export const COMMAND_DEFAULT_SECONDS = 120;
/** The longest one command may run unless the owner sets another in the agent's permissions (Commands); 0 there means
 * no ceiling. Agentic OS's own default. */
export const COMMAND_CEILING_MINUTES = 30;
export const MAX_COMMAND_MINUTES = 1440;
/** The longest command Agentic OS runs, in every approval mode (review of 2026-11-11, M1): what an approval card and the
 * conversation's record both hold whole (server/agents/managed/record-text.ts keeps 8,000 characters of one text; the
 * card's first line takes some). Agentic OS's own. A longer script goes in a file in the folder, run by name. */
export const COMMAND_MAX_CHARS = 7_500;
/** The most processes one command may have alive at once in its job (review of 2026-11-11, fix 2), Agentic OS's own. A
 * command that reaches it, so that another start is refused, is ended and says why. */
export const COMMAND_PROCESS_LIMIT = 512;
/** The longest one command's time limit can be: what Node's timer holds (2,147,483,647 ms, about 24.8 days); past it the
 * timer fires at once. Applies when the owner set no ceiling. */
export const MAX_TIMER_SECONDS = 2_147_483;
/** What a command's job does not hold (review of 2026-11-11, M3), in the words the owner reads wherever the turn's end
 * is said to end what a command started. */
/** A command's environment (review of 2026-11-11, fix 3), as the card says it. */
export const COMMAND_ENVIRONMENT = 'Its commands get the same short list of settings a Codex or Claude command gets from the app (the path, the Windows and temporary folders, your home and app-data folders, the language). None of your keys or other settings are passed on, and none of the app\'s or the model server\'s.';
export const COMMAND_OUTSIDE_JOB ='Anything a command hands to another program keeps running after the reply: a program started through the Task Scheduler, a service, WMI or COM, a file or address opened in a program already running (a browser, Explorer), an elevated process, work inside WSL or Docker, and a program that asks to leave the job.';

type StrataConfig = Partial<Pick<ManagedConfig, 'access' | 'policy' | 'role' | 'network' | 'localRuntime' | 'commandMinutes' | 'approvals'>>;
const isStrata = (c: StrataConfig) => c.localRuntime !== 'hermes';
/** Trusted in Standard Local (shared/access.ts runsTrusted for Strata, kept here so this file imports nothing of access.ts):
 * every tool in any role (the owner, 2026-11-12). */
const strataRunsTrusted = (c: StrataConfig) => c.approvals === 'trusted' && c.access === 'standard';

/** The owner's ceiling for one command, in seconds (0: none). */
export function commandCeilingSeconds(config: StrataConfig): number {
  const m = config.commandMinutes;
  return (typeof m === 'number' && Number.isInteger(m) && m >= 0 && m <= MAX_COMMAND_MINUTES ? m : COMMAND_CEILING_MINUTES) * 60;
}

export const NO_COMMAND_RESTRICTED = 'No command tool in Project Restricted. The app can\'t keep a command inside a folder on Windows, so it doesn\'t offer one when the agent should stay in its project. Standard Local offers it.';
export const NO_COMMAND_REVIEW = 'No command tool in a role that doesn\'t write, below Trusted. A reviewer changes nothing, and a command can change anything your account can. Edit or Test offers it, and so does Trusted in any role.';
/** What no setting here can hold, said wherever the command tool is offered. */
export const COMMAND_UNCONFINED = 'Its commands run as you, with no sandbox. A command can read and change anything your account can, including the app\'s protected folders, your notes folder and files that look like credentials, and it can go online. The app can\'t tell which files a command changed.';

/** Why this Strata configuration has no command tool (undefined: run_command is offered). */
export function strataCommandProblem(config: StrataConfig): string | undefined {
  if (!isStrata(config)) return 'Local · Hermes uses its own tools.';
  if ((config.access ?? 'restricted') !== 'standard') return NO_COMMAND_RESTRICTED;
  if (config.policy !== 'workspace' && !strataRunsTrusted(config)) return NO_COMMAND_REVIEW;
  return undefined;
}
/** Why this Strata configuration has no fetch_page (undefined: it is offered). */
export function strataFetchProblem(config: StrataConfig): string | undefined {
  if (!isStrata(config)) return 'Local · Hermes uses its own tools.';
  return (config.network ?? 'off') === 'on' ? undefined : 'fetch_page is only offered while its network is On.';
}

/**
 * What the server refuses for a Strata agent's mode, role, network and destinations (undefined: it can run so), checked
 * before anything is sent (local.ts localConfigProblem) and by the forms through permissionOptions.
 */
export function strataAccessProblem(config: StrataConfig & Partial<Pick<ManagedConfig, 'domains'>>): string | undefined {
  const access = config.access ?? 'restricted', network = config.network ?? 'off';
  if (access !== 'restricted' && access !== 'standard') return 'Local · Strata doesn\'t have that folder access mode.';
  const shell = access === 'standard';
  if (config.role === 'test' && !shell) return 'Local · Strata tests only in Standard Local, where it has the app\'s command tool. In Project Restricted it has no shell, so it can review or edit. To have it lead a team, make it the team\'s Orchestrator. It leads from the Review role.';
  if (config.role && !['review', 'edit', 'test'].includes(config.role)) return 'Local · Strata can review, edit or (in Standard Local) test. To have it lead a team, make it the team\'s Orchestrator. It leads from the Review role.';
  if (network === 'ask') return 'Local · Strata has no network request to approve one by one. On offers fetch_page (for the websites you name), and Off doesn\'t.';
  if (shell && network !== 'on') return 'In Standard Local, Local · Strata runs commands as you with no sandbox, so the app can\'t keep it offline and its network can only be On. Choose Project Restricted for an offline Strata agent.';
  if (config.domains?.length && network !== 'on') return 'Websites only apply when its network is On.';
  if (config.commandMinutes !== undefined && (!Number.isInteger(config.commandMinutes) || config.commandMinutes < 0 || config.commandMinutes > MAX_COMMAND_MINUTES)) return `A command's longest run is a whole number of minutes from 0 (no limit) to ${MAX_COMMAND_MINUTES}.`;
  return undefined;
}

const choice = <T>(value: T, available: boolean, note: string, reason?: string) => ({ value, available, note, ...(available || !reason ? {} : { reason }) });

/** The editor's network choices for Strata (fetch_page is Agentic OS's own, in either mode). */
export function strataNetwork(access: 'restricted' | 'standard', usable: boolean, reason?: string): PermissionOptions['network'] {
  const noAsk = 'Local · Strata has no network request to approve one by one. On offers fetch_page, and Off doesn\'t.';
  if (access === 'standard') return [
    choice<NetworkMode>('off', false, '', 'Its commands run as you with no sandbox, so the app can\'t keep a Standard Local Strata agent offline. Choose Project Restricted for an offline one.'),
    choice<NetworkMode>('ask', false, '', noAsk),
    choice<NetworkMode>('on', usable, 'fetch_page reads http and https pages, never this PC or your own network, within the destinations below. Its commands reach the network as you; nothing confines them.', reason),
  ];
  return [
    choice<NetworkMode>('off', usable, 'No web tool and no shell.', reason),
    choice<NetworkMode>('ask', false, '', noAsk),
    choice<NetworkMode>('on', usable, 'fetch_page reads http and https pages, never this PC or your own network, within the destinations below; Lattice Aspect runs it and checks each address, every redirect included. It has no shell.', reason),
  ];
}
export const STRATA_DOMAINS_NOTE = 'Used for fetch_page: each address, and every redirect, is checked against them before it\'s opened.';

/** Strata in Standard Local (2026-11-11): run_command in a role that writes, or Trusted in any role (2026-11-12); its file
 * tools stay Agentic OS's own. */
export function strataStandardOptions(): PermissionOptions {
  return {
    network: strataNetwork('standard', true),
    domains: { available: true, note: `${STRATA_DOMAINS_NOTE} Its commands aren't limited.` },
    approvals: [
      choice<Approvals>('ask', true, 'Every edit and every command waits for your approval in Requests. A command you decline doesn\'t run.'),
      choice<Approvals>('scoped', true, 'Edits in its folder and its writable extra folders run without asking. Every command still waits for your approval, because the app can\'t tell what a command will touch.'),
      choice<Approvals>('trusted', true, `Edits and commands run without asking, as a Trusted Codex runs. ${COMMAND_UNCONFINED} While you let your agents change your notes, it also changes them directly, and each change is listed in Memory > Review with an Undo. Changes its commands make there during a reply are listed too. In any role, Review included, it has every tool its Edit role has: its write tools, run_command and every tool of its MCP servers.`),
    ],
    locations: { read: true, write: true, note: 'Its file tools take a full path inside these folders: read only, or read and write for a role that writes. The app checks each path. Its commands aren\'t limited to them.' },
  };
}

/** What the card says of Strata's commands and web fetch, for describeAccess. */
export function strataToolWords(config: StrataConfig): { commands?: string; fetch?: string; why?: string } {
  const c = strataCommandProblem(config), f = strataFetchProblem(config);
  return { ...(c ? { why: c } : { commands: 'commands (run_command, in Windows PowerShell, in its folder)' }), ...(f ? {} : { fetch: 'web pages (fetch_page)' }) };
}
