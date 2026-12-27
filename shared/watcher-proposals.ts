import { z } from 'zod';
import { TEAM_LIMITS } from './teams.js';
import { WATCH_SOURCES } from './watchers.js';

export const WATCHER_OPERATIONS = ['arm_watcher', 'change_watcher_sources', 'wake_watcher'] as const;
export type WatcherOperation = (typeof WATCHER_OPERATIONS)[number];
export const isWatcherOperation = (operation: string): operation is WatcherOperation => (WATCHER_OPERATIONS as readonly string[]).includes(operation);

const ref = z.string().trim().regex(/^@?[a-zA-Z][a-zA-Z0-9-]{0,23}$/);
const roles = z.array(z.string().trim().min(1).max(TEAM_LIMITS.role)).max(TEAM_LIMITS.participants);
const sources = z.partialRecord(z.enum(WATCH_SOURCES), z.object({ on: z.boolean().optional(), roles: roles.optional() }).strict());
const caps = z.object({ messagesPerHour: z.number().int(), wakesPerHour: z.number().int(), coalesceSec: z.number().int() }).partial().strict();
const connection = z.string().min(1).max(180), resource = z.string().min(1).max(1024);
const outside = z.union([
  z.object({ source: z.enum(['webhook', 'mcp']), action: z.literal('stop') }).strict(),
  z.object({ source: z.literal('webhook'), action: z.enum(['arm', 'edit']), roles: roles.min(1) }).strict(),
  z.object({ source: z.literal('mcp'), action: z.literal('arm'), roles: roles.min(1), connection, resource }).strict(),
  z.object({ source: z.literal('mcp'), action: z.literal('edit'), roles: roles.min(1), connection: connection.optional(), resource: resource.optional() }).strict(),
]);

export const WATCHER_PROPOSAL_CHARS = 12_000;
export const watcherProposal = z.union([
  z.object({ operation: z.literal('arm_watcher'), participant: ref.optional(), sources: sources.optional(), judgement: z.boolean().optional(), caps: caps.optional() }).strict(),
  z.object({ operation: z.literal('change_watcher_sources'), sources }).strict(),
  z.object({ operation: z.literal('change_watcher_sources'), outside }).strict(),
  z.object({ operation: z.literal('wake_watcher'), recipients: z.array(ref).min(1).max(TEAM_LIMITS.participants), message: z.string().trim().min(1).max(8000) }).strict(),
]);
export type WatcherProposal = z.infer<typeof watcherProposal>;
