import { cleanLabel, IDENTITY_PASSPHRASE_MAX, IDENTITY_PASSPHRASE_MIN, type IdentityFloorPreview, type IdentityImportPreview } from '@shared/collab/identity-api';
import type { CollabConnectionView, CollabInvitationAnswer, CollabInviteRole, CollabJoinAnswer, CollabJoinPreview, CollabLeaveAnswer, CollabProjectDetail } from '@shared/collab/api';
import type { SignedStatement } from '@shared/collab/protocol';
import { ApiError } from '../api';
import type { CollabApi, ForgetAnswer, JoinDestination } from './api';
import { shortId } from './words';

/**
 * The steps of each Shared projects flow, as plain functions over the typed client (package 3A). The dialogs call these
 * and keep what comes back in their own state for as long as they are open; nothing here keeps anything. Tests drive
 * them with the routes stood in at the request boundary.
 */

type Api = Pick<CollabApi, keyof CollabApi>;

/**
 * A refusal said for the page: the service's own sentence and its code, with what the page needs beside it to act: the
 * devices a forget strands, the invitation an ALREADY_SHOWN names (to cancel it), how many others hold a project
 * (HAS_MEMBERS).
 */
export interface Refusal { message: string; code?: string; devices?: string[]; invitationId?: string; otherMembers?: number; projectId?: string }
export function refusalOf(error: unknown): Refusal {
  if (error instanceof ApiError) {
    const p = error.payload ?? {};
    const devices = Array.isArray(p.devices) ? (p.devices as unknown[]).filter((d): d is string => typeof d === 'string').slice(0, 64) : undefined;
    const invitationId = typeof p.invitationId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(p.invitationId) ? p.invitationId : undefined;
    const otherMembers = typeof p.otherMembers === 'number' && Number.isInteger(p.otherMembers) && p.otherMembers >= 0 ? p.otherMembers : undefined;
    // package Z2: with RECONNECT_LINK, the project a reconnect link is for
    const projectId = typeof p.projectId === 'string' && /^sp_[0-9a-f]{32}$/.test(p.projectId) ? p.projectId : undefined;
    return { message: error.message, ...(error.code ? { code: error.code } : {}), ...(devices?.length ? { devices } : {}), ...(invitationId ? { invitationId } : {}), ...(otherMembers !== undefined ? { otherMembers } : {}), ...(projectId ? { projectId } : {}) };
  }
  return { message: (error as Error)?.message || 'Something went wrong.' };
}

// ---------------------------------------------------------------- identity

/** A display name as the service will check it, said while it is typed (empty: what is needed, not an error yet). */
export function checkName(raw: string): { ok: true; value: string } | { ok: false; message: string; empty: boolean } {
  if (!raw.trim()) return { ok: false, message: 'A name is needed: the name other members will see.', empty: true };
  const r = cleanLabel(raw);
  return r.ok ? r : { ok: false, message: r.message, empty: false };
}

/** The backup passphrase, entered twice: what is still wrong with it, in order. */
export function checkPassphrase(pass: string, again: string): string[] {
  const problems: string[] = [];
  if ([...pass].length < IDENTITY_PASSPHRASE_MIN) problems.push(`At least ${IDENTITY_PASSPHRASE_MIN} characters (${[...pass].length} so far).`);
  if (pass.length > IDENTITY_PASSPHRASE_MAX) problems.push(`At most ${IDENTITY_PASSPHRASE_MAX} characters.`);
  if (again !== pass) problems.push(again ? 'The two passphrases differ.' : 'Enter it a second time.');
  return problems;
}

/** Saves a downloaded blob in the document the dialog is in (a popout window has its own). */
export function saveBlob(doc: Document, blob: Blob, fileName: string): void {
  const win = doc.defaultView ?? window;
  const url = win.URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url; a.download = fileName; a.rel = 'noopener';
  doc.body.appendChild(a); a.click(); a.remove();
  win.setTimeout(() => win.URL.revokeObjectURL(url), 30_000);
}

/** Step one of importing a delegation code: who issued it, before anything is kept. */
export const previewImport = (api: Api, code: string): Promise<IdentityImportPreview> => api.previewImport(code.trim());
/** Step two: the import, bound to the person the preview showed (the service refuses another). */
export const commitImport = (api: Api, code: string, preview: IdentityImportPreview) => api.importDelegation(code.trim(), preview.personId);

