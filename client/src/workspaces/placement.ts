import type { SerializedLayout } from '@shared/workspaces';

/**
 * Where a new panel goes beside a group of this size (2026-10-24, multi-monitor): to its right when two fit side by
 * side; below it in a tall, narrow area (a portrait window, a side column), so a portrait monitor stacks panels instead of
 * squeezing them; otherwise as a tab. It depends on the group's own size, never on which monitor it is on.
 */
export function splitDirection(width: number, height: number, minWidth: number, minHeight: number): 'right' | 'below' | 'within' {
  if (width >= 2 * minWidth + 120) return 'right';
  if (height > width && height >= 2 * minHeight + 120) return 'below';
  return 'within';
}

/** How a panel window is named in menus: its first tabs' titles, then how many more. */
export function windowLabel(titles: string[]): string {
  const named = titles.map((t) => t.trim()).filter(Boolean);
  if (!named.length) return 'Panel window';
  const head = named.slice(0, 2).join(', ');
  return named.length > 2 ? `${head} +${named.length - 2}` : head;
}

/** The panels a saved popout window shows (one group, or a split grid of groups). */
export function popoutPanelIds(p: NonNullable<SerializedLayout['popoutGroups']>[number]): string[] {
  if (p.data) return [...p.data.views];
  const out: string[] = [];
  const walk = (n: SerializedLayout['grid']['root']) => {
    if (n.type === 'leaf') out.push(...((n.data as { views?: string[] }).views ?? []));
    else for (const c of n.data as Array<SerializedLayout['grid']['root']>) walk(c);
  };
  if (p.grid) walk(p.grid.root);
  return out;
}
