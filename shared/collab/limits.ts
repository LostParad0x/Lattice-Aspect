/**
 * Shared projects (docs/collab/ARCHITECTURE.md): every bound the core keeps, in one place. A record past a bound is
 * refused with a reason, never cut short and never evicted, so a peer that sends too much learns why and loses nothing it
 * already had. The transfer defaults are the brief's starting values (BRIEF.md 6.3) and are tuned later against the
 * acceptance workload, here and nowhere else.
 */
export const COLLAB_LIMITS = {
  /** A token id (scope, resource, grant, invitation, command): at most this many characters. */
  id: 160,
  /** A local agent id is shorter so `<deviceId>:<localAgentId>` still fits in a token id. */
  localAgentId: 100,
  /** A label a person reads: a project's, a member's, an agent's or a scope's name. */
  label: 120,
  /** A resource's name, which can be a path inside the project. */
  name: 260,
  /** A note or a reason written by a person. */
  detail: 1000,
  /** One decoded command as signed: the control frame ceiling of the brief (1 MiB). */
  commandBytes: 1024 * 1024,
  /** Nesting of any decoded JSON: a command, an event, a statement or an invitation token. */
  depth: 16,
  /** Items in one array of a payload, and keys in one object of it. */
  arrayItems: 256,
  /** Characters in one string of a payload. */
  stringChars: 64 * 1024,
  members: 256,
  devicesPerPerson: 32,
  scopes: 1024,
  overridesPerScope: 256,
  resources: 100_000,
  grants: 4096,
  invitationsOpen: 256,
  agentsPerDevice: 64,
  actionsPerGrant: 16,
  scopesPerGrant: 64,
  agentsPerGrant: 64,
  revokedDevicesPerStatement: 64,
  /** A signed statement's body (a delegation or a revocation), decoded. */
  statementBytes: 2048,
  /** An invitation token as text, the part a link carries. */
  tokenChars: 4096,
  multiaddrs: 8,
  multiaddrChars: 256,
  /**
   * Revoked grants, withdrawn agents and closed invitations each kept in the project's state; past it the oldest go.
   * A pruned one never comes back: its id stays taken (the revision map remembers every target that ever existed).
   */
  closedKept: 512,
  /**
   * The replay horizon, in events: an accepted command's id and content hash are remembered for this many events after
   * it, whatever compaction drops, so the same id re-signed with other bytes is refused as reused inside it.
   */
  replayHorizonEvents: 10_000,
  /** The longest an invitation may stay open. */
  invitationLifetimeMs: 30 * 24 * 3600_000,
  /**
   * The clock difference tolerated when a validity window is checked (a delegation's notBefore and notAfter). It is
   * never used to order anything: order is the log's sequence.
   */
  clockSkewMs: 5 * 60_000,
} as const;

/** What a transfer may use per peer, before negotiation narrows it to the smaller side's values. */
export const COLLAB_TRANSFER_DEFAULTS = {
  /** Largest decoded control frame. */
  frameBytes: 1024 * 1024,
  /** Artifact chunk size. */
  chunkBytes: 1024 * 1024,
  /** Chunks in flight to one peer. */
  inFlightChunks: 8,
  /** Bulk transfers one participant runs at once. */
  bulkTransfers: 4,
} as const;

/** The smallest values a peer may negotiate down to; below them a connection is refused rather than crippled. */
export const COLLAB_TRANSFER_FLOORS = { frameBytes: 64 * 1024, chunkBytes: 64 * 1024, inFlightChunks: 1, bulkTransfers: 1 } as const;