// ---------------------------------------------------------------- invitations

export type InviteRoute = { kind: 'lan'; addresses: string[] } | { kind: 'relay' } | { kind: 'auto' };
export interface InviteForm { role: CollabInviteRole; lifetimeMinutes: number; route: InviteRoute }

/** Whether the relay can be offered: a relay address, the service address and the grant are all set. */
export function relayReady(c: CollabConnectionView | undefined): boolean {
  return !!c && c.settings.relays.length > 0 && !!c.settings.rendezvous && c.grant === 'set';
}

/** What is still missing before the invitation can be made. */
export function inviteProblems(form: InviteForm, connection: CollabConnectionView | undefined): string[] {
  const out: string[] = [];
  if (form.route.kind === 'lan' && !form.route.addresses.length) out.push('Choose at least one address of this PC for the other person to reach.');
  if (form.route.kind === 'relay' && !relayReady(connection)) out.push('The relay is not set up: set the relay addresses, the service address and the grant in Connection.');
  return out;
}

export const makeInvitation = (api: Api, projectId: string, form: InviteForm, requestKey: string): Promise<CollabInvitationAnswer> => api.invite(projectId, { ...form, requestKey });

// ---------------------------------------------------------------- join

/** A pasted invitation's refusal, said plainly; the text itself is never repeated back. */
export function joinRefusalWords(r: Refusal): string {
  switch (r.code) {
    case 'INVITATION_MALFORMED': return 'This is not a whole invitation. Paste the whole link again, or type the invite code exactly as it was sent.';
    case 'INVITATION_TYPO': return 'This invite code has a typo: check it against the one you were sent, a group of four at a time.';
    case 'INVITATION_UNKNOWN': return 'That invite code does not lead to an open invitation: it may be mistyped, already used, cancelled or expired. Check it, or ask for a new one.';
    case 'INVITATION_CHANGED': return 'This invitation has been changed since it was made, so it cannot be trusted. Ask for a new one.';
    case 'INVITATION_BUSY': return 'This invitation could not be checked just now. Nothing was changed: try again in a moment.';
    case 'INVITATION_EXPIRED': return 'This invitation has expired. Ask the person who invited you for a new one.';
    case 'INVITATION_UNSUPPORTED': return 'This invitation was made by a newer Lattice Aspect. Update, then paste it again.';
    case 'VERSION_INCOMPATIBLE': return 'This invitation needs a different version of Lattice Aspect. Update, then paste it again.';
    case 'ALREADY_JOINED': return 'You have already joined this project on this PC.';
    case 'OWN_PROJECT': return 'This invitation is for a project this PC hosts.';
    case 'INVITATION_UNSAFE': return 'This invitation points at Lattice Aspect’s own ports on this PC, so it is refused: a genuine invitation names the host’s computer. Ask for a new one.';
    case 'IN_DOUBT': return 'Lattice Aspect could not tell whether this join happened before the Shared projects engine stopped. Look at your shared projects: if it is not there, look at the invitation again and join.';
    case 'KEY_REUSED': return 'This join was sent before with something different, so nothing was done. Close this and paste the invitation again.';
    default: return r.message;
  }
}

export const previewJoin = (api: Api, text: string): Promise<CollabJoinPreview> => api.previewJoin(text.trim());

/** Where the joined project goes on this PC, from the dialog's choice; null while the choice is not complete. */
export function joinDestination(choice: { kind: 'new'; name: string; folder: string } | { kind: 'attach'; localProjectId: string }): JoinDestination | null {
  if (choice.kind === 'attach') return choice.localProjectId ? choice : null;
  const name = checkName(choice.name);
  return name.ok && choice.folder.trim().length >= 3 ? { kind: 'new', name: name.value, folder: choice.folder.trim() } : null;
}

// ---------------------------------------------------------------- the floor

/** Step one of answering `floor-too-low`: what raising would do (the devices that lose access, by label). Changes nothing. */
export const previewFloor = (api: Api, statement: SignedStatement): Promise<IdentityFloorPreview> => api.previewFloor(statement);

/** Step two, after the person's confirm: the raise with the preview's confirm sent back unchanged, then the project tries again. */
export async function raiseFloor(api: Api, projectId: string, statement: SignedStatement, preview: IdentityFloorPreview): Promise<void> {
  if (preview.satisfied || !preview.confirm) { await api.retry(projectId); return; }
  await api.raiseFloor(statement, preview.confirm);
  await api.retry(projectId);
}

