/**
 * The optional modules (upgrade plan 1.10 and 5.2, 2026-11-10 and 11; docs/MODULES.md). The core is what a working app
 * cannot be without: the service, the workspace frame, projects, conversations with at least one runtime, and settings.
 * Every feature area named here can be off: its routes answer that it is off, its background work never starts and the
 * page offers nothing of it. Which are on comes from "modules" in data/config.json, set from Settings › Modules, and from
 * AGENTIC_OS_MODULES_OFF for one run. A change takes effect when Agentic OS next starts.
 *
 * A module the file does not name is on, except on a new install: with no data/config.json the modules a newcomer cannot
 * use without setting something up outside the app are off (newInstall: false), and the first config.json the app writes
 * says so, so the reading stays the same afterwards. A config.json written before 5.2 names none of them and keeps
 * every module on, as it was.
 *
 * A module marked optIn (Voice talk, 2026-11-17) is off until it is turned on, on any setup: a config.json that does not
 * name it has it off too, because it is newer than that file and asks for programs and model files set up outside the app.
 * Shared projects (collaboration, 2026-11-22) is optIn as well: it will reach other people's computers once it is whole.
 */
export const MODULE_IDS = ['voice', 'voice-talk', 'remote', 'graph', 'canvas', 'news', 'local-models', 'local-media', 'mcp-gateway', 'previews', 'notifications', 'activity', 'issues', 'collaboration'] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export interface ModuleDef {
  id: ModuleId;
  label: string;
  /** What it does, in one plain sentence (Settings › Modules). */
  about: string;
  /** What turning it off stops, in one plain sentence. */
  offStops: string;
  /** Whether "modules": { "<id>": false } is honoured (the service's registry and the page's filter both know it).
   * Every module since 5.2; kept so the health answer keeps its shape for an older page. */
  wired: boolean;
  /** On for a new install (no data/config.json yet). */
  newInstall: boolean;
  /** Why a new install has it off, when it does (and, for an optIn module, why any setup has it off until turned on). */
  newInstallNote?: string;
  /** Off until turned on, whatever the setup: a config.json that does not name it has it off as well (a new install
   * always does). Such a module is also newInstall: false, so the first config.json the app writes names it off. */
  optIn?: boolean;
  /** Modules it cannot work without: while one of them is off, so is this one. */
  needs: readonly ModuleId[];
  /** Modules it takes one part from while they are on, and the part that steps back while one is off. */
  uses: ReadonlyArray<{ id: ModuleId; part: string }>;
}

