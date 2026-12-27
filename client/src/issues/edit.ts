import type { Issue, IssueDetail, IssueUpdateInput } from '@shared/issues';
import { ApiError } from '../api';

/**
 * Editing an issue against the revision it was opened at (2026-11-19, package B1). A save names that revision; when the
 * issue changed elsewhere in between, the service refuses with the current record (CONFLICT, payload.current) and changes
 * nothing. The panel then shows the person's edit beside the current record, field by field, and lets them apply it again
 * on the current revision or drop it. Nothing is overwritten without that choice.
 */

/** The fields of an issue the detail edits. */
export interface EditFields { title: string; description: string; expected: string; actual: string; repro: string; acceptance: string; releaseNote: string; technicalResolution: string }
export const FIELD_LABEL: Record<keyof EditFields, string> = { title: 'Title', description: 'Problem', expected: 'Expected', actual: 'Actual', repro: 'Steps to reproduce', acceptance: 'Acceptance criteria', releaseNote: 'Release note', technicalResolution: 'Technical resolution' };

export function fieldsOf(issue: Issue): EditFields {
  return { title: issue.title, description: issue.description, expected: issue.details.expected ?? '', actual: issue.details.actual ?? '', repro: issue.details.repro ?? '', acceptance: issue.details.acceptance.join('\n'), releaseNote: issue.releaseNote ?? '', technicalResolution: issue.technicalResolution ?? '' };
}
const criteria = (text: string) => text.split('\n').map((s) => s.trim()).filter(Boolean);
const same = (k: keyof EditFields, a: string, b: string) => (k === 'acceptance' ? criteria(a).join('\n') === criteria(b).join('\n') : a.trim() === b.trim());

/** The fields the person changed from what they opened (only those are sent). */
export function changedFields(base: EditFields, mine: EditFields): Array<keyof EditFields> {
  return (Object.keys(mine) as Array<keyof EditFields>).filter((k) => !same(k, base[k], mine[k]));
}

/** The update for the changed fields, against a revision. */
export function updateFor(mine: EditFields, fields: Array<keyof EditFields>, expectedRevision: number): IssueUpdateInput {
  const out: IssueUpdateInput = { expectedRevision };
  for (const k of fields) {
    const v = mine[k].trim();
    if (k === 'title') out.title = v;
    else if (k === 'description') out.description = mine.description;
    else if (k === 'acceptance') out.acceptance = criteria(mine.acceptance);
    else out[k] = v ? mine[k] : null;
  }
  return out;
}

/** A refused save: the record as it is now, when the refusal was a conflict. */
export function conflictOf(error: unknown): IssueDetail | undefined {
  return error instanceof ApiError && error.code === 'CONFLICT' && error.payload?.current?.issue ? (error.payload.current as IssueDetail) : undefined;
}

/** Field by field: what was opened, what the person typed, what the record holds now, and who changed what. */
export interface ConflictRow { field: keyof EditFields; label: string; base: string; mine: string; theirs: string; theyChanged: boolean; iChanged: boolean; clash: boolean }
export function conflictRows(base: EditFields, mine: EditFields, current: Issue): ConflictRow[] {
  const theirs = fieldsOf(current);
  const out: ConflictRow[] = [];
  for (const field of Object.keys(mine) as Array<keyof EditFields>) {
    const iChanged = !same(field, base[field], mine[field]);
    const theyChanged = !same(field, base[field], theirs[field]);
    if (!iChanged && !theyChanged) continue;
    out.push({ field, label: FIELD_LABEL[field], base: base[field], mine: mine[field], theirs: theirs[field], theyChanged, iChanged, clash: iChanged && theyChanged && !same(field, mine[field], theirs[field]) });
  }
  return out;
}

/**
 * Applying the person's edit again on the current record: only the fields they changed, against the current revision. A
 * field both sides changed takes the person's text (they chose to re-apply, seeing both); a field only the other side
 * changed keeps the other side's text, because it is not sent.
 */
export function reapply(base: EditFields, mine: EditFields, current: Issue): IssueUpdateInput {
  return updateFor(mine, changedFields(base, mine), current.revision);
}