/** The devices a raise takes access from, by the label each was authorised under (an id when it has none). */
export const voidedNames = (preview: IdentityFloorPreview): string[] => preview.voided.map((d) => d.label ?? `device ${shortId(d.deviceId)}`);

// ---------------------------------------------------------------- members, leave, ended

/** How many other active members a project this PC hosts has, from the members the detail lists (null while unknown). */
export function otherActiveMembers(people: CollabProjectDetail['people']): number | null {
  if (!people) return null;
  return people.filter((p) => !p.you && p.status === 'active').length;
}

/**
 * Leave's confirm. For a project this PC hosts, leaving stops hosting: when the members are known and others are active,
 * it says how many will not be able to sync until it is opened again here.
 */
export function leaveQuestion(name: string, host: boolean, others: number | null): { title: string; message: string; confirmLabel: string } {
  if (!host) return { title: `Leave “${name}”?`, message: 'Leave stops syncing on this PC. Your membership and the local copy stay, and Open syncs again.', confirmLabel: `Leave “${name}”` };
  const who = others ? `${others === 1 ? 'One other member' : `${others} other members`} cannot sync until you open it again here.` : 'Members cannot sync until you open it again here.';
  return { title: `Stop hosting “${name}”?`, message: `This PC is the project’s only host. ${who} Your membership and the local copy stay. To keep the project available, move hosting to another device first, in the Hosting tab.`, confirmLabel: 'Stop hosting' };
}

/** What the page says after a change that came back with more to tell. */
export function afterLeave(name: string, a: CollabLeaveAnswer): string { return a.note ? `Stopped syncing “${name}” on this PC. ${a.note}` : `Stopped syncing “${name}” on this PC.`; }
export function afterJoin(a: Pick<CollabJoinAnswer, 'recovered' | 'keptDrafts'>): string[] {
  const out: string[] = [];
  if (a.recovered) out.push('This was already done: the join began before the Shared projects engine stopped, and it is there.');
  if (a.keptDrafts) out.push(`${a.keptDrafts} of your earlier change${a.keptDrafts === 1 ? '' : 's'} the host never accepted ${a.keptDrafts === 1 ? 'was' : 'were'} kept as draft${a.keptDrafts === 1 ? '' : 's'}.`);
  return out;
}
export const SHARE_RECOVERED = 'This was already done: the share began before the Shared projects engine stopped, and the project is there.';

// ---------------------------------------------------------------- forget

export interface Confirmer { (req: { title: string; message: string; confirmLabel: string }): Promise<boolean> }

/**
 * Forget: the confirm names the project. When the service refuses because the person's own other devices hold a hosted
 * copy through this one (`devices-stranded`), a second confirm says so and names them; only then is it sent again with
 * those devices.
 */
export async function forgetProject(api: Api, project: { projectId: string; name: string }, confirm: Confirmer): Promise<{ done: false } | { done: true; answer: ForgetAnswer }> {
  const first = await confirm({ title: `Forget “${project.name}”?`, message: `This removes this PC’s copy of “${project.name}” and its membership here. The local project and its folder stay as they are. This cannot be undone: to have it again you need a new invitation.`, confirmLabel: `Forget “${project.name}”` });
  if (!first) return { done: false };
  try {
    return { done: true, answer: await api.forget(project.projectId) };
  } catch (error) {
    const r = refusalOf(error);
    if (!isStranded(r)) throw error;
    const devices = r.devices ?? [];
    const names = devices.map((d) => `device ${shortId(d)}`).join(', ');
    const second = await confirm({ title: `Your other devices hold “${project.name}”`, message: `${devices.length === 1 ? 'Another of your devices holds' : `${devices.length} of your other devices hold`} this project through this PC (${names || 'not named'}). Forgetting it here leaves ${devices.length === 1 ? 'it' : 'them'} without a host for it. Forget it anyway?`, confirmLabel: 'Forget it anyway' });
    if (!second) return { done: false };
    return { done: true, answer: await api.forget(project.projectId, devices) };
  }
}
const isStranded = (r: Refusal) => r.code === 'DEVICES_STRANDED' || r.code === 'devices-stranded';
