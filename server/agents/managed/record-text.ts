import { redactSecrets } from '../redact.js';

/**
 * The text of a managed record as the service keeps it (service.ts): a request's title, scope and detail (what an approval
 * card shows) and every text in an event's detail. At most RECORD_TEXT_MAX characters, what looks like a secret redacted
 * (redact.ts), and control characters other than a line break, a carriage return and a tab dropped. Its own module since
 * 2026-11-11 (review of Strata's command tool, M1): a command is put on an approval card only when this leaves it as it is,
 * so the check and the card use one rule (local-command.ts commandCardProblem).
 */
export const RECORD_TEXT_MAX = 8000;
export const recordText = (value: unknown): string => [...redactSecrets(String(value ?? '').slice(0, RECORD_TEXT_MAX))].filter((ch) => ch.charCodeAt(0) >= 32 || ['\n', '\r', '\t'].includes(ch)).join('');

/** How much of a file change a request's parts keep (claude.ts claudeFileParts, acp-turn.ts acpRequestParts): each text at
 * most REQUEST_PART_TEXT characters, all of them together at most REQUEST_PART_BUDGET (the record keeps a detail to 8,000),
 * and at most REQUEST_PART_CHANGES changes. Here since 2026-12-01, so the ACP runtimes' requests keep the same bounds. */
export const REQUEST_PART_TEXT = 4000, REQUEST_PART_BUDGET = 8000, REQUEST_PART_CHANGES = 12;

/**
 * A text an adapter keeps of a call's output or input in its event (2026-12-01, the turn's rows for every runtime): at most
 * max characters, shown as its first max and an ellipsis when it was longer, the way Local · Strata shows its inputs
 * (local.ts), so the row can say the record was cut. cut: whether it was.
 */
export function boundText(value: string, max: number): { text: string; cut: boolean } {
  return value.length > max ? { text: `${value.slice(0, max)}…`, cut: true } : { text: value, cut: false };
}

/**
 * A call's arguments as an adapter keeps them in its event (2026-12-01): a plain object of at most `keys` entries, nested at
 * most `depth` levels and 32 items an array, each string bounded as boundText does. The service keeps the whole of an
 * event's detail only while it is under 16,000 characters (service.ts event), so an adapter bounds what it adds well inside
 * that. Anything that is not JSON data is left out.
 */
export function boundValue(value: unknown, max: number, keys = 24, depth = 3): unknown {
  if (typeof value === 'string') return boundText(value, max).text;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth <= 0) return undefined;
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => boundValue(v, max, keys, depth - 1)).filter((v) => v !== undefined);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, keys)) { const b = boundValue(v, max, keys, depth - 1); if (b !== undefined) out[k.slice(0, 80)] = b; }
    return out;
  }
  return undefined;
}
