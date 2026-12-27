import type { LatticeMigration } from './001-initial.js';

/**
 * Lazy, strictly additive WP-5 annotation provenance migration (`version: 7`, `wp5-annotation-provenance`).
 * NOT included in default startup `LATTICE_MIGRATIONS` (`001..004`) so ordinary startup stays at
 * `PRAGMA user_version = 4` (preserving rollback compatibility to `39df46ee` `reads: 6` and `7918636f` `reads: 5`).
 * Applied atomically via `applyOptionalLatticeMigration(db, 7)` ONLY on the first provenance-persisting write
 * (`reanchorAnnotation` or `reconcileRevisionShift` re-anchor), alongside marking `'revision_annotation_provenance'`.
 */
export const MIGRATION_007_WP5_ANNOTATION_PROVENANCE: LatticeMigration = {
  version: 7,
  name: 'wp5-annotation-provenance',
  sql: `
ALTER TABLE diff_annotations ADD COLUMN origin_revision_ref TEXT;
ALTER TABLE diff_annotations ADD COLUMN origin_start_line INTEGER CHECK(origin_start_line IS NULL OR origin_start_line >= 1);
ALTER TABLE diff_annotations ADD COLUMN origin_end_line INTEGER CHECK(origin_end_line IS NULL OR origin_end_line >= origin_start_line);
ALTER TABLE diff_annotations ADD COLUMN reanchored_from_ref TEXT;
ALTER TABLE diff_annotations ADD COLUMN reanchored_at TEXT;

CREATE INDEX IF NOT EXISTS idx_diff_annotations_repo_rev_status
  ON diff_annotations(repository_key, revision_ref, status);
`.trim(),
};
