import { COLLAB_PEOPLE_PAGE } from '../../../shared/collab/ipc.js';
import type { PersonId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { MemberRow } from '../../../shared/collab/sync.js';
import { projectSnapshot } from '../core/projection.js';

/**
 * The members project.status lists (Shared projects package 2D, third fix pass, item 8), so the page can show names, not
 * only a count.
 *
 * - Only members the local person may see: on a replica, the members of the view the host sent (the host already narrowed
 *   it to what this person may have); on a host, the members of the permitted snapshot the local person would get
 *   (`projectSnapshot`), so a host whose person is no longer an active member lists nobody.
 * - Per member: the id, role, status, the label, and each device's id with its connection. Nothing else: no presence focus
 *   (it names scopes and resources), no grants.
 * - The label is the name the person chose for themselves. It is for display only (the core never authorises by it): cut
 *   to 120 characters, with control, format and direction characters removed (they could make one name look like
 *   another, or reorder the text around it) and runs of white space made one space. Marked `labelChosenBy: 'self'`.
 * - Bounded: COLLAB_PEOPLE_PAGE members per answer, in person id order, at most 16 devices each; `peopleNext` names the
 *   last one listed when there are more.
 */

const MAX_LABEL = 120, MAX_DEVICES = 16;
// control (Cc) and format (Cf) characters cover the direction marks, embeddings, overrides and isolates (U+200E, U+200F,
// U+202A to U+202E, U+2066 to U+2069, U+061C) and the zero-width ones; line and paragraph separators count as white space
const HIDDEN = /[\p{Cc}\p{Cf}]/gu;
const SPACE = /\s+/gu;

/** A self-chosen name made safe to display; never used to decide anything. */
export function displayLabel(label: string): string {
  const clean = String(label).replace(HIDDEN, '').replace(SPACE, ' ').trim();
  const chars = [...clean];
  return chars.length > MAX_LABEL ? `${chars.slice(0, MAX_LABEL - 1).join('')}…` : clean;
}

export interface PersonRow {
  personId: PersonId;
  role: MemberRow['role'];
  status: MemberRow['status'];
  label: string;
  labelChosenBy: 'self';
  devices: Array<{ deviceId: MemberRow['devices'][number]['deviceId']; connection: MemberRow['devices'][number]['connection'] }>;
}

/** On a host: the person ids the local person's permitted snapshot holds; empty when that person may see nothing (or is unknown). */
export function visibleTo(state: Readonly<ProjectState>, me: PersonId | null): ReadonlySet<string> {
  const snap = me ? projectSnapshot(state, me) : null;
  return new Set(snap ? snap.members.map((m) => m.personId) : []);
}

/** One page of members, those in `visible` only (null: every row given is visible), after the person id `after`. */
export function peoplePage(rows: readonly MemberRow[], visible: ReadonlySet<string> | null, after: string | undefined): { people: PersonRow[]; peopleNext: PersonId | null } {
  const seen = rows.filter((m) => (visible === null || visible.has(m.personId)) && (after === undefined || m.personId > after)).sort((a, b) => (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0));
  const page = seen.slice(0, COLLAB_PEOPLE_PAGE);
  const people = page.map((m) => ({
    personId: m.personId, role: m.role, status: m.status, label: displayLabel(m.label), labelChosenBy: 'self' as const,
    devices: m.devices.slice(0, MAX_DEVICES).map((d) => ({ deviceId: d.deviceId, connection: d.connection })),
  }));
  return { people, peopleNext: seen.length > page.length ? page.at(-1)!.personId : null };
}
