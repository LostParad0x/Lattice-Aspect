import { approvalToken, request } from '../api';
import type { SetupStatus, SetupVaultInput, SetupVaultResult } from '@shared/setup';
import type { BeginnerView } from '@shared/beginner';

/**
 * The first-run setup's routes (upgrade plan 5.3, server/setup/routes.ts). Its two changes carry this start's approval
 * token, like every confirmation; a refused change is never replayed, a fresh token applies only to the next deliberate
 * save. The first project goes through the existing projects route (api.createProject). Vault settings (client/src/vault)
 * posts its saves the same way.
 */
let approval: string | undefined;
export async function approved<T>(url: string, data: unknown): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}

export const setupApi = {
  checkGit: () => approved<{ gitAvailable: boolean; gitProblem?: string }>('/api/setup/check-git', {}),
  enableGuide: (confirm = false) => approved<BeginnerView | { needsConfirmation: true }>('/api/setup/enable-guide', confirm ? { confirm: true } : {}),
  status: () => request<SetupStatus>('GET', '/api/setup'),
  saveVault: (input: SetupVaultInput) => approved<SetupVaultResult>('/api/setup/vault', input),
  // beginner: the beginner's view, when this ending turned it on (a fresh start's first ending, upgrade plan 5.4)
  end: (outcome: 'finished' | 'dismissed') => approved<SetupStatus & { beginner?: BeginnerView }>('/api/setup/state', { outcome }),
};
