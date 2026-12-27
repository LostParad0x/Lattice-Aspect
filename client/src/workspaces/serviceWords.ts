import type { HealthInfo } from '../api';

/**
 * The service's one line, for the status bar and a workspace window's dot (2026-12-23). A notes folder is optional, so it
 * is named only when one was chosen and can't be read now. `named` is left out by an older service, read as chosen.
 */
export function serviceWords(health: Pick<HealthInfo, 'ok' | 'vault'> | undefined, error?: string): { online: boolean; text: string } {
  if (!health?.ok || error) return { online: false, text: 'Local service not answering' };
  const lost = !!health.vault && health.vault.named !== false && !health.vault.available;
  return { online: true, text: `Local service online${lost ? ' · your notes folder can’t be read' : ''}` };
}
