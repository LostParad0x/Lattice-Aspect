import type {
  HeadlessHostCapabilities,
  HeadlessHostPairingRecord,
  HeadlessHostStatusSummary,
  HeadlessHostTransport,
} from '@shared/native-architecture-contracts';
import type { AllowedBackend } from '@shared/runtime-contract-v2';

export type HeadlessHostConnectivity =
  | 'online'
  | 'disconnected'
  | 'unknown'
  | 'unreachable'
  | 'degraded'
  | 'revoked';

export interface HeadlessHostStateEntry extends HeadlessHostPairingRecord {
  readonly connectivity: HeadlessHostConnectivity;
  readonly hasActiveSession: boolean;
  readonly readOnly?: boolean;
  readonly isStandIn?: boolean;
}

export type HeadlessOperationEventType =
  | 'accepted'
  | 'started'
  | 'stdout'
  | 'stderr'
  | 'progress'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'termination_uncertain';

export type HeadlessOperationState =
  | 'submitting'
  | 'starting'
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'uncertain_unreachable'
  | 'termination_uncertain'
  | 'not_received';

export interface HeadlessOperationJournalEvent {
  readonly operationId: string;
  readonly seq: number;
  readonly at: string;
  readonly type: HeadlessOperationEventType;
  readonly payload?: unknown;
}

export interface HeadlessOperationRecord {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly fencingEpoch: number;
  readonly mutating: boolean;
  readonly state: HeadlessOperationState;
  readonly lastSeq: number;
  readonly events: readonly HeadlessOperationJournalEvent[];
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HeadlessHostCoordinatorStatus {
  readonly summary: HeadlessHostStatusSummary;
  readonly hosts: readonly HeadlessHostStateEntry[];
  readonly operations: readonly HeadlessOperationRecord[];
}

export interface HeadlessHostStatusResult {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly status?: HeadlessHostCoordinatorStatus;
}

export interface HeadlessHostsListResponse {
  readonly enabled: boolean;
  readonly hosts: readonly HeadlessHostStateEntry[];
  readonly remoteInfraDeployed: false;
}

export interface PairHeadlessHostInput {
  readonly hostId?: string;
  readonly label: string;
  readonly endpoint: string;
  readonly pairingKey: string;
  readonly allowedRoots: readonly string[];
  readonly transport?: HeadlessHostTransport;
  readonly tokenTtlSeconds?: number;
}

export interface PairHeadlessHostResponse {
  readonly host: HeadlessHostPairingRecord;
  readonly capabilities: HeadlessHostCapabilities;
}

export interface RevokeHeadlessHostResponse {
  readonly host: HeadlessHostPairingRecord;
  readonly remoteNotified: boolean;
}

export interface BumpHostEpochResponse {
  readonly hostId: string;
  readonly fencingEpoch: number;
}

export interface DisconnectHostResponse {
  readonly hostId: string;
  readonly transitionedOperationIds?: readonly string[];
  readonly markedUncertainCount?: number;
  readonly affectedOperationIds?: readonly string[];
}

export interface ReconnectHostInput {
  readonly endpoint?: string;
  readonly pairingKey?: string;
  readonly tokenTtlSeconds?: number;
}

export interface ReconnectHostResponse {
  readonly hostId: string;
  readonly reconciledCount: number;
  readonly replayedEventCount?: number;
  readonly resolvedNotReceivedIds?: readonly string[];
  readonly stillUncertainIds?: readonly string[];
  readonly stillUncertainCount?: number;
  readonly hostOnline?: boolean;
  readonly mode?: 'active_session' | 'recovery_only' | 'session_reattached';
  readonly executionRestored?: boolean;
  readonly fencingEpoch?: number;
  readonly completedCount?: number;
  readonly failedCount?: number;
  readonly stoppedCount?: number;
  readonly notReceivedCount?: number;
}

export interface StopRemoteOperationResponse {
  readonly operationId?: string;
  readonly status?: string;
  readonly stopped: boolean;
  readonly verified?: boolean;
  readonly identityVerified: boolean;
  readonly reason: string;
  readonly operation: HeadlessOperationRecord;
}

/** Selected execution target: local PC default or a paired headless execution host (`host:<id>`). */
export type ExecutionHostTarget = 'local' | `host:${string}`;

export interface HostSecurityBoundaryItem {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export const HEADLESS_HOST_SECURITY_BOUNDARY: readonly HostSecurityBoundaryItem[] = [
  {
    id: 'zero-ambient-credentials',
    label: 'Zero ambient credentials',
    detail: 'Your notes folder, ~/.ssh, ~/.claude, ~/.codex, page.key and the secret store are never passed on.',
  },
  {
    id: 'allowlisted-scope',
    label: 'Explicit allowlist only',
    detail: 'Only explicitly paired worktree roots and allowlisted task environment keys are permitted.',
  },
  {
    id: 'epoch-custody',
    label: 'Conversation limits and programs',
    detail: 'Older conversations and removed access keys are refused. Before stopping a program on another PC, the app checks it’s the right one.',
  },
  {
    id: 'no-coolify',
    label: 'Coolify never used',
    detail: 'The other PC runs a small program of its own. Nothing is ever deployed through Coolify.',
  },
  {
    id: 'macos-untested',
    label: 'macOS untested',
    detail: 'Tested on Windows and Linux (WSL). Not tested on macOS.',
  },
];

export const HEADLESS_HOST_TRANSPORTS: ReadonlyArray<{ value: HeadlessHostTransport; label: string }> = [
  { value: 'stdio_loopback', label: 'This PC (stdio / HTTP)' },
  { value: 'local_pipe', label: 'Local named pipe (Windows)' },
  { value: 'local_uds', label: 'Local Unix socket (Linux / WSL)' },
  { value: 'ssh_tunnel', label: 'SSH tunnel' },
  { value: 'mtls_tcp', label: 'Encrypted connection (mTLS)' },
];

export function formatHeadlessTransport(transport: HeadlessHostTransport): string {
  switch (transport) {
    case 'stdio_loopback': return 'Local loopback';
    case 'local_pipe': return 'Local named pipe';
    case 'local_uds': return 'Local Unix socket';
    case 'ssh_tunnel': return 'SSH tunnel';
    case 'mtls_tcp': return 'Authorized mTLS TCP';
    default: return transport;
  }
}
