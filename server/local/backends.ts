import type { BackendKind, BackendRow } from '../../shared/local-backends.js';

/**
 * The catalog of local model backends (upgrade plan 4.2, 2026-11-10), each with how it is found on Windows and how a
 * person installs it. From docs/research/local-backends-windows.md §3; FROM-DOCS facts are its references, INFERRED
 * ones are marked. Install places are written with %VARIABLES% and expanded on the PC that reads them: no drive, folder
 * or server of the owner's is assumed. The app installs nothing: a row that is not installed shows its one line and its
 * link, and a server already running in WSL or Docker is linked, never replaced.
 */

export interface BackendSpec {
  kind: BackendKind;
  label: string;
  role: BackendRow['role'];
  /** Executable names looked for on PATH. */
  binaries: string[];
  /** Usual install places, with %VARIABLES%. */
  places: string[];
  /** Folders whose sub-folders starting with `prefix` hold `file` (a versioned or winget-packaged install). */
  nested: Array<{ dir: string; prefix: string; file: string }>;
  /** Process image names, as tasklist prints them. */
  processes: string[];
  /** The ports it listens on by default, on 127.0.0.1. */
  ports: number[];
  health: string;
  models: string;
  /** A container image naming it, for a server running in Docker. */
  image?: RegExp;
  install: BackendRow['install'];
  note?: string;
  /** Launch profiles (upgrade plan 4.4): Agentic OS may start it natively on Windows from a profile, running its program
   * directly with an argument list (shared/local-profiles.ts buildCommand). Absent: linked only, never started or stopped. */
  startNative?: true;
}

export const BACKENDS: readonly BackendSpec[] = Object.freeze([
  {
    kind: 'llama-cpp', label: 'llama.cpp server', role: 'first',
    binaries: ['llama-server.exe'],
    places: ['%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\llama-server.exe'],
    nested: [{ dir: '%LOCALAPPDATA%\\Microsoft\\WinGet\\Packages', prefix: 'ggml.llamacpp', file: 'llama-server.exe' }],
    processes: ['llama-server.exe'],
    // 9931 since recent builds (its --help); 8080 in older ones (FROM-DOCS [L1])
    ports: [9931, 8080], health: '/health', models: '/v1/models', image: /llama\.?cpp|llama-server/i, startNative: true,
    install: { line: 'Run winget install llama.cpp, or unzip a release build (the Vulkan build runs on AMD and NVIDIA cards). No administrator rights, no service.', url: 'https://github.com/ggml-org/llama.cpp/releases', nativeWindows: true },
  },
  {
    kind: 'ollama', label: 'Ollama', role: 'second',
    binaries: ['ollama.exe'],
    // its own installer's place (FROM-DOCS [O1]); AMD's Adrenalin AI Bundle installs it here (research §2)
    places: ['%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe', '%LOCALAPPDATA%\\AMD\\AI_Bundle\\Ollama\\ollama.exe'],
    nested: [],
    processes: ['ollama.exe', 'ollama app.exe'],
    ports: [11434], health: '/api/tags', models: '/api/tags', image: /ollama/i, startNative: true,
    install: { line: 'Run OllamaSetup.exe from its site: it installs for your user, without administrator rights.', url: 'https://ollama.com/download/windows', nativeWindows: true },
  },
  {
    kind: 'lm-studio', label: 'LM Studio', role: 'linked',
    binaries: ['lms.exe'],
    places: ['%USERPROFILE%\\.lmstudio\\bin\\lms.exe', '%LOCALAPPDATA%\\Programs\\LM Studio\\LM Studio.exe', '%ProgramFiles%\\LM Studio\\LM Studio.exe'],
    nested: [],
    processes: ['LM Studio.exe', 'lms.exe', 'llmster.exe'],
    ports: [1234], health: '/v1/models', models: '/api/v1/models',
    install: { line: 'Install LM Studio from its site and start its server (Developer › Start server, or lms server start). Its licence does not let Lattice Aspect ship it, so the app only links to it.', url: 'https://lmstudio.ai/download', nativeWindows: true },
  },
  {
    kind: 'strata', label: 'Strata', role: 'linked',
    binaries: ['strata.exe', 'strata-desktop.exe'],
    // the per-user setup's folder is INFERRED; the engine's folder is FROM-DOCS [S1] [S2]
    places: ['%LOCALAPPDATA%\\Programs\\Strata\\strata-desktop.exe'],
    nested: [{ dir: '%LOCALAPPDATA%\\Strata\\components\\engine', prefix: '', file: 'strata.exe' }],
    processes: ['strata.exe', 'strata-desktop.exe'],
    ports: [8080], health: '/health', models: '/v1/models',
    install: { line: 'Run its Windows setup (per user, no administrator rights); on first start it downloads the engine for your card. It runs its own model families only.', url: 'https://github.com/Niko1221/Strata/releases', nativeWindows: true },
  },
  {
    kind: 'vllm', label: 'vLLM', role: 'linked',
    binaries: [], places: [], nested: [], processes: [],
    // vllm serve's default port (INFERRED: the research did not check it)
    ports: [8000], health: '/health', models: '/v1/models', image: /vllm/i,
    install: { line: 'No native Windows build: run it yourself in WSL or Docker, and Lattice Aspect links to the port it publishes.', url: 'https://docs.vllm.ai/en/latest/getting_started/installation/gpu/', nativeWindows: false },
    note: 'Inside WSL it is not looked for: listing a distribution\'s programs would start it.',
  },
  {
    kind: 'openai', label: 'Any OpenAI-compatible server', role: 'linked',
    binaries: [], places: [], nested: [], processes: [],
    ports: [], health: '/v1/models', models: '/v1/models',
    install: { line: 'Any server on this PC that answers /v1/models. Add its address to "local.endpoints" in data/config.json and it is checked with the others.', nativeWindows: true },
  },
]);

/** Every default port in the catalog, once each. */
export const DEFAULT_PORTS: readonly number[] = Object.freeze([...new Set(BACKENDS.flatMap(b => b.ports))]);

/** "%LOCALAPPDATA%\x" with this PC's variables; undefined when a variable is not set (nothing is assumed in its place). */
export function expandPlace(place: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const out = place.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (_, name: string) => {
    const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
    const v = key ? env[key] : undefined;
    if (!v) { missing = true; return ''; }
    return v;
  });
  return missing ? undefined : out;
}
