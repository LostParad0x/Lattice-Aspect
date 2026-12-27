import { z } from 'zod/v3';
import { MODEL_NAME_RE } from './models.js';

/** Validation schemas for mutations and imports. Keep permissive on optional text, strict on identity and enums. */

export const isoDate = z.string().min(4);
export const idSchema = z.string().min(1).max(200);
/** Ids that become file names on disk must be plain tokens (no separators, no dots). */
export const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
export const safeIdSchema = z.string().regex(SAFE_ID_RE, 'id must match [A-Za-z0-9_-]{1,160}');

export const directionOriginSchema = z.enum(['user', 'agent', 'imported', 'inferred']);

export const projectCreateSchema = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(['code', 'non-code']).default('code'),
  description: z.string().max(5000).default(''),
  rootPath: z.string().max(1000).optional(),
  vaultNotePath: z.string().max(1000).optional(),
  tags: z.array(z.string().max(50)).max(30).default([]),
});
export const projectUpdateSchema = projectCreateSchema.partial().extend({ archived: z.boolean().optional() });

export const memoryProposalCreateSchema = z.object({
  targetNotePath: z.string().min(1).max(1000),
  section: z.string().max(300).nullable().default(null),
  proposedText: z.string().min(1).max(50000),
  reason: z.string().min(1).max(4000),
  source: z.object({
    origin: directionOriginSchema.default('user'),
    name: z.string().max(100).default('user'),
  }),
});

export const memoryProposalReviewSchema = z.object({
  status: z.enum(['approved', 'rejected', 'proposed']),
  note: z.string().max(2000).optional(),
});

export const memoryProposalApplySchema = z.object({
  target: z.enum(['scratch', 'canonical']).default('scratch'),
});

export const preferencesUpdateSchema = z.object({
  selectedProjectId: idSchema.nullable().optional(),
  // `mode` (the previous interface's full-screen view, removed 2026-11-10) is no longer kept: an older page's is dropped
  reducedMotion: z.enum(['system', 'on', 'off']).optional(),
  /** What a new agent's form starts with; 'runtime' is each runtime's own start (the key is then left out). */
  agentDefaults: z.object({ access: z.enum(['runtime', 'standard']).optional(), network: z.enum(['runtime', 'on']).optional(), approvals: z.enum(['runtime', 'trusted']).optional(), connections: z.enum(['runtime', 'all']).optional() }).strict().optional(),
  /** Start agents before you send (package C): true is the default (the key is then left out), false turns it off. */
  warmStart: z.boolean().optional(),
  /** Check for updates of the AI tools: true is the default (the key is then left out), false turns it off. */
  toolUpdates: z.boolean().optional(),
  /** Start agents in the background (spawn package): the owner's choice, on (true) or off (false), stored as given. */
  spawnStarter: z.boolean().optional(),
  /** Cold-park hidden Terminal panels' offscreen renderer after idle timeout: true/absent is on (default), false disables. */
  terminalColdPark: z.boolean().optional(),
});

const entityWithId = z.object({ id: idSchema }).passthrough();
const bundleWorkspaceSchema = z
  .object({
    schemaVersion: z.number().int().min(0),
    projects: z.array(z.object({ id: idSchema, name: z.string(), kind: z.enum(['code', 'non-code']) }).passthrough()),
    sessions: z.array(entityWithId).default([]),
    memoryProposals: z.array(entityWithId).default([]),
    summaries: z.array(z.object({ projectId: idSchema }).passthrough()).default([]),
    preferences: z.object({}).passthrough().optional(),
    seeded: z.array(z.string()).default([]),
  })
  .passthrough();

/** Version 2 bundles, and version 1 bundles from before the redesign (their tasks, checkpoints and packets are dropped). */
export const exportBundleSchema = z
  .object({
    schema: z.literal('agentic-os.export'),
    schemaVersion: z.number().int().min(1).max(2),
    exportedAt: isoDate,
    workspace: bundleWorkspaceSchema,
    events: z.array(entityWithId),
  })
  .passthrough();

export type ProjectCreateInput = z.input<typeof projectCreateSchema>;
export type ProjectUpdateInput = z.input<typeof projectUpdateSchema>;
export type MemoryProposalCreateInput = z.input<typeof memoryProposalCreateSchema>;
export type PreferencesUpdateInput = z.input<typeof preferencesUpdateSchema>;

