import type { ISODate } from './types.js';

/**
 * What pays once an included allowance is used up (the owner, 2026-12-23): the ChatGPT account's credits for Codex, Anthropic's extra usage for Claude. Every
 * figure is the provider's own, and the provider does the switching: nothing here turns paid use on. Having credits is not
 * using them (Codex reports the same balance before the week runs out), so they pay only while a limit is used up, the
 * provider reports no stop, and that limit has not started over since.
 */
export interface UsageCredits {
  name: 'credits' | 'extra usage';
  unlimited?: boolean;
  /** Credits left, a count and not money (Codex). */
  balance?: number;
  /** Extra usage spent this month and its monthly limit, in the currency's own unit (Claude). No limit: none was given. */
  spent?: number;
  limit?: number;
  currency?: string;
}

/** A usage window in either report: the reader's (name) or the row's (label). */
export interface CoveredWindow {
  name?: string;
  label?: string;
  kind?: string;
  usedPercent?: number;
  resetsAt?: ISODate;
  status?: string;
  /** The provider reported that credits or extra usage serve requests past this window. */
  overage?: boolean;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const currencyOf = (c: unknown): string => (typeof c === 'string' && /^[a-z]{3}$/i.test(c.trim()) ? c.trim().toUpperCase() : 'USD');
const money = (n: number, currency: string): string => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);

/** Codex's credits, from its rate limits in either spelling: `credits: { has_credits, unlimited, balance: "48210.75…" }`.
 * Undefined when the account has none. */
export function codexCredits(rl: any): UsageCredits | undefined {
  const c = rl?.credits;
  if (!c || typeof c !== 'object') return undefined;
  if (c.unlimited === true) return { name: 'credits', unlimited: true };
  const balance = typeof c.balance === 'string' && /^\d{1,15}(\.\d{1,20})?$/.test(c.balance.trim()) ? Number(c.balance) : finite(c.balance) && c.balance >= 0 ? c.balance : undefined;
  if ((c.has_credits ?? c.hasCredits) !== true || balance === 0) return undefined;
  return { name: 'credits', ...(balance !== undefined ? { balance } : {}) };
}

/** Whether Codex reports a stop that credits do not lift: credits depleted, a workspace's cap, or a spending control. The
 * plan's own limit (rate_limit_reached) is the one they do lift. */
export function codexStopped(rl: any): boolean {
  const reached = rl?.rate_limit_reached_type ?? rl?.rateLimitReachedType;
  return (!!reached && reached !== 'rate_limit_reached') || (rl?.spend_control_reached ?? rl?.spendControlReached) === true;
}

/** Claude's extra usage, from its usage answer's `extra_usage`: is_enabled, used_credits and monthly_limit in the
 * currency's smallest unit (cents), as Claude Code itself reads them; a null limit is no limit. Undefined when it is off
 * or Anthropic gives a reason it cannot pay. */
export function claudeCredits(extra: any): UsageCredits | undefined {
  if (extra?.is_enabled !== true || (typeof extra.disabled_reason === 'string' && extra.disabled_reason)) return undefined;
  const currency = currencyOf(extra.currency);
  let unit = 100;
  try { unit = 10 ** (new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2); } catch { /* cents */ }
  const amount = (v: unknown) => (finite(v) && v >= 0 ? v / unit : undefined);
  const spent = amount(extra.used_credits), limit = amount(extra.monthly_limit);
  return { name: 'extra usage', currency, ...(spent !== undefined ? { spent } : {}), ...(limit !== undefined ? { limit } : {}) };
}

/** Whether there is anything left to pay with: extra usage at its monthly limit pays for nothing. */
export const creditsHaveRoom = (c: UsageCredits): boolean => c.limit === undefined || c.spent === undefined || c.spent < c.limit;

/** A window that is used up now and served anyway: never one that started over since the reading, nor one with room left
 * (Claude's report marks every window of a turn that ran on extra usage). */
export function covered(w: CoveredWindow, now: number): boolean {
  if (!w.overage || (w.resetsAt && Date.parse(w.resetsAt) <= now)) return false;
  return w.usedPercent !== undefined ? w.usedPercent >= 100 : w.status === 'rejected';
}

/** A limit on one model or family ("weekly window (Fable)"); Codex's slot words are not a model. */
const oneModel = (w: CoveredWindow) => /\((?!(?:primary|secondary)\))[^()]+\)$/i.test(w.label ?? w.name ?? '');

/** The used-up limit the credits stand in for now, the weekly one first; undefined while the allowance itself still pays,
 * and when only one model's limit is out. */
export function paidPast<W extends CoveredWindow>(u: { credits?: UsageCredits; windows: readonly W[] }, now: number): W | undefined {
  const out = u.credits ? u.windows.filter((w) => covered(w, now) && !oneModel(w)) : [];
  return out.find((w) => w.kind === 'weekly') ?? out[0];
}

/** The amount as a figure and its words: "48,210" and "credits left"; "$12.40" and "extra usage spent" of "$50.00". */
export function creditsAmount(c: UsageCredits): { figure: string; unit: string; of?: string } | undefined {
  if (c.unlimited) return { figure: 'Unlimited', unit: c.name };
  if (c.balance !== undefined) return { figure: Math.floor(c.balance).toLocaleString('en-US'), unit: 'credits left' };
  if (c.spent !== undefined) return { figure: money(c.spent, c.currency ?? 'USD'), unit: 'extra usage spent', ...(c.limit !== undefined ? { of: money(c.limit, c.currency ?? 'USD') } : {}) };
  return undefined;
}

/** "48,210 credits left", "$12.40 of $50.00 extra usage spent"; undefined when the provider gave no amount. */
export function creditsText(c: UsageCredits): string | undefined {
  const a = creditsAmount(c);
  return a && `${a.figure} ${a.of ? `of ${a.of} ` : ''}${a.unit}`;
}
