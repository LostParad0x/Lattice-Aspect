import type { BackendKind } from './local-backends.js';
import type { ProfileSettings } from './local-catalog.js';
import { KV_BYTES } from './local-hardware.js';

/**
 * Launch profiles for local model servers (upgrade plan 4.4, 2026-11-10): a named way to start a model server on this PC
 * with chosen settings, for any user. Native Windows first: llama.cpp's server and Ollama, the two backends the catalog
 * says can be started natively, get a command built here as an argument list (never a shell string), shown in full
 * before anything runs. Every other backend is linked only: a profile points at its address, with no Start or Stop. A
 * server already running in WSL or Docker, or started by anyone else, is linked and never started, stopped or replaced.
 *
 * Server settings in depth (cockpit plan C2, 2026-11-21; docs/LOCAL-MODELS.md §15): a llama.cpp profile also has the
 * model's name on the server, a vision projector, speculative decoding, the KV cache type, flash attention, loading
 * without memory mapping, batch sizes and concurrent requests. Each is offered only when the installed build's own
 * --help lists its flag (capabilityProblems; server/local/capabilities.ts reads the help): no version is pinned.
 *
 * Pure: the client builds the same command the service runs, so the form shows it while it is typed.
 */

export interface LaunchProfile {
  /** Stable: the endpoint a healthy server becomes is "profile-<id>", which an agent records. */
  id: string;
  name: string;
  backend: BackendKind;
  /** The backend's program, absolute (from detection). Startable backends only. */
  executable?: string;
  /** llama.cpp: the model file (absolute .gguf path). Ollama and linked backends: the backend's model name. */
  model: string;
  /** On 127.0.0.1 only. */
  port: number;
  contextTokens?: number;
  /** llama.cpp only: how many layers go to the graphics card (-ngl). */
  gpuLayers?: number;
  /** llama.cpp only: which devices to use (--device, such as "Vulkan0" or "CUDA0,Vulkan1"). */
  devices?: string;
  /** llama.cpp only (C2): the model's name on the server (--alias). Always sent, derived from the name when absent
   * (aliasFor): the server's own default is the model's path, whose backslashes local-client.ts drops from the list. */
  alias?: string;
  /** llama.cpp only (C2): the vision projector, an absolute .gguf path (--mmproj). */
  projector?: string;
  /** llama.cpp only (C2): speculative decoding. method is 'none' or one of the build's --spec-type values. */
  speculative?: SpeculativeSettings;
  /** llama.cpp only (C2): the KV cache type for keys and values (--cache-type-k and --cache-type-v), a KV_BYTES key. */
  kvCacheType?: string;
  /** llama.cpp only (C2): --flash-attn on, off or auto. */
  flashAttention?: 'on' | 'off' | 'auto';
  /** llama.cpp only (C2): the logical and physical batch sizes (-b, -ub). */
  batch?: number;
  ubatch?: number;
  /** llama.cpp only (C2): how many requests the server answers at once (-np). Shown as "Concurrent requests". */
  concurrentRequests?: number;
  /** llama.cpp only (C2): load the model without memory mapping. Build 12395 names this --load-mode none (it has no
   * --no-mmap), so that is what is sent. */
  noMmap?: boolean;
  /** Extra arguments, one per item. Never through a shell. */
  extraArgs: string[];
  /** The working folder (absolute). */
  cwd?: string;
  /** The card tag (cockpit plan M1, 2026-11-22; shared/local-cards.ts): no other server with the same label (a ComfyUI
   * profile, another launch profile, a configured endpoint's gpu) runs beside it. Startable backends only. */
  card?: string;
  /** Display only (2026-11-25): the name of the card the one-press setup or the walk chose when it saved this profile, as
   * the hardware reading gave it ("AMD Radeon AI PRO R9700"). Shown on On this PC and nowhere checked: unlike `card`, no
   * rule reads it (no card-held check, not a known card label). Kept on an edit that leaves the devices as they were. */
  cardName?: string;
  /** Off by default: when the app quits, a server it started is stopped unless this is on. */
  leaveRunning: boolean;
  /** How long Start waits for the health route before it calls the start failed and ends what it started. */
  startTimeoutSec: number;
}