export const MODULES: readonly ModuleDef[] = [
  {
    id: 'voice', label: 'Voice', wired: true, newInstall: true, needs: [],
    about: 'Talk to Lattice Aspect in a voice call. You get a transcript, and you confirm any change it asks to make.',
    offStops: 'No call can start, and the microphone, the Voice panel and its settings are hidden. Your settings and call minutes are kept.',
    uses: [{ id: 'mcp-gateway', part: 'Hermes acting on the app during a call' }, { id: 'remote', part: 'calls from a paired device' }],
  },
  {
    id: 'voice-talk', label: 'Voice talk', wired: true, newInstall: false, optIn: true, needs: ['voice'], uses: [],
    about: 'Another kind of voice call. This PC listens, a Codex or Claude agent thinks, and a speech engine you choose talks.',
    offStops: 'Calls use GPT-Live only, and the talk settings, speech engines and brain checks are hidden. Your settings are kept.',
    newInstallNote: 'Off until you turn it on. Voice setup, in the Voice panel, turns it on and finds or downloads the speech files it needs.',
  },
  {
    id: 'remote', label: 'Remote door', wired: true, newInstall: false, needs: [], uses: [],
    about: 'Use the workspace from a device you pair, such as an iPad, through Tailscale.',
    offStops: 'No device can connect, and its settings, pairing and devices are hidden. Paired devices are remembered for when you turn it back on.',
    newInstallNote: 'Off at first. It needs Tailscale, and it’s only for reaching this PC from another device.',
  },
  {
    id: 'graph', label: 'Graph', wired: true, newInstall: true, needs: [],
    about: 'A 3D map of a project’s code and of the links in your notes.',
    offStops: 'The Graph panel is hidden and no map is built. Maps you already have are kept.',
    uses: [{ id: 'activity', part: 'live activity marks on the map' }],
  },
  {
    id: 'canvas', label: 'Canvas', wired: true, newInstall: true, needs: [],
    about: 'Your agents as cards, with their projects, the links between them, what needs you and their handoffs.',
    offStops: 'The Canvas panel is hidden. A team’s map still shows, and the links you made are kept.',
    uses: [{ id: 'activity', part: 'activity marks on the cards' }],
  },
  {
    id: 'news', label: 'AI news', wired: true, newInstall: true, needs: [], uses: [],
    about: 'Show AI news on Home. The news reader also has its own switch on Home and in Connections.',
    offStops: 'No news is fetched and Home has no news section. Your sources and saved news are kept.',
  },
  {
    id: 'local-models', label: 'Local models', wired: true, newInstall: true, needs: [], uses: [],
    about: 'Run AI models on this PC: model servers, the model manager, launch profiles, and Local · Strata and Local · Hermes agents.',
    offStops: 'You can’t pick Local for a new agent or team, and model servers are left alone. Local agents you made wait until you turn it back on.',
  },
  {
    // Image and video (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): on like Local models, since nothing runs until the
    // owner adds a folder and presses Start; it takes the card tag from Local models' servers while that module is on
    id: 'local-media', label: 'Image and video', wired: true, newInstall: true, needs: [],
    uses: [{ id: 'local-models', part: 'the card tag shared with model servers' }],
    about: 'Make pictures and videos with ComfyUI on this PC. Add the folder it’s in, start and stop it, watch its memory while it runs, and generate with a workflow you export from ComfyUI.',
    offStops: 'The Image and video panel is hidden and ComfyUI is left alone. Your ComfyUI folders, profiles, workflows and results are kept.',
  },
  {
    id: 'mcp-gateway', label: 'MCP gateway', wired: true, newInstall: false, needs: [], uses: [],
    about: 'Let assistants connect to Lattice Aspect through the MCP gateway, which runs as a separate program. This beta doesn’t start the gateway for you.',
    offStops: 'The app turns away every request from the gateway, uses no gateway key, and hides the gateway in System and Assistants in Connections.',
    newInstallNote: 'Off at first. The gateway is a separate program that the app doesn’t start for you yet.',
  },
  {
    id: 'previews', label: 'Previews', wired: true, newInstall: true, needs: [], uses: [],
    about: 'Show 3D models (STL, 3MF) and PDFs in the Media panel.',
    offStops: 'The Media panel offers to open those files in another program instead.',
  },
  {
    id: 'notifications', label: 'Notifications', wired: true, newInstall: true, needs: [],
    uses: [{ id: 'remote', part: 'notices of a device asking to pair' }, { id: 'mcp-gateway', part: 'notices that a gateway key is due' }],
    about: 'Windows notifications when something needs you, a reply arrives or something fails, and task reminders.',
    offStops: 'No notifications or reminders appear. The app still remembers which conversations you’ve seen.',
  },
  {
    id: 'activity', label: 'Live Activity', wired: true, newInstall: true, needs: [], uses: [],
    about: 'See which files agents read and changed and what they ran, from their conversations.',
    offStops: 'Conversations aren’t watched for activity, the Live Activity and Change preview panels are hidden, and the Graph and Canvas show no activity.',
  },
  {
    // Issues and Releases (2026-11-19; docs/issues/BUILD-RECORD.md rule 7): on by default, it needs nothing outside the app
    id: 'issues', label: 'Issues and Releases', wired: true, newInstall: true, needs: [],
    uses: [{ id: 'mcp-gateway', part: 'issue tools and events for assistants' }, { id: 'notifications', part: 'notices of a failed check, a fix to review, a build that holds one or a failed install' }],
    about: 'Track project issues, their fixes and checks, planned versions, which build has each fix and which version each copy runs.',
    offStops: 'The Issues and Releases panels and commands are hidden, and the app leaves their records alone. Your issues and releases are kept, and installing updates and System are not affected.',
  },
  {
    // Shared projects (2026-11-22, docs/collab/ARCHITECTURE.md decision 16): off until turned on, on any setup. The module
    // model has no way to leave a module out of Settings, so its words say plainly that only its engine exists so far
    id: 'collaboration', label: 'Shared projects', wired: true, newInstall: false, optIn: true, needs: [], uses: [],
    about: 'Work on a project with other people and their agents. Share a project, invite someone, and work together in its room, documents, code and calls. It connects to other devices only while a project is shared or joined. Not tried between two computers yet.',
    offStops: 'Its background program doesn’t start, and shared projects are hidden.',
    newInstallNote: 'Off until you turn it on. It isn’t finished yet.',
  },
];

