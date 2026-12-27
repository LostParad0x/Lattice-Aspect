import { approvalToken, request } from '../api';
import type { StudioCreateInput, StudioItem, StudioReport, StudioResultLive } from '@shared/local-media-studio';
import type { EditorAdded, EditorRunsReport } from '@shared/local-media-own';
import type { ExposedSetting, GenerateReport, MediaWorkflowView } from '@shared/local-media-generate';
import type { ComputeLeasePreview, ComputePickerOption } from '@shared/native-architecture-contracts';

/**
 * Creative Studio's calls to its own service (2026-11-22; server/local-media/routes.ts): the report reads files and state
 * only; Create, Check again, Cancel and Remove from the gallery carry this service start's approval token, as the rest of
 * Image and video's actions do (workspaces/api.ts). Kept beside the Studio so the panel's other modes are left as they are.
 * Since 2026-11-23 also the owner's own workflows as models (their settings and Remove, the one store's routes) and the
 * Advanced Workflow Editor's Add to Creative Studio (ComfyUI's recent runs, and Add).
 */

let approval: string | undefined;
async function approved<T>(url: string, data: unknown): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}
const result = (id: string, what: 'cancel' | 'remove') => `/api/local-media/studio/results/${encodeURIComponent(id)}/${what}`;
/** "Run on": another computer's place id; nothing for this PC. */
const at = (on?: string) => (on && on !== 'pc' ? `?${new URLSearchParams({ on }).toString()}` : '');
const workflow = (id: string, what = '') => `/api/local-media/workflows/${encodeURIComponent(id)}${what}`;

export const studioApi = {
  report: (on?: string) => request<StudioReport>('GET', `/api/local-media/studio${at(on)}`),
  // one run as a Creative Studio result card reads it (Phase 2): read when the card comes into view and when its record changes
  result: (id: string, recipe?: string, session?: string) => { const q = new URLSearchParams({ ...(recipe ? { recipe } : {}), ...(session ? { session } : {}) }).toString(); return request<StudioResultLive>('GET', `/api/local-media/studio/results/${encodeURIComponent(id)}${q ? `?${q}` : ''}`); },
  create: (input: StudioCreateInput) => approved<StudioItem>('/api/local-media/studio/create', input),
  check: (on?: string) => approved<StudioReport>(`/api/local-media/studio/check${at(on)}`, {}),
  // Download the missing files (2026-11-23): the progress comes back in the report's fetch
  fetch: (recipe: string, on?: string) => approved<StudioReport>('/api/local-media/studio/fetch', { recipe, ...(on && on !== 'pc' ? { on } : {}) }),
  cancelFetch: (on?: string) => approved<StudioReport>(`/api/local-media/studio/fetch/cancel${at(on)}`, {}),
  cancel: (id: string) => approved<StudioItem>(result(id, 'cancel'), {}),
  remove: (id: string) => approved<{ removed: string; kept?: string }>(result(id, 'remove'), {}),
  // the owner's own workflows (the one store of Setup's Your own workflows)
  workflows: () => request<GenerateReport>('GET', '/api/local-media/generate'),
  saveWorkflow: (id: string, patch: { name?: string; settings?: ExposedSetting[] }) => approved<MediaWorkflowView>(workflow(id), patch),
  removeWorkflow: (id: string) => approved<{ removed: string }>(workflow(id, '/delete'), {}),
  // the Advanced Workflow Editor's Add to Creative Studio
  editorRuns: (profile: string) => request<EditorRunsReport>('GET', `/api/local-media/editor/runs?${new URLSearchParams({ profile }).toString()}`),
  addFromRun: (input: { profile: string; promptId: string; name: string }) => approved<EditorAdded>('/api/local-media/editor/add', input),
  // WP-7 ephemeral compute consumer paths (gated OFF by default; local-only when off)
  computeTargets: () => request<{ enabled: boolean; targets: ComputePickerOption[] }>('GET', '/api/local-media/studio/compute/targets'),
  previewCompute: (input: { recipe: string; driverId: string; ttlSeconds: number; budgetCapUsd: number }) =>
    approved<{ preview: ComputeLeasePreview }>('/api/local-media/studio/compute/preview', input),
};