// ---------------------------------------------------------------- agents

export const agentPermissionSchema = z.enum(['read-only', 'edits', 'auto']);
/** A model alias or full name; must not look like a flag and must be safe as a single CLI argument. */
export const agentModelSchema = z.string().regex(MODEL_NAME_RE, 'Not a valid model name');
export const agentEffortSchema = z.string().regex(/^[a-z]{2,12}$/, 'Not a valid reasoning level');

export const agentMessageSchema = z.object({
  text: z.string().trim().min(1).max(20000),
  mode: z.enum(['continue', 'fork', 'queue']),
  permission: agentPermissionSchema.default('read-only'),
  model: agentModelSchema.optional(),
  effort: agentEffortSchema.optional(),
  confirmed: z.boolean().optional(),
  /** The user saw that other agents look like they are changing files in this repository and goes ahead anyway. */
  allowExternalWriters: z.boolean().optional(),
});

export const agentNewSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  projectId: safeIdSchema,
  text: z.string().trim().min(1).max(20000),
  permission: agentPermissionSchema.default('read-only'),
  model: agentModelSchema.optional(),
  effort: agentEffortSchema.optional(),
  confirmed: z.boolean().optional(),
  allowExternalWriters: z.boolean().optional(),
});

// ---------------------------------------------------------------- orchestration (handoffs, the outbox, attention)

// every runtime (upgrade plan addition A): a handoff reaches a managed agent of any of them; Gemini, Grok, Cursor and Local
// exist only as managed agents, which the services look up by their managed id
const sessionRefSchema = z.object({ provider: z.enum(['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local']), sessionId: z.string().regex(/^[0-9a-f][0-9a-f-]{7,63}$/i, 'Not a session id') });

export const handoffDraftSchema = z.object({
  kind: z.enum(['review', 'handoff']).default('review'),
  projectId: safeIdSchema.optional(),
  source: sessionRefSchema,
  target: sessionRefSchema,
  objective: z.string().max(1000).optional(),
});

