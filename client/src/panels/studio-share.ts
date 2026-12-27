import { approvalToken, request } from '../api';
import type { ShareRecordView, StudioShareReport } from '@shared/local-media-share';

/**
 * Sharing what you make (2026-11-23; server/local-media/share.ts): the Studio's calls for Share to a project… and the
 * per-project choice. The report reads state only; a share and the choice carry this service start's approval token, as the
 * Studio's other actions do (studio-api.ts). Kept in its own file so the Studio's own calls are left as they are.
 */

let approval: string | undefined;
async function approved<T>(url: string, data: unknown): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}

export const shareApi = {
  report: () => request<StudioShareReport>('GET', '/api/local-media/studio/share'),
  share: (runId: string, projectId: string) => approved<ShareRecordView>(`/api/local-media/studio/results/${encodeURIComponent(runId)}/share`, { projectId }),
  auto: (projectId: string | null) => approved<StudioShareReport>('/api/local-media/studio/share/auto', { projectId }),
};
