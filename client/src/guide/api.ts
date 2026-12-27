import type { GuideSetupTarget } from '@shared/guide-setup';
import { request } from '../api';
import { approved } from '../setup/api';
import type { GuideReadFailure, GuideYesInput, GuideYesResult, GuideStartInput, GuideTeamInput, GuideView } from '@shared/guide';
import type { ShareCheck } from '../share/api';

/**
 * The setup guide's routes (server/guide/routes.ts). Every change carries this start's approval token, as every confirmation
 * does; a refused change is never replayed (setup/api.ts approved).
 */
export const guideApi = {
  composerYes: (input: GuideYesInput) => approved<GuideYesResult & { view: GuideView }>('/api/guide/composer/yes', input),
  view: () => request<GuideView>('GET', '/api/guide'),
  openCodeModels: () => approved<{ models: Array<{ id: string; connected: boolean | null }> }>('/api/guide/opencode-models', { nativeTrusted: true }),
  noteReadFailure: (failure: GuideReadFailure) => approved('/api/guide/read-failure', failure),
  start: (input: GuideStartInput) => approved<GuideView>('/api/guide/start', input),
  end: () => approved<GuideView>('/api/guide/end', {}),
  setAside: (sessionId: string) => approved<GuideView>('/api/guide/set-aside', { sessionId }),
  reviewSetup: (sessionId: string, target: GuideSetupTarget) => approved<GuideView>('/api/guide/review-setup', { sessionId, target }),
  confirm: (id: string, team?: GuideTeamInput) => approved<GuideView>(`/api/guide/steps/${encodeURIComponent(id)}/confirm`, team ?? {}),
  undo: (id: string) => approved<GuideView>(`/api/guide/steps/${encodeURIComponent(id)}/undo`, {}),
  dismiss: (id: string) => approved<GuideView>(`/api/guide/steps/${encodeURIComponent(id)}/dismiss`, {}),
  share: (id: string) => request<ShareCheck>('GET', `/api/guide/steps/${encodeURIComponent(id)}/share`),
};
