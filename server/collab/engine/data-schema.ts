/**
 * The rollback contract of the Shared projects data (docs/collab/ARCHITECTURE.md, decision 2; package 1B declares it).
 * Everything the feature keeps lives under data/collab/, and that folder's data/collab/schema.json says which builds may
 * read it: written once by the store (package 1C, in the engine) and only ever raised, in the shape every store's marker
 * has ({ store, version, minReader, ignoredByOlder }, scripts/build-identity.mjs readSchemaStates).
 *
 * ignoredByOlder is true: a build from before Shared projects never opens data/collab/, so `release.mjs rollback` may put
 * one back without reading it. shared/data-schemas.json names `"collab": COLLAB_SCHEMA_VERSION` (a test holds the two
 * equal), so every build from this one on says it reads the folder at that version and a rollback to it is refused once
 * the store needs a newer reader (minReader above it). Raising COLLAB_MIN_READER therefore shuts out every earlier build
 * that names collab: raise it only when an older reader would misread the new files, not merely miss what is new.
 * A store that finds a marker whose minReader is above COLLAB_SCHEMA_VERSION opens read-only (decision 2).
 */
export const COLLAB_STORE = 'collab';
export const COLLAB_SCHEMA_VERSION = 1;
export const COLLAB_MIN_READER = 1;

export interface CollabSchemaMarker { store: typeof COLLAB_STORE; version: number; minReader: number; ignoredByOlder: true; writtenAt: string }

/** The marker as the store writes it into data/collab/schema.json. */
export function collabSchemaMarker(now: Date = new Date()): CollabSchemaMarker {
  return { store: COLLAB_STORE, version: COLLAB_SCHEMA_VERSION, minReader: COLLAB_MIN_READER, ignoredByOlder: true, writtenAt: now.toISOString() };
}

/** Whether a marker found on disk was written by a build whose files this one must not change (read-only, decision 2). */
export function collabSchemaTooNew(found: unknown): boolean {
  const minReader = found && typeof found === 'object' ? (found as { minReader?: unknown }).minReader : undefined;
  return typeof minReader === 'number' && minReader > COLLAB_SCHEMA_VERSION;
}
