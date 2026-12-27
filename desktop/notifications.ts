import { NOTICE_KINDS, NOTICE_LIMITS, parseTarget, type Notice } from '../shared/notifications.js';

/**
 * Windows notifications (2026-10-27; docs/NOTIFICATIONS.md): what the desktop app collects from its service, checked
 * again here before anything reaches Windows or the page, and whether to show each one now. The service decides what
 * deserves a notification; this process only shows it, and a click only opens what it is about.
 */

export interface Collected {
  items: Notice[];
  whenFocused: boolean;
}

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

export function parseCollected(v: unknown): Collected | undefined {
  if (!v || typeof v !== 'object' || !Array.isArray((v as { items?: unknown }).items)) return undefined;
  const o = v as { items: unknown[]; whenFocused?: unknown };
  const items = o.items.slice(0, 50).flatMap((raw): Notice[] => {
    const n = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const id = typeof n.id === 'string' && /^ntc_[a-f0-9]{16}$/.test(n.id) ? n.id : undefined;
    const kind = NOTICE_KINDS.find((k) => k === n.kind);
    const title = text(n.title, NOTICE_LIMITS.title), body = text(n.body, NOTICE_LIMITS.body), at = text(n.at, 40), target = parseTarget(n.target);
    return id && kind && title && body !== undefined && at && target ? [{ id, kind, title, body, target, at }] : [];
  });
  return { items, whenFocused: o.whenFocused === true };
}

/**
 * Reminders, health warnings and tests always show; the rest only while no Agentic OS window is in front, unless the owner
 * chose that too. A health warning is rare (three at the most for a key's whole life) and is about something that stops
 * working, so it is not left to a dot in the status bar.
 */
export function showNow(n: Pick<Notice, 'kind'>, appInFront: boolean, whenFocused: boolean): boolean {
  return n.kind === 'reminder' || n.kind === 'health' || n.kind === 'test' || !appInFront || whenFocused;
}