export type LaunchProfileInput = Omit<LaunchProfile, 'id' | 'extraArgs' | 'leaveRunning' | 'startTimeoutSec'> & Partial<Pick<LaunchProfile, 'extraArgs' | 'leaveRunning' | 'startTimeoutSec'>>;

export interface ProfileCommand {
  command: string;
  args: string[];
  /** Variables set for the server on top of the app's own (less anything named like a credential). */
  env: Record<string, string>;
  /** The whole command as one line, for reading only: it is never run through a shell. */
  line: string;
}

/** stopped: nothing of ours runs. starting: ours, waiting for its health route. running: ours and answering. stopping:
 * being ended. failed: the last start did not answer or ended, with its log's last lines. linked: not started by this
 * run of the app (a linked-only backend, or a server found already running), answering at the last health check. */
export type ProfileState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'linked';

export interface ProfileView {
  profile: LaunchProfile;
  backendLabel: string;
  /** The catalog says it can be started natively, and a command is built for it. */
  startable: boolean;
  command?: ProfileCommand;
  /** Why the command could not be built (a startable profile whose settings are not usable). */
  commandProblem?: string;
  state: ProfileState;
  since?: string;
  pid?: number;
  detail?: string;
  /** The log's last lines (a failed start, or the panel's log view). */
  lines?: string[];
  /** The endpoint local agents can use while it answers. */
  endpointId?: string;
  /** The model file's size, for the fit estimate (llama.cpp profiles). */
  modelBytes?: number;
  health?: { at: string; answering: boolean; status?: number; ours: boolean };
  /** C2: the window the running llama.cpp server serves, read once from GET /props after it answered
   * (default_generation_settings.n_ctx). Absent: not read, or not said. */
  servedWindow?: number;
  /** C2: whether that /props said image input is on (modalities.vision). Absent: not said. */
  vision?: boolean;
  /** The devices it names (--device), each with the name the build's own device list gave it, when that list was already
   * read in this run of the app (2026-11-25, capabilities.ts devices(): never starts a program). Absent: none named, or no
   * listing kept. */
  deviceNames?: Array<{ id: string; name: string }>;
}

export interface SpeculativeSettings {
  /** 'none', or one of the build's --spec-type values (draft-mtp, draft-simple, draft-dflash2, …). */
  method: string;
  /** An absolute .gguf path: the draft model (--spec-draft-model). Refused with method none. */
  draftModel?: string;
  /** How many tokens to draft (--spec-draft-n-max), 1 to 64. */
  draftTokens?: number;
}

/** What one installed llama.cpp build says it can do, read from its own --help (server/local/capabilities.ts). */
export interface LlamaCapabilities {
  /** Every long and short flag the help lists. */
  flags: string[];
  /** The values --spec-type lists; empty when the flag is absent or its values could not be read. */
  specTypes: string[];
  /** The values --cache-type-k lists; empty when the flag is absent or its values could not be read. */
  kvTypes: string[];
  /** The values --load-mode lists; empty when the flag is absent or its values could not be read. */
  loadModes: string[];
  /** --flash-attn is listed and takes on, off or auto (an older build had it as a switch with no value). */
  flashAttention: boolean;
  at: string;
  /** Said when only part of the help was read (it was longer than the cap). */
  note?: string;
}

export interface CapabilitiesReport { executable: string; capabilities?: LlamaCapabilities; problem?: string }

/** One device as the build's own --list-devices reports it. Its "free" figure is a per-process budget, not a measurement. */
export interface LlamaDevice { id: string; name: string; totalMiB: number; freeMiB: number }
export interface DevicesReport { executable: string; devices?: LlamaDevice[]; problem?: string; at?: string }

export interface ProfileBackend { kind: BackendKind; label: string; startable: boolean; health: string; defaultPort?: number }

export interface ProfilesReport { profiles: ProfileView[]; backends: ProfileBackend[]; problems?: string[] }

/** The backends a command is built for here. Whether one may be started is also the catalog's word (backends.ts). */
export const STARTABLE_KINDS: readonly BackendKind[] = Object.freeze(['llama-cpp', 'ollama']);

