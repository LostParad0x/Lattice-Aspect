import type { CollabPersonView } from '@shared/collab/api';
import type { TerminalAccess } from '@shared/collab/share';
import type { Output, PreviewItem, TerminalItem } from './api';

/**
 * The terminals and previews tabs' rules as plain functions (package P3). The owner of a share alone grants it; a grantee
 * with input types only while they hold input control; the owner can take control back at once. These decide what the
 * page offers; the host and the PC that runs the share check every action and every frame again (6B's `shareAllows`).
 */

/** The members an owner can grant a share to (active, not the owner), with what each holds now. */
export function grantRows(owner: string, grants: ReadonlyArray<{ personId: string; access?: 'read' | 'input' }>, people: ReadonlyMap<string, CollabPersonView>, kind: 'terminal' | 'preview'): Array<{ personId: string; access: TerminalAccess | 'interact' | 'none' }> {
  const held = new Map(grants.map((g) => [g.personId, kind === 'preview' ? 'interact' as const : g.access ?? 'read']));
  const out: Array<{ personId: string; access: TerminalAccess | 'interact' | 'none' }> = [];
  for (const p of people.values()) if (p.status === 'active' && p.personId !== owner) out.push({ personId: p.personId, access: held.get(p.personId) ?? 'none' });
  // someone granted who is not in the list read here (a page of members not read yet) still shows, by id
  for (const [personId, access] of held) if (!out.some((r) => r.personId === personId)) out.push({ personId, access });
  return out;
}

export const isOwner = (item: Pick<TerminalItem | PreviewItem, 'mine'>): boolean => item.mine === 'owner';
/** A grantee with input may take control while nobody else holds it. */
export const canTakeControl = (item: Pick<TerminalItem, 'mine' | 'holder'>, me: string | null): boolean => item.mine === 'input' && !!me && item.holder === null;
/** Typing is sent only while this person holds input control. */
export const canType = (item: Pick<TerminalItem, 'mine' | 'holder'>, me: string | null): boolean => item.mine === 'input' && !!me && item.holder === me;
/** A share whose owner left, whose device is no longer theirs, or that was stopped, cannot be watched or opened. */
export const shareLive = (item: Pick<TerminalItem, 'stopped' | 'ownerActive' | 'deviceOk'>): boolean => !item.stopped && item.ownerActive && item.deviceOk;

/** What a watched terminal's screen does with one read of its output: repaint from the data, or add it; the next offset. */
export function applyOutput(screen: { reset(): void; write(data: string): void }, out: Output): number {
  if (out.reset) screen.reset();
  if (out.data) screen.write(out.data);
  return out.offset;
}

/** Why a share cannot be used now, in words (null: it can). */
export function shareDown(item: Pick<TerminalItem, 'stopped' | 'ownerActive' | 'deviceOk'>): string | null {
  if (item.stopped) return 'Its owner stopped sharing it.';
  if (!item.ownerActive) return 'Its owner is no longer a member of this project.';
  if (!item.deviceOk) return 'The device that runs it is no longer authorised by its owner.';
  return null;
}
