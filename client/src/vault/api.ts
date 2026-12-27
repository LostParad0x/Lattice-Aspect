import { request } from '../api';
import { approved } from '../setup/api';
import type { VaultSetupSaveInput, VaultSetupSaveResult, VaultSetupStatus } from '@shared/vault-setup';

/**
 * Vault settings' routes (upgrade plan 2.6, server/vault/setup-routes.ts). A save carries this start's approval token,
 * like the first-run setup's; a refused save is never replayed.
 */
export const vaultSetupApi = {
  status: () => request<VaultSetupStatus>('GET', '/api/vault/setup'),
  save: (input: VaultSetupSaveInput) => approved<VaultSetupSaveResult>('/api/vault/setup', input),
};
