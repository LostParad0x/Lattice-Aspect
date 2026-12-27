import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';
import { ALL_TOOL_NAMES, inputs, iso, outputs, toolName } from './contracts.js';
import type { Registry } from './security.js';
import { resolveInstallChannel, v2ChannelPaths } from '../../shared/install-channel.js';

/**
 * What the gateway says about itself for the app's health list (upgrade plan 1.7, 2026-11-10).
 *
 * The gateway is the one process that loads the key registry: security.ts reads it on every check. The app's service
 * never opens that file, because it holds every client's token hash. So the gateway publishes, in a small file of its
 * own, the two things the health list needs from the registry and nothing else: each client's id and when its key
 * lapses (`clientExpiries`: a client that was revoked is left out), and since 4b.3 its scope names, which the Connections
 * panel says in plain words (names from the fixed tool list, nothing secret). With them it says that it runs (its process, its
 * port, when it started), which tool contracts it was built with, and whether its own code changed on disk since it
 * started, which is how a gateway left running across an install is told from one on the installed build.
 *
 * The file is written whole and renamed into place when the gateway starts and every five minutes after, so a key that
 * was rotated shows within that time and a gateway that is gone stops being believed (GATEWAY_STATUS_FRESH_MS). The
 * reader takes it only in exactly this shape (the schema is strict: a file with any other field is no status), so no
 * hash, token or path can reach the health list through it whatever is written there.
 *
 * Where: <home>/.agentic-os/gateway-status.json, beside the leases folder and the install's marker. Never under
 * %LOCALAPPDATA%, which the Claude desktop app redirects for the sessions it starts. AOS_GATEWAY_STATUS names another
 * file (tests, stand-ins).
 */
export const GATEWAY_STATUS_ENV = 'AOS_GATEWAY_STATUS';
export const GATEWAY_STATUS_EVERY_MS = 5 * 60_000;
/** Two writes missed and a little more: older than this, the gateway that wrote it is not publishing any more. */
export const GATEWAY_STATUS_FRESH_MS = 12 * 60_000;

export function gatewayStatusFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[GATEWAY_STATUS_ENV];
  if (named && path.isAbsolute(named)) return path.resolve(named);
  if (resolveInstallChannel({ env }) === 'v2') return v2ChannelPaths(env).gatewayStatus;
  return path.join(os.homedir(), '.agentic-os', 'gateway-status.json');
}

// scopes (upgrade plan 4b.3, 2026-11-10): the client's tool names, so the Connections panel can say what each assistant
// may do. Names from the fixed list only, never a hash or token; optional, so a status from an earlier gateway still reads.
const clientExpiry = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), expiresAt: iso, scopes: z.array(toolName).max(ALL_TOOL_NAMES.length).optional() }).strict();
export type ClientExpiry = z.infer<typeof clientExpiry>;
export const gatewayStatusSchema = z.object({
  version: z.literal(1), writtenAt: iso, startedAt: iso, pid: z.number().int().positive().safe(), port: z.number().int().min(1).max(65535),
  /** The tool contracts this gateway was built with (contractStamp). */
  contracts: z.string().regex(/^[a-f0-9]{16}$/),
  /** Its own code on disk is no longer what it started from: it runs an older build until it is restarted. */
  codeChanged: z.boolean(),
  /** Absent when the registry could not be read at this write. */
  clients: z.array(clientExpiry).max(128).optional(),
}).strict();
export type GatewayStatus = z.infer<typeof gatewayStatusSchema>;

/** All the app may know of the registry: ids, expiry times and scope names, taken field by field. Revoked clients are left out. */
export function clientExpiries(registry: Registry): ClientExpiry[] {
  return registry.clients.filter((c) => !c.revokedAt).map((c) => ({ id: c.id, expiresAt: c.expiresAt, scopes: [...c.scopes] }));
}

let contracts: string | undefined;
/**
 * One short stamp of every tool's input and result shape, as server.ts advertises them. The gateway publishes its own
 * and the service works out the same from the build it runs: two different stamps are two different builds, which is
 * when an answer can fail as BACKEND_INVALID (docs/MCP-GATEWAY.md, "Compatibility").
 */
export function contractStamp(): string {
  contracts ??= createHash('sha256').update(JSON.stringify([...ALL_TOOL_NAMES].sort().map((name) => [name, z.toJSONSchema(inputs[name], { target: 'draft-7', io: 'input' }), z.toJSONSchema(outputs[name], { target: 'draft-7' })]))).digest('hex').slice(0, 16);
  return contracts;
}

/** The gateway's own code as it is on disk now: its folder's source files, by name and content. Undefined when unreadable. */
export function codeStamp(dir: string = path.dirname(fileURLToPath(import.meta.url))): string | undefined {
  try {
    const hash = createHash('sha256');
    for (const name of fs.readdirSync(dir).filter((n) => /\.(ts|js|json)$/.test(n) && !/\.d\.ts$/.test(n)).sort()) hash.update(name).update('\0').update(fs.readFileSync(path.join(dir, name))).update('\0');
    return hash.digest('hex').slice(0, 16);
  } catch { return undefined; }
}

export interface GatewayStatusOptions {
  port: number;
  /** The registry as the gateway's own check reads it (Credentials.read). */
  registry: () => Registry;
  file?: string;
  everyMs?: number;
  now?: () => number;
  codeDir?: string;
}

/**
 * Publishes the status now and every five minutes until stopped. It never throws and never logs a path: a status that
 * cannot be written is simply not published, and the health list then says the gateway's keys are not known.
 */
export function publishGatewayStatus(options: GatewayStatusOptions): { write(): boolean; stop(): void } {
  const file = options.file ?? gatewayStatusFile(), now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString(), startedFrom = codeStamp(options.codeDir);
  const write = (): boolean => {
    try {
      let clients: ClientExpiry[] | undefined;
      try { clients = clientExpiries(options.registry()); } catch { clients = undefined; }
      const current = codeStamp(options.codeDir);
      const status = gatewayStatusSchema.parse({ version: 1, writtenAt: new Date(now()).toISOString(), startedAt, pid: process.pid, port: options.port, contracts: contractStamp(), codeChanged: !!startedFrom && !!current && current !== startedFrom, ...(clients ? { clients } : {}) });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(status) + '\n', { mode: 0o600 });
      try { fs.renameSync(temporary, file); } catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
      return true;
    } catch { return false; }
  };
  write();
  const timer = setInterval(write, options.everyMs ?? GATEWAY_STATUS_EVERY_MS);
  timer.unref?.();
  return { write, stop: () => clearInterval(timer) };
}

/** The status as published, or undefined when there is none in exactly the published shape. Freshness is the reader's to judge. */
export function readGatewayStatus(file: string = gatewayStatusFile()): GatewayStatus | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    const parsed = gatewayStatusSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}
