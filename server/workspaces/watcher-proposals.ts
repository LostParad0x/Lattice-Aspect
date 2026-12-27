import { createHash } from 'node:crypto';
import type { AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { WatcherWakeLimit } from '../orchestration/watchers.js';
import { redactSecrets } from '../agents/redact.js';
import { recordText } from '../agents/managed/record-text.js';
import { TEAM_LIMITS, type TeamParticipant } from '../../shared/teams.js';
import { recipientsFor, watcherSettings, WATCH_SOURCES, WATCH_SOURCE_INFO, type WatchCaps, type WatcherInput, type WatchSource, type WatchSourceSetting } from '../../shared/watchers.js';
import { watcherProposal, type WatcherOperation, type WatcherProposal } from '../../shared/watcher-proposals.js';

export const watcherReviewStale = () => coded('The Watcher, source or team changed. Ask for a new card.', 'STALE');
export const watcherReviewRefusal = (error: unknown) => error instanceof WatcherWakeLimit ? error : watcherReviewStale();
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const byRef = (p: TeamParticipant, ref: string) => p.id === ref || p.handle.toLowerCase() === ref.replace(/^@/, '').toLowerCase();
const handles = (p: TeamParticipant[]) => p.map(member => '@' + member.handle).join(', ') || 'nobody currently active';
const canShow = (value: unknown): boolean => typeof value === 'string' ? recordText(value) === value
  : value !== null && typeof value === 'object' ? Object.values(value).every(canShow) : true;
const sourceName = { webhook: 'Loopback webhook', mcp: 'MCP subscription' } as const;
const budget = (c: WatchCaps, outside = false) =>
  `Up to ${outside ? Math.min(c.messagesPerHour, 12) : c.messagesPerHour} messages and ${outside ? Math.min(c.wakesPerHour, 24) : c.wakesPerHour} teammate wakes per hour.`;
const grouping = (c: WatchCaps, outside = false) => `Groups events for ${outside ? Math.max(c.coalesceSec, 60) : c.coalesceSec} seconds.`;
const availability = (ctx: AppContext) => (source: WatchSource) => {
  const module = WATCH_SOURCE_INFO[source].module;
  return !module || ctx.modules.on(module);
};

export function parseWatcherProposal(operation: WatcherOperation, value: string): WatcherProposal {
  let input: unknown;
  try { input = JSON.parse(value || (operation === 'arm_watcher' ? '{}' : '')); } catch { throw coded('Put the Watcher proposal settings in value as a JSON object. See Watcher help.', 'BAD_REQUEST'); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || 'operation' in input) throw coded('Supply a JSON object with just the settings for this Watcher proposal.', 'BAD_REQUEST');
  const checked = watcherProposal.safeParse({ ...input, operation });
  if (!checked.success) throw coded('The Watcher settings are invalid. See Watcher help for the allowed fields.', 'BAD_REQUEST');
  if (!canShow(checked.data)) throw coded('Use Watcher settings and a message that can be shown in full on the review card.', 'BAD_REQUEST');
  return checked.data;
}

/** Same safe inventory for a team member or the owner's voice call. Source secrets and saved resource URIs stay private. */
export function watcherProposalStatus(ctx: AppContext, teamId: string) {
  const service = ctx.watchers;
  if (!service) throw coded('The Watcher is unavailable.', 'UNAVAILABLE');
  const status = service.status(teamId), { team, watcher } = ctx.rooms.teams.watcherOf(teamId);
  return {
    state: !watcher ? 'not configured' : watcher.paused ? 'paused' : 'enabled',
    participants: team.participants.filter(p => !p.removedAt).map(p => ({ id: p.id, handle: p.handle, role: redactSecrets(p.role), paused: !!p.paused, orchestrator: p.id === team.orchestrator?.participantId })),
    watcher: watcher ? { participantId: watcher.participantId, judgement: watcher.judgement, caps: watcher.caps, messages: status.messages, wakes: status.wakes } : undefined,
    sources: status.sources.map(({ id, label, available }) => ({ id, label, available, on: watcher?.sources[id]?.on, roles: watcher?.sources[id]?.roles.map(redactSecrets) })),
    outside: status.outside && Object.fromEntries(Object.entries(status.outside).map(([id, item]) => [id, { state: item.state, roles: item.roles?.map(redactSecrets) }])),
    outsideRoles: status.outsideRoles?.map(redactSecrets),
    connections: service.outside?.choices(teamId).map(item => ({ id: item.id, name: redactSecrets(item.name), origin: item.origin, unavailable: item.unavailable && redactSecrets(item.unavailable) })),
  };
}

interface Review {
  text: string;
  detail?: string;
  fingerprint: string;
  execute(key: string, checkCaller?: () => void, showWebhookSecret?: (secret: string) => void): Promise<string>;
}

export function planWatcherProposal(ctx: AppContext, teamId: string, input: WatcherProposal): Review {
  const service = ctx.watchers, teams = ctx.rooms.teams;
  if (!service) throw coded('The Watcher is unavailable.', 'UNAVAILABLE');
  if (ctx.rooms.readOnlyReason) throw coded(ctx.rooms.readOnlyReason, 'UNAVAILABLE');
  const { team, watcher, me } = teams.watcherOf(teamId);
  if (team.archivedAt || teams.moving(team)) throw coded('Choose an active team that is staying in its current project.', 'CONFLICT');
  const available = availability(ctx), status = service.status(teamId);
  const roster = team.participants.map(p => [p.id, p.sessionId, p.handle, p.role, p.paused, p.removedAt]);
  // Send history is live accounting. Keep every setting and revision in the review, and let previewWake and
  // wake check the current budget on every press. An old card with no prior sends keeps the same fingerprint.
  const reviewedWatcher = watcher && { ...watcher, sent: [] };
  const scope = [team.id, team.name, team.projectId, team.cwd, team.orchestrator?.participantId, team.conversations, roster, reviewedWatcher, status.sources.map(s => s.available), service.outside?.reviewIdentity(teamId)];
  const plan = (text: string, extra: unknown, run: (key: string, assertCurrent: () => void, showWebhookSecret?: (secret: string) => void) => Promise<string> | string, detail?: string): Review => {
    if (!canShow(text) || !canShow(detail)) throw coded('This proposal cannot be shown in full on a review card.', 'BAD_REQUEST');
    const fingerprint = hash([scope, input, extra, text, detail]);
    const assertCurrent = () => {
      let current: Review;
      try { current = planWatcherProposal(ctx, teamId, input); } catch (error) { throw watcherReviewRefusal(error); }
      if (current.fingerprint !== fingerprint) throw watcherReviewStale();
    };
    return { text, detail, fingerprint, async execute(key, checkCaller, showWebhookSecret) {
      const check = () => { checkCaller?.(); assertCurrent(); };
      check();
      return run(key, check, showWebhookSecret);
    } };
  };
  const sourceLine = (source: WatchSource, setting: WatchSourceSetting, watcherId: string) => {
    const visible = status.sources.find(s => s.id === source)!;
    const ids = recipientsFor(setting.roles, team.participants, watcherId);
    const to = handles(team.participants.filter(p => ids.includes(p.id)));
    const roles = setting.roles.length ? setting.roles.map(redactSecrets).join(', ') : 'all teammate roles';
    const state = setting.on ? visible.available ? 'On' : 'On when available' : 'Off';
    return `${visible.label} · ${state} · ${roles} · ${setting.on && visible.available ? 'can wake ' : 'would wake when active '}${to}`;
  };

  if (input.operation === 'arm_watcher') {
    if (watcher) throw coded('This team already has a Watcher. Propose a source change instead.', 'CONFLICT');
    const participant = input.participant && team.participants.find(p => !p.removedAt && byRef(p, input.participant!));
    if (input.participant && !participant) throw coded('Choose an active teammate to hold the Watcher role.', 'BAD_REQUEST');
    if (participant && participant.id === team.orchestrator?.participantId) throw coded('Choose a teammate who is not the team’s Orchestrator.', 'CONFLICT');
    const newWatcher = participant ? undefined : teams.planNewWatcher(teamId);
    const { sources, judgement, caps } = watcherSettings(undefined, input, available, TEAM_LIMITS.role);
    const who = participant ? `Give @${participant.handle} the Watcher role.` : `Create @${newWatcher!.handle} as the Watcher using ${newWatcher!.from.provider} with ${redactSecrets(newWatcher!.config.model)} in Review.`;
    const text = [who, ...WATCH_SOURCES.map(source => sourceLine(source, sources[source], participant ? participant.id : '')), judgement ? 'Ask the Watcher to judge each event before it tells the named roles.' : 'Tell the named roles directly.', budget(caps), grouping(caps), 'Outside sources start off. This press sends no message.'].join('\n');
    const settings: WatcherInput = { sources, judgement, caps };
    return plan(text, newWatcher && [newWatcher.from.id, newWatcher.from.configVersion, newWatcher.handle, newWatcher.config], key => {
      if (participant) teams.setWatcher(teamId, { ...settings, participantId: participant.id }, available);
      else teams.addWatcher(teamId, key, available, settings);
      service.tick();
      return 'Watcher armed';
    });
  }

  if (!watcher || !me) throw coded('This team has no Watcher. Propose arming one first.', 'CONFLICT');
  if (input.operation === 'wake_watcher') {
    const wake = service.previewWake(teamId, input.recipients, input.message);
    const detail = [`From @${me.handle} as the Watcher to ${handles(wake.recipients)} in the team's main conversation.`,
      `Counts as one message and ${wake.recipients.length} teammate wake${wake.recipients.length === 1 ? '' : 's'}.`, budget(watcher.caps)].join(' ');
    return plan(wake.text, [wake.roomId, wake.recipients.map(p => p.id)], key => {
      service.wake(teamId, input.recipients, input.message, key);
      return 'Watcher message queued for ' + handles(wake.recipients);
    }, detail);
  }

  if ('sources' in input) {
    const names = WATCH_SOURCES.filter(source => input.sources[source] && Object.keys(input.sources[source]!).length);
    if (!names.length) throw coded('Choose at least one source setting to change.', 'BAD_REQUEST');
    const { sources } = watcherSettings(watcher, input, available, TEAM_LIMITS.role);
    if (names.every(source => JSON.stringify(watcher.sources[source]) === JSON.stringify(sources[source]))) throw coded('Those source settings are already in effect.', 'CONFLICT');
    const text = [`Update @${me.handle}'s internal sources.`, ...names.map(source => sourceLine(source, sources[source], me.id)),
      watcher.judgement ? 'The Watcher judges events before telling those roles.' : 'Events go directly to those roles.', budget(watcher.caps), grouping(watcher.caps),
      ...(watcher.paused ? ['Delivery waits while the Watcher is paused.'] : []), 'This press sends no message.'].join('\n');
    return plan(text, null, () => {
      teams.setWatcher(teamId, { sources: Object.fromEntries(names.map(source => [source, sources[source]])) }, available);
      service.tick();
      return 'Watcher sources updated';
    });
  }

  const outside = service.outside;
  if (!outside) throw coded('Outside Watcher sources are unavailable.', 'UNAVAILABLE');
  const change = input.outside;
  const action = change.source === 'mcp' && change.action !== 'stop' ? { ...change, confirmed: true as const } : change;
  const overview = status.outside?.[action.source];
  if (action.action === 'stop') {
    if (!overview?.armedAt) throw coded('This outside source is already off.', 'CONFLICT');
    const text = [`Turn off the ${sourceName[action.source]} for @${me.handle}. Cancels its unsent wakes.`, `Roles affected · ${overview.roles?.map(redactSecrets).join(', ') ?? 'none'}`,
      `Teammates affected · ${handles(service.outsideRecipients(teamId, overview.roles ?? []))}`, budget(watcher.caps, true)].join('\n');
    return plan(text, null, async () => { await outside.change(teamId, action); return 'Outside source turned off'; });
  }
  const choice = outside.previewChange(teamId, action);
  const text = [
    `${action.action === 'arm' ? 'Arm' : 'Update'} the ${sourceName[action.source]} for @${me.handle}.`,
    `Roles · ${choice.roles.map(redactSecrets).join(', ')}`,
    `Teammates it can wake · ${handles(service.outsideRecipients(teamId, choice.roles))}`,
    ...(choice.mcp ? [`Connection · ${redactSecrets(choice.mcp.name)} at ${choice.mcp.origin}`, action.source === 'mcp' && action.resource ? `Resource · ${choice.mcp.resource}` : 'Resource · keeps the current URI'] : []),
    budget(watcher.caps, true), grouping(watcher.caps, true),
    ...(watcher.paused ? ['Delivery waits while the Watcher is paused.'] : []),
    ...(action.action === 'edit' ? ['Cancels unsent wakes from the old settings.'] : []),
    ...(action.source === 'webhook' && action.action === 'arm' ? ['Approval shows the signing secret once on this PC. If you miss it, open Watcher settings and click Replace webhook secret.'] : []),
  ].join('\n');
  return plan(text, choice.mcp?.selection, async (_key, check, showWebhookSecret) => {
    const secret = await outside.change(teamId, action, check);
    if (action.action === 'arm' && action.source === 'webhook' && secret) showWebhookSecret?.(secret);
    const state = outside.status(teamId, action.source);
    return `${sourceName[action.source]} ${state.state}${state.detail ? ' · ' + redactSecrets(state.detail) : ''}`;
  });
}
