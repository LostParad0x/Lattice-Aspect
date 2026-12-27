/**
 * Whose workspace this is: "ownerName" in data/config.json or AGENTIC_OS_OWNER, set once at start (createApp). Unset
 * on a new PC, so text written for agents and history says "the owner" or "You" instead of a name.
 */
let name: string | null = null;

export function setOwnerName(value: string | null | undefined): void {
  name = value?.trim() || null;
}

export const ownerName = (): string | null => name;
/** As an actor in history and conversations: the name, or "You". */
export const ownerLabel = (): string => name ?? 'You';
/** In prose for an agent: the name, or "the owner". */
export const ownerRef = (): string => name ?? 'the owner';
