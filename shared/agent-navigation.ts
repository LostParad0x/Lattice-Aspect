import type { VoiceUiCommand } from './voice.js';

export type AgentLayoutCommand =
  | Extract<VoiceUiCommand, { type: 'switch-workspace' | 'new-workspace' | 'open-project' | 'open-team' | 'open-task' | 'open-panel' }>
  | { id: string; type: 'open-setup'; feature: 'voice' | 'local-models' | 'local-media' | 'collaboration' }
  | { id: string; type: 'open-note'; noteId: string }
  | { id: string; type: 'arrange-workspace'; workspaceId: string; mode: 'tabs' | 'recover' }
  | { id: string; type: 'open-room'; roomId: string }
  | { id: string; type: 'open-managed'; sessionKey: string }
  | { id: string; type: 'open-shared-project'; projectId: string }
  | { id: string; type: 'review-project'; name: string }
  | { id: string; type: 'open-settings'; section: 'modules' | 'voice' | 'usage' };

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
export type AgentLayoutRequest = WithoutId<Exclude<AgentLayoutCommand, { type: 'open-panel' }>> | { type: 'open-panel'; panel: string };
