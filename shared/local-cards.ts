/**
 * The card tag (ComfyUI as an engine, cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): a short label for a graphics card,
 * such as R9700, that says which card a server uses. Two servers with the same label never run at once, whoever started
 * them: a configured endpoint (its `gpu` in data/config.json, WP11c), a launch profile (its `card`) and a ComfyUI profile
 * (its `card`) share one tag. The label is the owner's own word for the card, compared without case or the spaces around
 * it; it is never matched against the hardware reading.
 *
 * Pure: the forms check the label as it is typed with the same rule the service applies.
 */

export interface CardHolder {
  kind: 'comfyui' | 'launch-profile' | 'endpoint';
  id: string;
  /** The holder's name as the owner reads it (a profile's name, an endpoint's label). */
  label: string;
}

/** Asked before a start: the server that holds this card now, other than the one asking, or undefined (server/app.ts wires
 * one across ComfyUI profiles, launch profiles and configured endpoints). */
export type CardCheck = (card: string, asker: { kind: CardHolder['kind']; id: string }) => Promise<CardHolder | undefined>;

/** Why a card label is refused, or undefined (an absent or empty label is no tag at all). The same rule as an endpoint's gpu. */
export function cardProblem(v: unknown): string | undefined {
  if (v === undefined || v === '') return undefined;
  if (typeof v === 'string' && v.trim().length > 0 && v.length <= 40 && !/[\0\r\n]/.test(v)) return undefined;
  return '"card" must be a short name for the graphics card, at most 40 characters, such as RTX 4070.';
}

/** Whether two labels name the same card: the same words, ignoring case and the spaces around them. */
export const sameCard = (a: string | undefined, b: string | undefined): boolean => !!a?.trim() && !!b?.trim() && a.trim().toLowerCase() === b.trim().toLowerCase();

/** The refusal a start gives when another server holds its card, in the words LocalServers already used for endpoints. */
export const cardHeldText = (holder: CardHolder, card: string, name: string): string => `${holder.label} is using the ${card.trim()}. Stop it before starting ${name}: both need most of its memory.`;
