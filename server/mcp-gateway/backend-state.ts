import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod/v4';
import type { Backend } from './backend.js';
import { iso } from './contracts.js';
import { resolveInstallChannel, v2ChannelPaths } from '../../shared/install-channel.js';

/**
 * Whether this gateway can read from the service with its key, for the install's check (review of
 * claude/upgrade-sec-reads, finding 5, 2026-11-10). After an install the gateway that was already running kept working
 * as far as a connection to its port could tell, while its reads failed. So the gateway says, in a small file of its own,
 * whether the service on its backend port proves it holds the delivery key (lib/delivery-proof.ts): it asks every three
 * seconds while the answer is anything else, and every fifteen after, and writes each answer with the time. The question
 * sends no key. A gateway from before this never writes the file, which is how the install tells it needs a restart.
 *
 * Where: <home>/.agentic-os/gateway-backend.json, beside gateway-status.json (status.ts); AOS_GATEWAY_BACKEND names
 * another file (tests, stand-ins). Never under %LOCALAPPDATA%. scripts/release-restart.mjs reads it, in exactly this shape,
 * and so does the app's Health list (health/checks.ts, "Gateway reads"; second review, item 2).
 *
 * It is advice and nothing more (second review, item 9): the folder is the owner's, but anything running as the owner can
 * write it. A forged or stale "proven" makes the install and the Health list report a working gateway; a clock stepped
 * back can make a fresh check look old. Nothing in it decides whether a key is sent: each request asks the service again.
 */
export const GATEWAY_BACKEND_ENV = 'AOS_GATEWAY_BACKEND';
export function gatewayBackendFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[GATEWAY_BACKEND_ENV];
  if (named && path.isAbsolute(named)) return path.resolve(named);
  if (resolveInstallChannel({ env }) === 'v2') return v2ChannelPaths(env).gatewayBackend;
  return path.join(os.homedir(), '.agentic-os', 'gateway-backend.json');
}

export const backendStateSchema = z.object({
  version: z.literal(1),
  pid: z.number().int().positive().safe(),
  /** This gateway's own port, and the service's port it asks. */
  port: z.number().int().min(1).max(65535),
  backend: z.number().int().min(1).max(65535),
  /** Backend.proofState: older = a build from before the proof (its route answers 404); silent = no answer in time. */
  state: z.enum(['proven', 'older', 'refused', 'absent', 'silent', 'unavailable']),
  checkedAt: iso,
  /** When the state last changed. */
  since: iso,
}).strict();
export type BackendState = z.infer<typeof backendStateSchema>;

export interface WatchOptions {
  backend: Pick<Backend, 'proofState' | 'origin'>;
  port: number;
  file?: string;
  /** While the answer is not a proof, and after it. */
  fastMs?: number;
  slowMs?: number;
  now?: () => number;
}

/** Asks and writes now, then on its own schedule until stopped. Never throws; a file that cannot be written is simply not written. */
export function watchBackend(options: WatchOptions): { check(): Promise<BackendState | undefined>; stop(): void } {
  const file = options.file ?? gatewayBackendFile(), now = options.now ?? Date.now;
  const backendPort = Number(new URL(options.backend.origin).port);
  let last: BackendState | undefined, timer: NodeJS.Timeout | undefined, stopped = false, running: Promise<BackendState | undefined> | undefined;
  const check = (): Promise<BackendState | undefined> => (running ??= (async () => {
    try {
      const state = await options.backend.proofState(AbortSignal.timeout(10_000)).catch(() => 'unavailable' as const), at = new Date(now()).toISOString();
      const next = backendStateSchema.parse({ version: 1, pid: process.pid, port: options.port, backend: backendPort, state, checkedAt: at, since: last?.state === state ? last.since : at });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(next) + '\n');
      try { fs.renameSync(temporary, file); } catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
      last = next;
      return next;
    } catch { return undefined; }
    finally { running = undefined; }
  })());
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => void check().then(schedule), last?.state === 'proven' ? options.slowMs ?? 15_000 : options.fastMs ?? 3000);
    timer.unref?.();
  };
  void check().then(schedule);
  return { check, stop: () => { stopped = true; clearTimeout(timer); } };
}

/** The state as written, or undefined when there is none in exactly this shape. Freshness is the reader's to judge. */
export function readBackendState(file: string = gatewayBackendFile()): BackendState | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const parsed = backendStateSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}
