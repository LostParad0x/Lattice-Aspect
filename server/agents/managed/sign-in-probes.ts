import type { CliResult } from '../../providers/common.js';
import type { ClaudeSubscriptionType, SignedIn, SignInProbeKind } from '../../../shared/runtime-contract.js';

/**
 * The parsers for the sign-in probes the runtime contract declares (upgrade plan 3.2, 2026-11-10; runtime-contract.ts).
 * Their output shapes come from the vendors' documentation (docs/research/runtime-sign-in-probes.md) and were not run on
 * this PC, so each reads defensively: the exit code first, the text second, and anything unexpected (a timeout, an exit
 * code with no documented meaning, a shape it does not know) is unknown, never "signed out". Only the state and the
 * method the tool names are returned; the rest of the output (an email, an organization, a masked key) is dropped here.
 */

export interface SignInAnswer { signedIn: SignedIn; reason: string; method?: string; apiProvider?: 'firstParty' | 'other'; subscriptionType?: ClaudeSubscriptionType; reportedPlan?: string; unrecognizedSubscriptionLabel?: string }

const unknown = (reason: string): SignInAnswer => ({ signedIn: 'unknown', reason });

/** A probe that did not run to an exit of its own answers nothing (rule 1 of the research: never "signed out"). */
function unanswered(r: CliResult, command: string): SignInAnswer | undefined {
  if (r.timedOut) return unknown(`${command} did not answer within the time limit.`);
  if (r.code === null) return unknown(`${command} could not be run.`);
  return undefined;
}

const object = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text.trim());
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** claude auth status's documented authMethod values. */
const CLAUDE_METHODS = new Set(['claude.ai', 'oauth_token', 'api_key', 'api_key_helper', 'third_party']);
const CLAUDE_PLAN_NAMES = new Map<string, ClaudeSubscriptionType>([
  ['claude max', 'Claude Max'], ['max', 'Claude Max'],
  ['claude pro', 'Claude Pro'], ['pro', 'Claude Pro'],
  ['claude ultra', 'Claude Ultra'], ['ultra', 'Claude Ultra'],
]);

/** The status command has used both planDisplayName and subscriptionType. Keep only a known plan name; never infer one. */
function claudeSubscriptionType(value: unknown): ClaudeSubscriptionType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase();
  return CLAUDE_PLAN_NAMES.get(normalized);
}

/**
 * A reported plan can help a person recognise what Claude Code said, but status output is otherwise untrusted. Keep only
 * a short readable plan-style label: no control/path characters, email, credential vocabulary, or token-shaped value.
 * The label is display-only and never makes a route available.
 */
function reportedClaudePlanLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64 || /[^a-zA-Z0-9 _.+&()'-]/.test(value)) return undefined;
  const label = value.trim().replace(/ +/g, ' ');
  if (label.length < 2 || label.split(' ').length > 6 || !/^[A-Za-z0-9]/.test(label) || /[A-Za-z0-9]{24}/.test(label)) return undefined;
  if (!/[A-Za-z]/.test(label) || /^(?:constructor|prototype|__proto__)$/i.test(label) || /(?:^|\b)(?:api[ -]?key|token|secret|password|credential|bearer|oauth|anthropic)(?:\b|$)|\bsk-[A-Za-z0-9-]+\b/i.test(label)) return undefined;
  return label;
}

/**
 * `claude auth status --json`: exit 0 when signed in, 1 when not, with JSON whose authMethod is one of the documented
 * values (`none` when signed out). Both the exit code and the JSON must agree; anything else is unknown. Only the method
 * is kept, never the account, the organization or an email.
 */
export function parseClaudeAuthStatus(r: CliResult): SignInAnswer {
  const command = 'claude auth status';
  const early = unanswered(r, command);
  if (early) return early;
  const o = object(r.stdout);
  if (!o) return unknown(`${command} printed something this app does not recognise (exit code ${r.code}).`);
  const method = typeof o.authMethod === 'string' ? o.authMethod : undefined, loggedIn = typeof o.loggedIn === 'boolean' ? o.loggedIn : undefined;
  if (r.code === 0 && loggedIn !== false && method !== 'none' && (loggedIn === true || (method && CLAUDE_METHODS.has(method)))) {
    const plan = o.planDisplayName ?? o.subscriptionType, subscriptionType = claudeSubscriptionType(plan), reportedPlan = reportedClaudePlanLabel(plan), apiProvider = typeof o.apiProvider === 'string' ? (o.apiProvider === 'firstParty' ? 'firstParty' : 'other') : undefined;
    return { signedIn: 'yes', reason: `${command} answered: signed in.`, ...(method && CLAUDE_METHODS.has(method) ? { method } : {}), ...(apiProvider ? { apiProvider } : {}), ...(subscriptionType ? { subscriptionType } : {}), ...(reportedPlan ? { reportedPlan } : {}) };
  }
  if (r.code === 1 && loggedIn !== true && (method === 'none' || loggedIn === false)) return { signedIn: 'no', reason: `${command} answered: not signed in.` };
  return unknown(`${command} answered with exit code ${r.code} and a shape this app does not recognise.`);
}

/**
 * `codex login status`: exit 0 with "Logged in using ChatGPT" or "API key configured", exit 1 with "Not logged in". It
 * prints to stderr, a masked key among it: the text is matched here and never kept. Anything else (an error, another
 * wording) is unknown.
 */
export function parseCodexLoginStatus(r: CliResult): SignInAnswer {
  const command = 'codex login status';
  const early = unanswered(r, command);
  if (early) return early;
  const text = `${r.stdout}\n${r.stderr}`;
  if (r.code === 0 && /\blogged in using chatgpt\b/i.test(text)) return { signedIn: 'yes', reason: `${command} answered: signed in.`, method: 'ChatGPT' };
  if (r.code === 0 && /\b(?:api key configured|logged in using an? api key)\b/i.test(text)) return { signedIn: 'yes', reason: `${command} answered: an API key is configured (Codex checks it only when a request is sent).`, method: 'API key' };
  if (r.code === 1 && /\bnot logged in\b/i.test(text)) return { signedIn: 'no', reason: `${command} answered: not signed in.` };
  return unknown(`${command} answered with exit code ${r.code} and words this app does not recognise.`);
}

export function parseOpenCodeAccounts(r: CliResult): SignInAnswer {
  const command = 'opencode auth list';
  const early = unanswered(r, command);
  if (early) return early;
  if (r.code === 0) {
    try {
      const rows: unknown = JSON.parse(r.stdout);
      if (Array.isArray(rows) && rows.every(row => typeof row?.id === 'string' && Array.isArray(row.connections))) {
        return rows.some(row => row.connections.length > 0)
          ? { signedIn: 'yes', reason: 'OpenCode reports a configured provider connection. The first reply checks whether it works.' }
          : { signedIn: 'no', reason: 'OpenCode reported no configured provider connection.' };
      }
    } catch { /* An older command or a different output shape gives no account verdict. */ }
  }
  return unknown('OpenCode could not confirm a provider connection with its status command.');
}

export const SIGN_IN_PARSERS: Record<SignInProbeKind, (r: CliResult) => SignInAnswer> = {
  'claude-auth-status': parseClaudeAuthStatus,
  'codex-login-status': parseCodexLoginStatus,
  'opencode-auth-list': parseOpenCodeAccounts,
};
