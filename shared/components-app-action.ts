import { z } from 'zod';
import type { ComponentRecord, ComponentTypeDef } from './components.js';
import { WATCHER_OPERATIONS, WATCHER_PROPOSAL_CHARS, isWatcherOperation, watcherProposal } from './watcher-proposals.js';

export const APP_ACTION_TYPE = 'app-action';
export const appOperation = z.enum(['draft_release', 'create_note', 'append_note', 'create_team', 'create_room', 'add_teammate', 'record_decision', 'create_task', 'pause_watcher', 'resume_watcher', 'send_message', 'apply_theme', 'enable_module', 'disable_module', ...WATCHER_OPERATIONS]);
export const appActionBody = z.object({
  operation: z.union([appOperation, z.literal('native_message'), z.literal('conversation_access'), z.literal('new_project')]),
  folderSource: z.enum(['roots', 'owner', 'choose', 'picker-child']).optional(),
  mode: z.enum(['queue', 'continue']).optional(), label: z.string().max(500).optional(),
  targetId: z.string().min(1).max(120), targetName: z.string().min(1).max(220),
  detail: z.string().max(1600).optional(), value: z.string().max(WATCHER_PROPOSAL_CHARS), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  watcher: watcherProposal.optional(),
}).strict().refine(b => isWatcherOperation(b.operation) ? b.watcher?.operation === b.operation : !b.watcher && b.value.length <= 2000, 'Invalid app action payload.');
export type AppActionBody = z.infer<typeof appActionBody>;
export function describeAppAction(b: AppActionBody): string {
  switch (b.operation) {
    case 'enable_module': return 'Enable ' + b.targetName + ' for the next app start.';
    case 'disable_module': return 'Disable ' + b.targetName + ' for the next app start.';
    case 'apply_theme': return 'Apply ' + b.targetName + '. Only this workspace’s appearance changes.';
    case 'draft_release': return 'Create a draft release in ' + b.targetName;
    case 'create_note': return 'Create a project note in ' + b.targetName;
    case 'append_note': return 'Add this text to the end of ' + b.targetName;
    case 'add_teammate': return 'Add an existing conversation as a teammate in ' + b.targetName;
    case 'create_team': return 'Create a team in ' + b.targetName;
    case 'create_room': return 'Create a conversation in ' + b.targetName;
    case 'record_decision': return 'Record this decision in ' + b.targetName;
    case 'create_task': return 'Create a task in ' + b.targetName;
    case 'pause_watcher': return 'Pause the Watcher for ' + b.targetName;
    case 'resume_watcher': return 'Resume the Watcher for ' + b.targetName + '. Its configured sources can wake agents.';
    case 'arm_watcher': return 'Give ' + b.targetName + ' a Watcher';
    case 'change_watcher_sources': return 'Change Watcher sources for ' + b.targetName;
    case 'wake_watcher': return 'Wake teammates in ' + b.targetName;
    case 'new_project': return 'Create the local project “' + b.targetName + '”';
    case 'conversation_access': return b.targetId === 'choose' ? 'Choose the native conversation to share with this agent' : 'Allow this agent to read ' + b.targetName + ' for one hour';
    case 'native_message': return 'Send to ' + b.targetName + '. This can start a provider turn and use its allowance.';
    case 'send_message': return 'Send this message to ' + b.targetName + '. This can start a provider turn and count toward the recipient’s usage.';
  }
}
export const appActionClosed = (record: Pick<ComponentRecord, 'interactions'> & { body?: unknown }) => record.interactions.some(i =>
  i.kind === 'action' && (i.status === 'done' || i.status === 'recorded' || (i.action === 'approve' && (record.body as Partial<AppActionBody> | undefined)?.operation === 'native_message')));
const textFor = (record: ComponentRecord) => {
  const b = record.body as AppActionBody;
  return [describeAppAction(b), b.detail, b.label, b.value, ...record.interactions.map(i => i.text)].filter(Boolean).join('\n');
};
export const APP_ACTION: ComponentTypeDef<never, AppActionBody> = {
  type: APP_ACTION_TYPE, v: 1, body: appActionBody, sources: { operation: 'agent', targetName: 'lattice', value: 'agent', approval: 'person' },
  limits: { requestBytes: 0, recordBytes: 64_000 }, waits: false, interactions: 4,
  text: textFor, speech: textFor, replies: {},
  actions: {
    approve: { label: 'Approve', repeatable: false, offered: () => true },
    decline: { label: 'Decline', repeatable: false, offered: () => true },
  },
};