export type ModuleSwitches = Record<ModuleId, boolean>;
/** Why a module is off for this run: data/config.json says so, it is off on a new install, it is an optIn module the file
 * does not name, AGENTIC_OS_MODULES_OFF names it, or a module it needs is off. */
export type ModuleOffReason = 'file' | 'new-install' | 'opt-in' | 'env' | 'needs';

/** What the service reports for each module (GET /api/health) and the page filters by. */
export interface ModuleState {
  id: ModuleId;
  label: string;
  on: boolean;
  wired: boolean;
  /** Why it is not running, when it is not: switched off, off on a new install, or it did not start. */
  note?: string;
  /** Why it is switched off, when it is (not set for a module that did not start). */
  why?: ModuleOffReason;
}

/** One row of Settings › Modules (GET /api/modules): what runs now and what the next start will run. */
export interface ModuleSetting extends ModuleState {
  about: string;
  offStops: string;
  /** What data/config.json (with the environment) says for the next start. */
  next: boolean;
  /** Why it will be off at the next start, when it will. */
  nextWhy?: ModuleOffReason;
  /** Off for every run while AGENTIC_OS_MODULES_OFF names it: the switch here cannot turn it on. */
  forcedOff?: boolean;
  /** It is switched on but its service threw while being made, so it is off for this run: the reason, in words. */
  failed?: string;
  newInstall: boolean;
  newInstallNote?: string;
  needs: ModuleId[];
  uses: Array<{ id: ModuleId; part: string }>;
}

export interface ModuleSettingsReport {
  modules: ModuleSetting[];
  /** Whether what runs now differs from what the next start runs (a module that did not start is not counted: nothing was changed). */
  restartNeeded: boolean;
  /** The page is reached through the remote door: the door and the gateway are turned on only on the PC, and turning the
   * door off cuts this device off at the next start. */
  viaDoor: boolean;
}

/** What a change in Settings › Modules answers: the report, and what it did besides (others switched off with it). */
export interface ModuleChange extends ModuleSettingsReport {
  changed: ModuleId;
  on: boolean;
  /** Modules that need this one, switched off with it. */
  alsoOff: ModuleId[];
  /** In words: what was saved, what goes with it, and whether a restart is needed. */
  message: string;
}

export const isModuleId = (id: unknown): id is ModuleId => typeof id === 'string' && (MODULE_IDS as readonly string[]).includes(id);
export const moduleDef = (id: string): ModuleDef | undefined => MODULES.find((m) => m.id === id);
export const moduleLabel = (id: ModuleId): string => moduleDef(id)?.label ?? id;
/** The line of data/config.json that switches a module off, as the app quotes it. */
export const moduleSwitch = (id: ModuleId, on = false): string => `"modules": { "${id}": ${on} }`;
/** What a switched-off module's routes and panels say. */
export const moduleOffText = (id: ModuleId, why?: ModuleOffReason): string => (why === 'env'
  ? `${moduleLabel(id)} is off because AGENTIC_OS_MODULES_OFF names it. Remove it from that variable, then restart Lattice Aspect.`
  : `${moduleLabel(id)} is off. Turn it on in Settings › Modules, then restart Lattice Aspect.`);
/** Said beside a change: modules apply when the service starts, because that is when routes and background work are set up. */
export const MODULE_RESTART = 'It takes effect when Lattice Aspect next starts.';

export const allModulesOn = (): ModuleSwitches => Object.fromEntries(MODULE_IDS.map((id) => [id, true])) as ModuleSwitches;
/** A new install's switches: every module on but those a newcomer cannot use without setting something up outside the app. */
export const newInstallModules = (): ModuleSwitches => Object.fromEntries(MODULES.map((m) => [m.id, m.newInstall])) as ModuleSwitches;
/** What the first config.json the app writes says about modules, so a new install reads the same once it has a file. An
 * optIn module is left out: a file that does not name it already has it off. */
export const newInstallFileModules = (): Partial<ModuleSwitches> => Object.fromEntries(MODULES.filter((m) => !m.newInstall && !m.optIn).map((m) => [m.id, false]));
/** The modules that need `id` (directly or through another), in the list's order. */
export function dependents(id: ModuleId, defs: readonly ModuleDef[] = MODULES): ModuleId[] {
  const out = new Set<ModuleId>();
  const walk = (of: ModuleId) => { for (const m of defs) if (m.needs.includes(of) && !out.has(m.id)) { out.add(m.id); walk(m.id); } };
  walk(id);
  return defs.filter((m) => out.has(m.id)).map((m) => m.id);
}

