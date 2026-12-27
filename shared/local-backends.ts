/**
 * Local model backends as detected on this PC (upgrade plan 4.2, 2026-11-10; docs/research/local-backends-windows.md
 * §3 and §5). The catalog is server/local/backends.ts; the detection, server/local/detect.ts. Shown only: the app
 * installs nothing, and a server found running in WSL or Docker is linked, never replaced.
 */

export type BackendKind = 'llama-cpp' | 'ollama' | 'lm-studio' | 'strata' | 'vllm' | 'openai';

/** One model as a running backend lists it. Only what the backend said; nothing is filled in. */
export interface DetectedModel {
  id: string;
  sizeBytes?: number;
  quantization?: string;
  parameters?: number;
  /** The most the model was trained for (llama.cpp n_ctx_train, LM Studio max_context_length). */
  contextMax?: number;
  /** The window the server serves now (llama.cpp /props, Strata meta.n_ctx, vLLM max_model_len, Ollama /api/ps). */
  contextServed?: number;
  loaded?: boolean;
  /** Ollama: a hosted model behind the local port. Local promises the work stays on the PC, so it is never offered. */
  remote?: boolean;
}

export type BackendOrigin = 'native' | 'wsl' | 'docker' | 'unknown';

/** A loopback port that answered and was told to be this backend. */
export interface BackendPort {
  host: string;
  port: number;
  origin: BackendOrigin;
  /** Which process holds the port, the container that publishes it, or why the origin is inferred. */
  originDetail?: string;
  /** The listener is bound to every address (0.0.0.0 or ::), so other machines on the network may reach it too. */
  reachableFromNetwork?: boolean;
  asksForKey?: boolean;
  /** A configured endpoint (data/config.json) at this address. */
  endpoint?: { id: string; label: string };
  models: DetectedModel[];
  modelsError?: string;
}

export interface BackendRow {
  kind: BackendKind;
  label: string;
  /** The research's staging (§5): llama.cpp the first guided install, Ollama the second, the rest linked servers. */
  role: 'first' | 'second' | 'linked';
  /** null: could not be told (vLLM inside WSL is never looked for: that would start the distribution). */
  installed: boolean | null;
  where: string[];
  running: boolean;
  processes: Array<{ name: string; pid: number }>;
  ports: BackendPort[];
  install: { line: string; url?: string; nativeWindows: boolean };
  note?: string;
  /** Builds Agentic OS installed (cockpit plan C4), each its program's full path and a label such as "llama.cpp b7136
   * (Vulkan), installed by Agentic OS". Offered to the profile form beside `where`. */
  managed?: Array<{ path: string; label: string }>;
}

export interface WslDistro { name: string; state: string; version: number | null; isDefault: boolean }
export interface DockerContainer { name: string; image: string; state: string; ports: Array<{ hostIp: string; hostPort: number; containerPort: number }> }

export interface DetectionReport {
  at: string;
  tookMs: number;
  backends: BackendRow[];
  wsl: { present: boolean; distros: WslDistro[]; note?: string };
  docker: { present: boolean; engineRunning: boolean; containers: DockerContainer[]; note?: string };
  /** Configured endpoints that did not answer, or answered as nothing the catalog knows. */
  configured: Array<{ id: string; label: string; host: string; answering: boolean }>;
  /** Every address asked, and what came of it. */
  probed: Array<{ host: string; port: number; from: string; result: string }>;
  notes: string[];
}

/** The models a fit can be asked about: from running backends, local only, each with its backend and port. */
export function pickableModels(report: Pick<DetectionReport, 'backends'>): Array<{ key: string; backend: string; host: string; model: DetectedModel }> {
  const out: Array<{ key: string; backend: string; host: string; model: DetectedModel }> = [];
  for (const b of report.backends) for (const p of b.ports) for (const m of p.models) if (!m.remote) out.push({ key: `${b.kind}|${p.host}:${p.port}|${m.id}`, backend: b.label, host: `${p.host}:${p.port}`, model: m });
  return out;
}
