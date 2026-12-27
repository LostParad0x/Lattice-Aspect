import { z } from 'zod';

/**
 * Wire protocol version for `lattice-terminal-host` IPC and `terminal-host.key` descriptors.
 * Bump whenever operations or request/response fields change so a new build never adopts an older build's host.
 */
export const TERMINAL_HOST_PROTOCOL_VERSION = 2 as const;
export const TERMINAL_HOST_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const TERMINAL_HOST_MAX_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
export const TERMINAL_HOST_SCROLLBACK_CHARS = 512 * 1024;
export const TERMINAL_HOST_MAX_INPUT_CHARS = 64 * 1024;

/**
 * Builds the user shell environment for both in-process and hosted terminals: preserves the person's full
 * environment while stripping Electron's switches, service-internal settings, host IPC auth variables, and NODE_OPTIONS.
 */
export function buildTerminalShellEnv(sourceEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (/^(ELECTRON_|AGENTIC_OS_|LATTICE_TERMINAL_HOST_)/i.test(k) || k === 'NODE_OPTIONS') continue;
    env[k] = v;
  }
  env.TERM_PROGRAM = 'AgenticOS';
  return env;
}

const NonEmptyString = z.string().trim().min(1);
const PositiveId = z.number().int().min(1).max(2_147_483_647);

export const TerminalHostRequestSchemas = {
  hello: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('hello'),
    authToken: z.string().min(32),
    clientId: NonEmptyString,
    deferControllerClaim: z.boolean().optional(),
    controllerPid: z.number().int().min(1).optional(),
    controllerCreatedAt: NonEmptyString.optional(),
    controllerExecutable: NonEmptyString.optional(),
  }).strict(),
  claimChallenge: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('claimChallenge'),
  }).strict(),
  claimController: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('claimController'),
    controllerPid: z.number().int().min(1).optional(),
    controllerCreatedAt: NonEmptyString.optional(),
    controllerExecutable: NonEmptyString.optional(),
    challengeNonce: z.string().regex(/^[0-9a-f]{32,128}$/i).optional(),
  }).strict(),
  detachForRestart: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('detachForRestart'),
    graceMs: z.number().int().min(200).max(600_000).optional(),
  }).strict(),
  ping: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('ping'),
  }).strict(),
  open: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('open'),
    sessionId: NonEmptyString,
    cwd: NonEmptyString,
    shell: NonEmptyString.optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cols: z.number().int().min(2).max(500).default(100),
    rows: z.number().int().min(1).max(300).default(30),
  }).strict(),
  write: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('write'),
    sessionId: NonEmptyString,
    data: z.string().max(TERMINAL_HOST_MAX_INPUT_CHARS),
  }).strict(),
  resize: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('resize'),
    sessionId: NonEmptyString,
    cols: z.number().int().min(2).max(500),
    rows: z.number().int().min(1).max(300),
  }).strict(),
  attach: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('attach'),
    sessionId: NonEmptyString,
  }).strict(),
  detach: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('detach'),
    sessionId: NonEmptyString,
  }).strict(),
  end: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('end'),
    sessionId: NonEmptyString,
  }).strict(),
  list: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('list'),
  }).strict(),
  shutdown: z.object({
    protocolVersion: z.literal(TERMINAL_HOST_PROTOCOL_VERSION),
    id: PositiveId,
    op: z.literal('shutdown'),
  }).strict(),
} as const;

export const TerminalHostRequestSchema = z.discriminatedUnion('op', [
  TerminalHostRequestSchemas.hello,
  TerminalHostRequestSchemas.claimChallenge,
  TerminalHostRequestSchemas.claimController,
  TerminalHostRequestSchemas.detachForRestart,
  TerminalHostRequestSchemas.ping,
  TerminalHostRequestSchemas.open,
  TerminalHostRequestSchemas.write,
  TerminalHostRequestSchemas.resize,
  TerminalHostRequestSchemas.attach,
  TerminalHostRequestSchemas.detach,
  TerminalHostRequestSchemas.end,
  TerminalHostRequestSchemas.list,
  TerminalHostRequestSchemas.shutdown,
]);
export type TerminalHostRequest = z.infer<typeof TerminalHostRequestSchema>;

export interface TerminalHostSessionInfo {
  readonly sessionId: string;
  readonly cwd: string;
  readonly shell: string;
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly live: boolean;
  readonly exitCode?: number;
  readonly nativeExitObserved?: boolean;
  readonly hasJobCustody?: boolean;
  readonly createdAt: string;
  readonly endedAt?: string;
}

export interface TerminalHostResponse {
  readonly protocolVersion: typeof TERMINAL_HOST_PROTOCOL_VERSION;
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface TerminalHostEventFrame {
  readonly protocolVersion: typeof TERMINAL_HOST_PROTOCOL_VERSION;
  readonly event: 'pty_out' | 'pty_exit';
  readonly sessionId: string;
  readonly data?: string;
  readonly exitCode?: number;
}

export interface TerminalHostTelemetry {
  readonly backend: 'terminal-host' | 'in-process-fallback';
  readonly custodyMode: 'win32-job' | 'posix-pgid' | 'in-process-fallback';
  readonly hostPid?: number;
  readonly nativeStderrCount: number;
  readonly attachConsoleErrorCount: number;
  readonly nativeStderrTail: readonly string[];
  readonly fallbackReason?: string;
  readonly survivesServiceRestart?: boolean;
  readonly reattached?: boolean;
}
