import { approvalToken, request } from '../api';

export interface AgentsStorageStatus {
  readonly backend: 'json' | 'sqlite';
  readonly authoritativeStore: 'legacy-json' | 'sqlite' | 'refused-rollback';
  readonly rollbackRefusedReason?: string;
  readonly cutoverSnapshotPath?: string;
  readonly lastExportAt?: string;
  readonly readOnly: boolean;
  readonly canExport: boolean;
  readonly identityHolds?: readonly string[];
  readonly exportEndpoint: string;
  readonly exportCommand: string;
}

export interface AgentsStorageStatusResponse {
  readonly readOnly: string | null;
  readonly storage: AgentsStorageStatus;
}

export interface AgentsSqliteExportResponse {
  readonly ok: boolean;
  readonly reloaded: boolean;
  readonly readOnly: string | null;
  readonly storage: AgentsStorageStatus;
  readonly export: {
    readonly exportedAt: string;
    readonly outputPath: string;
    readonly sha256: string;
    readonly legacySessionsCount: number;
    readonly agentsCount: number;
    readonly sessionsCount: number;
    readonly verifiedOnDisk: boolean;
  };
}

export function fetchAgentsStorageStatus(): Promise<AgentsStorageStatusResponse> {
  return request<AgentsStorageStatusResponse>('GET', '/api/managed/storage-status');
}

export async function exportAgentsSqliteToJson(): Promise<AgentsSqliteExportResponse> {
  const token = await approvalToken();
  return request<AgentsSqliteExportResponse>('POST', '/api/managed/export-sqlite', { liveRollback: true }, {
    'x-agentic-os-approval': token,
  });
}