export const dispatchPrepareSchema = z.object({
  restoredDraft: z.object({ sessionId: z.string().regex(/^[a-f0-9]{32}$/), version: z.string().length(64), dispatchId: safeIdSchema }).strict().optional(),
  /** Generated by the client when a dialog opens: repeated clicks and reconnects carry the same one. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/, 'Not an idempotency key'),
  kind: z.enum(['handoff', 'nudge']),
  projectId: safeIdSchema.optional(),
  target: sessionRefSchema,
  route: z.enum(['relay', 'queue', 'continue']),
  text: z.string().trim().min(1).max(8000),
  objective: z.string().max(500).optional(),
  source: sessionRefSchema.optional(),
  tree: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  allowCrossProject: z.boolean().optional(),
});

export const dispatchApproveSchema = z.object({ binding: z.string().regex(/^[0-9a-f]{64}$/, 'Not a binding') });
export const dispatchResolveSchema = z.object({ state: z.enum(['resolved', 'blocked']), note: z.string().max(500).optional() });
export const dispatchVerdictSchema = z.object({ arrived: z.boolean() });
export const attentionMarkSchema = z.object({ key: z.string().min(1).max(300), state: z.enum(['acknowledged', 'snoozed', 'resolved', 'open']), until: isoDate.optional() });
export const roleSchema = z.object({ projectId: safeIdSchema, role: z.enum(['reviewer', 'builder']), sessionKey: z.string().regex(/^(claude|codex):[0-9a-f][0-9a-f-]{7,63}$/i).nullable() });

// ---------------------------------------------------------------- the Canvas (docs/CANVAS.md)

const sessionKeySchema = z.string().regex(/^(claude|codex):[0-9a-f][0-9a-f-]{7,63}$/i, 'Not a session key');
export const canvasScopeSchema = z.string().regex(/^(all|project:[A-Za-z0-9_-]{1,160})$/, 'Not a canvas scope');
const finite = z.number().finite();
const placementSchema = z.object({ x: finite, y: finite, pinned: z.boolean().optional(), hidden: z.boolean().optional(), label: z.string().max(400).optional() }).strict();
export const canvasLayoutInputSchema = z
  .object({
    nodes: z.record(z.string().max(240), placementSchema),
    viewport: z.object({ x: finite, y: finite, zoom: finite }).strict().optional(),
    locked: z.boolean().optional(),
    snap: z.boolean().optional(),
    deskWidth: finite.optional(),
  })
  .strict();
export const canvasLayoutSaveSchema = z.object({ scope: canvasScopeSchema, baseRev: z.number().int().min(0), layout: canvasLayoutInputSchema }).strict();
export const canvasLayoutResetSchema = z.object({ scope: canvasScopeSchema, baseRev: z.number().int().min(0) }).strict();
export const canvasAssociateSchema = z.object({ projectId: safeIdSchema, sessionKey: sessionKeySchema, role: z.enum(['reviewer', 'builder']).nullable().optional(), knownRev: z.number().int().min(0) }).strict();
export const canvasLinkSchema = z.object({ projectId: safeIdSchema, sourceKey: sessionKeySchema, targetKey: sessionKeySchema, kind: z.enum(['review', 'collaborate']), knownRev: z.number().int().min(0) }).strict();
export const canvasRemoveSchema = z.object({ knownRev: z.number().int().min(0) }).strict();
/** An exported canvas file. Unknown fields are ignored; a newer schema is refused before anything is read further. */
export const canvasImportSchema = z.object({
  kind: z.literal('agentic-os-canvas'),
  schemaVersion: z.number().int().min(1),
  layouts: z.record(z.string().max(200), canvasLayoutInputSchema.passthrough()).default({}),
  relationships: z
    .object({
      associations: z.array(z.object({ projectId: safeIdSchema, sessionKey: sessionKeySchema, role: z.enum(['reviewer', 'builder']).optional() }).passthrough()).max(2000).default([]),
      links: z.array(z.object({ projectId: safeIdSchema, sourceKey: sessionKeySchema, targetKey: sessionKeySchema, kind: z.enum(['review', 'collaborate']) }).passthrough()).max(2000).default([]),
    })
    .default({ associations: [], links: [] }),
});

// ---------------------------------------------------------------- graphs (the Command view's 3D core)

export const markdownLinksBuildSchema = z.object({
  /** Vault-relative folder to scan (default: entire vault, read-only). */
  folder: z.string().max(500).optional(),
  namespace: z.string().min(1).max(120).regex(/^[a-z0-9][a-z0-9._-]*$/i).default('vault-links'),
  label: z.string().max(200).default('Vault Markdown links'),
});

/** Graphify graph.json (NetworkX node-link export produced by graphify.export.to_json). */
export const graphifyNodeSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().optional(),
    file_type: z.string().optional(),
    source_file: z.string().optional().nullable(),
    source_location: z.string().optional().nullable(),
    community: z.number().int().optional().nullable(),
    community_name: z.string().optional(),
    _origin: z.string().optional(),
  })
  .passthrough();

export const graphifyLinkSchema = z
  .object({
    source: z.string().min(1),
    target: z.string().min(1),
    relation: z.string().optional(),
    confidence: z.string().optional(),
    confidence_score: z.number().optional(),
    weight: z.number().optional(),
    source_file: z.string().optional().nullable(),
    source_location: z.string().optional().nullable(),
  })
  .passthrough();

export const graphifyHyperedgeSchema = z
  .object({
    id: z.string().optional(),
    label: z.string().optional(),
    nodes: z.array(z.string()).default([]),
    relation: z.string().optional(),
    confidence: z.string().optional(),
  })
  .passthrough();

export const graphifyGraphSchema = z
  .object({
    directed: z.boolean().optional(),
    multigraph: z.boolean().optional(),
    graph: z.record(z.unknown()).optional(),
    nodes: z.array(graphifyNodeSchema),
    links: z.array(graphifyLinkSchema).optional(),
    edges: z.array(graphifyLinkSchema).optional(),
    hyperedges: z.array(graphifyHyperedgeSchema).optional(),
    built_at_commit: z.string().optional(),
  })
  .passthrough();

export type GraphifyGraph = z.infer<typeof graphifyGraphSchema>;