/** The endpoint id a profile's healthy server becomes. */
export const profileEndpointId = (id: string) => `profile-${id}`;

/** A profile's display-only card name as it is saved (2026-11-25): the reading's name without "(R)"/"(TM)" marks, at most
 * 80 characters. */
export function displayCardName(name: string): string {
  return [...name.replace(/\((R|TM)\)/gi, '')].map((ch) => (ch < ' ' ? ' ' : ch)).join('').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** Programs that run their arguments as commands: a profile never names one, and no argument may invoke one. */
const SHELLS = /^(cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe|bash|bash\.exe|sh|wsl|wsl\.exe|start|call|conhost(\.exe)?|wscript(\.exe)?|cscript(\.exe)?|mshta(\.exe)?|rundll32(\.exe)?)$/i;
/** Switches that hand the rest to a shell. */
const SHELL_SWITCHES = /^(\/c|\/k|\/r|-command|-encodedcommand|-enc)$/i;
/** Characters a shell would act on: chaining, piping, redirection, escapes, expansion. */
const SHELL_CHARS = /[&|<>^;`\0\r\n]|\$\(|\$\{|%[A-Za-z_][A-Za-z0-9_]*%/;

/** What llama.cpp's server takes from the profile's own fields, in every spelling build 12395's --help lists (C2 added
 * the server settings), and what would download a model or reach beyond this PC. */
const LLAMA_OWNED = /^(-m|--model|--host|--port|-c|--ctx-size|-ngl|--n-gpu-layers|--gpu-layers|-dev|--device|-a|--alias|-mm|--mmproj|--spec-type|-md|--spec-draft-model|--model-draft|--spec-draft-n-max|-ctk|--cache-type-k|-ctv|--cache-type-v|-fa|--flash-attn|-lm|--load-mode|-b|--batch-size|-ub|--ubatch-size|-np|--parallel)(=.*)?$/;
const LLAMA_FETCH = /^(-hf|-hfr|--hf-repo|-hff|--hf-file|-hfd|-hfrd|--hf-repo-draft|--spec-draft-hf|-hfv|--hf-repo-v|-hffv|--hf-file-v|-mu|--model-url|-dr|--docker-repo|-mur|-mmu|--mmproj-url|--embd-gemma-default|--fim-qwen-[\w.-]+|--gpt-oss-\d+b-default|--vision-gemma-\d+b-default)(=.*)?$/;
/** Another machine runs part of the model (--rpc), the server is opened beyond 127.0.0.1 (--connect's tunnel), or its tools
 * run in a container or over SSH (--tools-runtime). */
const LLAMA_REMOTE = /^(--rpc|--connect|--connect-code|--tools-runtime)(=.*)?$/;

/** Why one extra argument is refused, or undefined when it is fine. */
export function argProblem(arg: string, backend: BackendKind): string | undefined {
  if (typeof arg !== 'string' || !arg.length || arg.length > 400) return 'Each argument must be some text, at most 400 characters.';
  if (SHELL_CHARS.test(arg)) return `"${arg.slice(0, 60)}" has a character a shell would act on (& | < > ^ ; \` $( %VAR% or a line break). Arguments are passed to the server directly, never through a shell.`;
  if (SHELLS.test(arg.trim()) || SHELL_SWITCHES.test(arg.trim())) return `"${arg.slice(0, 60)}" would run a command through a shell, which a profile never does.`;
  if (backend === 'llama-cpp') {
    if (LLAMA_FETCH.test(arg)) return `"${arg.slice(0, 60)}" makes llama.cpp download a model. Download it yourself and name the file as the model.`;
    if (LLAMA_REMOTE.test(arg)) return `"${arg.slice(0, 60)}" makes llama.cpp reach another machine or open the server beyond 127.0.0.1, which a profile never does.`;
    if (LLAMA_OWNED.test(arg)) return `"${arg.slice(0, 60)}" is set from the profile's own fields (model, port, window, layers, devices and the server settings); the server always listens on 127.0.0.1 only.`;
  }
  return undefined;
}

/** Why a list of extra arguments is refused, or undefined. */
export function argsProblem(args: unknown, backend: BackendKind): string | undefined {
  if (!Array.isArray(args) || args.length > 40) return 'Extra arguments must be a list of at most 40 items.';
  if (backend === 'ollama' && args.length) return 'Ollama\'s server takes its settings from the profile\'s fields, not from arguments; leave extra arguments empty.';
  for (const a of args) { const p = argProblem(a as string, backend); if (p) return p; }
  return undefined;
}

const quote = (a: string) => (a === '' || /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/** One line to read: the variables, then the program and its arguments. Never run as it reads. */
export function commandLine(c: Pick<ProfileCommand, 'command' | 'args' | 'env'>): string {
  return [...Object.entries(c.env).map(([k, v]) => `${k}=${quote(v)}`), quote(c.command), ...c.args.map(quote)].join(' ');
}

/** The model's name on the server: the profile's own, or one made from its name (lower case, letters, digits, dots,
 * dashes and underscores, at most 64 characters, never empty). */
export function aliasFor(p: { alias?: string; name?: string }): string {
  if (p.alias) return p.alias;
  const made = (p.name ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+/, '').slice(0, 64).replace(/[-.]+$/, '');
  return made || 'local-model';
}

/** The C2 fields a profile may set, in the order the command and the form keep them. */
export type ServerSettingsKey = 'alias' | 'projector' | 'speculative' | 'kvCacheType' | 'flashAttention' | 'noMmap' | 'batch' | 'ubatch' | 'concurrentRequests';
type CommandInput = Pick<LaunchProfile, 'backend' | 'executable' | 'model' | 'port' | 'extraArgs'> & Partial<Pick<LaunchProfile, 'name' | 'contextTokens' | 'gpuLayers' | 'devices' | ServerSettingsKey>>;

/**
 * The C2 settings as arguments, in a fixed order (the form's: Model, Memory, Speculative decoding, Throughput):
 * --alias <name> (always), --mmproj <file>, --cache-type-k <t> --cache-type-v <t>, --flash-attn <on|off|auto>,
 * --load-mode none, --spec-type <method> [--spec-draft-model <file>] [--spec-draft-n-max <n>], -b <n>, -ub <n>, -np <n>.
 * A field that is not set sends nothing, but the alias, which is always sent.
 */
export function settingsArgs(p: Omit<CommandInput, 'backend' | 'executable' | 'model' | 'port' | 'extraArgs'>): string[] {
  const args = ['--alias', aliasFor(p)];
  if (p.projector) args.push('--mmproj', p.projector);
  if (p.kvCacheType) args.push('--cache-type-k', p.kvCacheType, '--cache-type-v', p.kvCacheType);
  if (p.flashAttention) args.push('--flash-attn', p.flashAttention);
  if (p.noMmap) args.push('--load-mode', 'none');
  const sp = p.speculative;
  if (sp && sp.method !== 'none') {
    args.push('--spec-type', sp.method);
    if (sp.draftModel) args.push('--spec-draft-model', sp.draftModel);
    if (sp.draftTokens !== undefined) args.push('--spec-draft-n-max', String(sp.draftTokens));
  }
  if (p.batch !== undefined) args.push('-b', String(p.batch));
  if (p.ubatch !== undefined) args.push('-ub', String(p.ubatch));
  if (p.concurrentRequests !== undefined) args.push('-np', String(p.concurrentRequests));
  return args;
}

/** Every llama.cpp launch profile carries an explicit window (2026-11-24, "Yes, show tight"): Lattice Aspect never saves
 * or starts a llama.cpp server without one, so llama-server never picks an unjudged default window. Ollama manages its
 * own memory and its windows are not judged by the estimator, so OLLAMA_CONTEXT_LENGTH stays optional. */
export const WINDOW_REQUIRED = 'Choose a window (context size) for this profile: without one, the server picks its own window that was never checked against your card.';

/**
 * The command a startable profile runs, as an argument list. llama.cpp: llama-server -m <file> --host 127.0.0.1 --port
 * <port> -c <window> [-ngl <layers>] [--device <devices>] [the C2 settings, settingsArgs] [extra…]. Ollama: ollama
 * serve, with OLLAMA_HOST set to 127.0.0.1:<port> and OLLAMA_CONTEXT_LENGTH to the window when set (its server takes no
 * arguments for these); its models load on first use, so the model is not part of the command. Throws with the reason
 * for a profile it cannot build.
 */
export function buildCommand(p: CommandInput): ProfileCommand {
  if (!STARTABLE_KINDS.includes(p.backend)) throw new Error('This backend is linked only: Lattice Aspect does not start it.');
  if (!p.executable) throw new Error('No program is chosen for this profile.');
  const extra = argsProblem(p.extraArgs ?? [], p.backend);
  if (extra) throw new Error(extra);
  if (p.backend === 'llama-cpp') {
    if (p.contextTokens === undefined || !Number.isInteger(p.contextTokens) || p.contextTokens < 512 || p.contextTokens > 4_194_304) throw new Error(WINDOW_REQUIRED);
    const args = ['-m', p.model, '--host', '127.0.0.1', '--port', String(p.port)];
    args.push('-c', String(p.contextTokens));
    if (p.gpuLayers !== undefined) args.push('-ngl', String(p.gpuLayers));
    if (p.devices) args.push('--device', p.devices);
    args.push(...settingsArgs(p));
    args.push(...(p.extraArgs ?? []));
    return { command: p.executable, args, env: {}, line: commandLine({ command: p.executable, args, env: {} }) };
  }
  const env: Record<string, string> = { OLLAMA_HOST: `127.0.0.1:${p.port}`, ...(p.contextTokens ? { OLLAMA_CONTEXT_LENGTH: String(p.contextTokens) } : {}) };
  return { command: p.executable, args: ['serve'], env, line: commandLine({ command: p.executable, args: ['serve'], env }) };
}

// ------------------------------------------------------------------------------------------------ C2: the server settings

export const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SPEC_METHOD = /^[a-z0-9-]{1,40}$/;
const C2_KEYS: readonly ServerSettingsKey[] = Object.freeze(['alias', 'projector', 'speculative', 'kvCacheType', 'flashAttention', 'noMmap', 'batch', 'ubatch', 'concurrentRequests']);
const ggufPath = (v: unknown) => typeof v === 'string' && v.length <= 400 && !/[\0\r\n]/.test(v) && /^([A-Za-z]:[\\/]|\\\\|\/)/.test(v) && /\.gguf$/i.test(v);
const whole = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/** Plain names for the --spec-type values Agentic OS knows; any other is shown by its own name. The form shows the value
 * itself beside the name. Names only, from llama-server's own --help (build 12395): the n-gram methods are the ones its
 * --spec-ngram-* settings belong to. draft-lilicorr has no name here because the help says nothing about it. */
export const SPEC_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'draft-mtp': 'MTP (head in the model file)', 'draft-simple': 'Draft model', 'draft-dflash2': 'DFlash2', 'draft-dspark': 'DSpark', 'draft-dflash': 'DFlash', 'draft-eagle3': 'EAGLE-3',
  'ngram-simple': 'N-gram (simple)', 'ngram-map-k': 'N-gram map (k)', 'ngram-map-k4v': 'N-gram map (k4v)', 'ngram-mod': 'N-gram (mod)', 'ngram-cache': 'N-gram cache',
});

/** What a sent or stored profile's C2 fields must look like (no file or capability is read here). A backend other than
 * llama.cpp takes none of them. */
export function settingsProblems(raw: unknown, backend: BackendKind, label: string): string[] {
  const v = (raw ?? {}) as Record<string, unknown>, problems: string[] = [];
  const set = C2_KEYS.filter(k => v[k] !== undefined && v[k] !== '');
  if (backend !== 'llama-cpp') return set.length ? [`${label} does not take ${set.map(k => `"${k}"`).join(', ')} from a profile; only a llama.cpp profile has these settings.`] : [];
  if (v.alias !== undefined && v.alias !== '' && !(typeof v.alias === 'string' && ALIAS.test(v.alias))) problems.push('"alias" must be 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
  if (v.projector !== undefined && v.projector !== '' && !ggufPath(v.projector)) problems.push('"projector" must be the full path of a vision projector file (.gguf).');
  if (v.speculative !== undefined) {
    const sp = v.speculative as Record<string, unknown> | null;
    if (!sp || typeof sp !== 'object' || Array.isArray(sp)) problems.push('"speculative" must be an object with a method.');
    else {
      const method = sp.method;
      if (typeof method !== 'string' || !SPEC_METHOD.test(method)) problems.push('"speculative.method" must be none or one of the build\'s --spec-type values, such as draft-mtp.');
      if (sp.draftModel !== undefined && sp.draftModel !== '' && !ggufPath(sp.draftModel)) problems.push('"speculative.draftModel" must be the full path of a draft model file (.gguf).');
      if (sp.draftTokens !== undefined && !whole(sp.draftTokens, 1, 64)) problems.push('"speculative.draftTokens" must be a whole number from 1 to 64.');
      if (method === 'none' && ((sp.draftModel !== undefined && sp.draftModel !== '') || sp.draftTokens !== undefined)) problems.push('A draft model or a number of draft tokens needs a speculative decoding method other than none.');
    }
  }
  if (v.kvCacheType !== undefined && !(typeof v.kvCacheType === 'string' && Object.prototype.hasOwnProperty.call(KV_BYTES, v.kvCacheType))) problems.push(`"kvCacheType" must be one of ${Object.keys(KV_BYTES).join(', ')}.`);
  if (v.flashAttention !== undefined && !['on', 'off', 'auto'].includes(v.flashAttention as string)) problems.push('"flashAttention" must be on, off or auto.');
  if (v.noMmap !== undefined && typeof v.noMmap !== 'boolean') problems.push('"noMmap" must be true or false.');
  if (v.batch !== undefined && !whole(v.batch, 1, 1_048_576)) problems.push('"batch" must be a whole number from 1 to 1,048,576.');
  if (v.ubatch !== undefined && !whole(v.ubatch, 1, 1_048_576)) problems.push('"ubatch" must be a whole number from 1 to 1,048,576.');
  if (whole(v.batch, 1, 1_048_576) && whole(v.ubatch, 1, 1_048_576) && (v.ubatch as number) > (v.batch as number)) problems.push('The micro-batch ("ubatch") cannot be larger than the batch ("batch").');
  if (v.concurrentRequests !== undefined && !whole(v.concurrentRequests, 1, 64)) problems.push('"concurrentRequests" must be a whole number from 1 to 64.');
  return problems;
}

type CapabilityKey = ServerSettingsKey | 'draftModel' | 'draftTokens';
const cannot = (flag: string, what: string) => `This build of llama.cpp has no ${flag}, so ${what} cannot be set.`;

/** For each setting this build cannot take at all, the plain sentence why (the page disables the field with it). */
export function capabilityReasons(caps: LlamaCapabilities): Partial<Record<CapabilityKey, string>> {
  const has = (f: string) => caps.flags.includes(f), out: Partial<Record<CapabilityKey, string>> = {};
  if (!has('--alias')) out.alias = cannot('--alias', "the model's name on the server");
  if (!has('--mmproj')) out.projector = cannot('--mmproj', 'a vision projector');
  if (!has('--spec-type')) out.speculative = cannot('--spec-type', 'speculative decoding');
  if (!has('--spec-draft-model')) out.draftModel = cannot('--spec-draft-model', 'a draft model');
  if (!has('--spec-draft-n-max')) out.draftTokens = cannot('--spec-draft-n-max', 'the number of draft tokens');
  if (!has('--cache-type-k') || !has('--cache-type-v')) out.kvCacheType = cannot(!has('--cache-type-k') ? '--cache-type-k' : '--cache-type-v', 'the KV cache type');
  if (!caps.flashAttention) out.flashAttention = has('--flash-attn') ? 'This build of llama.cpp lists --flash-attn without on, off or auto, so flash attention cannot be set from here.' : cannot('--flash-attn', 'flash attention');
  if (!has('--load-mode')) out.noMmap = `${cannot('--load-mode', 'loading without memory mapping')}${has('--no-mmap') ? ' It lists --no-mmap, which can go in the extra arguments.' : ''}`;
  else if (caps.loadModes.length && !caps.loadModes.includes('none')) out.noMmap = 'This build of llama.cpp does not list none among its --load-mode values, so loading without memory mapping cannot be set.';
  if (!has('-b')) out.batch = cannot('-b', 'the batch size');
  if (!has('-ub')) out.ubatch = cannot('-ub', 'the micro-batch size');
  if (!has('-np')) out.concurrentRequests = cannot('-np', 'concurrent requests');
  return out;
}

/**
 * For each setting a llama.cpp profile sets (and the alias, which is always sent), a plain sentence when the build's help
 * does not list its flag or its value. Empty: the build can take every setting. A value list the help did not give
 * (specTypes or kvTypes empty while the flag is there) is not held against the profile: the build is asked, not guessed.
 */
export function capabilityProblems(p: Pick<LaunchProfile, 'backend'> & Partial<Pick<LaunchProfile, ServerSettingsKey>>, caps: LlamaCapabilities): string[] {
  if (p.backend !== 'llama-cpp') return [];
  const why = capabilityReasons(caps), out: string[] = [];
  if (why.alias) out.push(why.alias);
  if (p.projector && why.projector) out.push(why.projector);
  const sp = p.speculative;
  if (sp && sp.method !== 'none') {
    if (why.speculative) out.push(why.speculative);
    else if (caps.specTypes.length && !caps.specTypes.includes(sp.method)) out.push(`This build of llama.cpp does not list ${sp.method} among its --spec-type values (${caps.specTypes.join(', ')}), so that speculative decoding method cannot be set.`);
    if (sp.draftModel && why.draftModel) out.push(why.draftModel);
    if (sp.draftTokens !== undefined && why.draftTokens) out.push(why.draftTokens);
  }
  if (p.kvCacheType) {
    if (why.kvCacheType) out.push(why.kvCacheType);
    else if (caps.kvTypes.length && !caps.kvTypes.includes(p.kvCacheType)) out.push(`This build of llama.cpp does not list ${p.kvCacheType} among its --cache-type-k values (${caps.kvTypes.join(', ')}), so that KV cache type cannot be set.`);
  }
  if (p.flashAttention && why.flashAttention) out.push(why.flashAttention);
  if (p.noMmap && why.noMmap) out.push(why.noMmap);
  if (p.batch !== undefined && why.batch) out.push(why.batch);
  if (p.ubatch !== undefined && why.ubatch) out.push(why.ubatch);
  if (p.concurrentRequests !== undefined && why.concurrentRequests) out.push(why.concurrentRequests);
  return out;
}

/**
 * A catalog profile's settings (shared/local-catalog.ts) as a launch profile's fields. The catalog's speculative methods
 * map onto the build's names (mtp → draft-mtp, draft → draft-simple, none → none). A catalog profile says only whether it
 * wants a vision projector (projector: true); that cannot name a file, so nothing is mapped and the person chooses the
 * file. A figure outside what a launch profile takes (a window under 512 or over 4,194,304 tokens, more than 64
 * concurrent requests) is left out rather than changed.
 */
export function settingsFromCatalog(s: ProfileSettings): Partial<LaunchProfileInput> {
  const out: Partial<LaunchProfileInput> = {};
  if (s.contextTokens !== undefined && whole(s.contextTokens, 512, 4_194_304)) out.contextTokens = s.contextTokens;
  if (s.gpuLayers !== undefined) out.gpuLayers = s.gpuLayers;
  if (s.kvCacheType !== undefined) out.kvCacheType = s.kvCacheType;
  if (s.flashAttention !== undefined) out.flashAttention = s.flashAttention;
  if (s.batch !== undefined) out.batch = s.batch;
  if (s.ubatch !== undefined) out.ubatch = s.ubatch;
  if (s.concurrentRequests !== undefined && whole(s.concurrentRequests, 1, 64)) out.concurrentRequests = s.concurrentRequests;
  if (s.speculative) {
    const method = { mtp: 'draft-mtp', draft: 'draft-simple', none: 'none' }[s.speculative.method];
    out.speculative = { method, ...(s.speculative.draftTokens !== undefined && method !== 'none' ? { draftTokens: s.speculative.draftTokens } : {}) };
  }
  if (s.extraArgs?.length) out.extraArgs = [...s.extraArgs];
  return out;
}