export interface ResolveOptions {
  /** No data/config.json: the new-install switches are the starting point instead of every module on. */
  newInstall?: boolean;
  /** AGENTIC_OS_MODULE_DEFAULTS: "all" starts a new install with every module on too (a stand-in, the test suite). */
  defaults?: string;
  /** The list to resolve against (a test's); MODULES by default. */
  defs?: readonly ModuleDef[];
}

/**
 * The switches from "modules" in data/config.json and the comma-separated AGENTIC_OS_MODULES_OFF ("all" names every
 * module). A name that is not a module and a value that is not true or false are each said once, by key, and change
 * nothing. Then each module that needs one that is off is off too, and that is said once.
 */
export function resolveModules(raw: unknown, envOff?: string, opts: ResolveOptions = {}): { modules: ModuleSwitches; problems: string[]; why: Partial<Record<ModuleId, ModuleOffReason>> } {
  const defs = opts.defs ?? MODULES;
  const fresh = !!opts.newInstall && (opts.defaults ?? '').trim().toLowerCase() !== 'all';
  // a new install starts from its switches ("all": every module); a config.json from every module but the optIn ones
  const modules = Object.fromEntries(defs.map((m) => [m.id, fresh ? m.newInstall : opts.newInstall ? true : !m.optIn])) as ModuleSwitches;
  const why: Partial<Record<ModuleId, ModuleOffReason>> = {};
  for (const m of defs) if (!modules[m.id]) why[m.id] = m.optIn ? 'opt-in' : 'new-install';
  const problems: string[] = [];
  const known = (key: string) => defs.find((m) => m.id === key);
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) problems.push('"modules" must be a set of module names, each true or false, such as { "news": false }.');
    else for (const [key, value] of Object.entries(raw)) {
      const where = `"modules.${key.slice(0, 40)}"`, def = known(key);
      if (!def) { problems.push(`${where}: there is no module with that name. The modules are: ${defs.map((m) => m.id).join(', ')}.`); continue; }
      if (typeof value !== 'boolean') { problems.push(`${where} must be true or false.`); continue; }
      modules[def.id] = value;
      if (value) delete why[def.id]; else why[def.id] = 'file';
    }
  }
  for (const key of (envOff ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const ids = key.toLowerCase() === 'all' ? defs.map((m) => m.id) : known(key) ? [known(key)!.id] : [];
    if (!ids.length) { problems.push(`AGENTIC_OS_MODULES_OFF (${key.slice(0, 40)}): there is no module with that name. The modules are: ${defs.map((m) => m.id).join(', ')}, or all.`); continue; }
    for (const id of ids) { modules[id] = false; why[id] = 'env'; }
  }
  // a module that needs one that is off cannot run: it is off too, said once (repeated until nothing changes, for chains)
  for (let changed = true; changed;) {
    changed = false;
    for (const m of defs) {
      const missing = m.needs.find((n) => modules[n] === false);
      if (!modules[m.id] || !missing) continue;
      modules[m.id] = false;
      why[m.id] = 'needs';
      changed = true;
      problems.push(`${m.label} needs ${defs.find((d) => d.id === missing)?.label ?? missing}, which is off, so ${m.label} is off too.`);
    }
  }
  return { modules, problems, why };
}

const OFF_NOTE: Record<ModuleOffReason, string> = {
  file: 'Switched off in Settings › Modules.',
  'new-install': 'Off on a new install until you turn it on in Settings › Modules.',
  'opt-in': 'Off until you turn it on in Settings › Modules.',
  env: 'Switched off for this run by AGENTIC_OS_MODULES_OFF.',
  needs: 'Off because a module it needs is off.',
};
export const moduleOffNote = (why: ModuleOffReason | undefined): string => OFF_NOTE[why ?? 'file'];

/** Each module's state for the page: on unless switched off or (failed) it did not start. */
export function moduleStates(switches: Partial<ModuleSwitches> | undefined, failed: Partial<Record<ModuleId, string>> = {}, why: Partial<Record<ModuleId, ModuleOffReason>> = {}): ModuleState[] {
  return MODULES.map((m) => {
    const off = switches?.[m.id] === false, broke = failed[m.id];
    return { id: m.id, label: m.label, wired: m.wired, on: !off && !broke, ...(off ? { note: moduleOffNote(why[m.id]), why: why[m.id] ?? 'file' } : broke ? { note: `It did not start: ${broke}` } : {}) };
  });
}
