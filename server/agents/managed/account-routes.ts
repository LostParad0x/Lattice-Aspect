import fs from 'node:fs';
import path from 'node:path';
import type { AccountChoice, AccountRouteState } from '../../../shared/unified.js';
import type { AppConfig } from '../../config.js';
import { freshConfig } from '../../config/file.js';
import { coded } from '../../lib/http.js';
import { writeJsonAtomic } from '../../store.js';
import { claudeRoute, isClaudeChooserRoute, type ClaudeAuthRoute } from './claude-preflight.js';
import { codexRoute } from './codex-policy.js';
import type { RuntimeStatus } from '../../../shared/runtime-contract.js';

/**
 * Which account a managed runtime runs on, chosen in the app (2026-10-31). The route is a record of the person's own
 * authorization (docs/UNIFIED-AGENT-SYSTEM.md), and until now the only way to make it was to edit data/config.json by
 * hand, so New managed agent and every team form were dead ends on a friend's install. This writes the same keys. It
 * holds no secret: an API key is only checked for being present, and each turn still checks the runtime's own account
 * against the route before any input. A Claude subscription route is written only after Claude Code itself reports a
 * claude.ai sign-in. A hand-authored route stays fixed: the chooser's paired marker has to repeat the route exactly.
 */
type Provider = AccountRouteState['provider'];

const needsKey = (name: string) => `Set ${name} for your Windows account, then restart Lattice Aspect.`;

function codexChoices(env: NodeJS.ProcessEnv): AccountChoice[] {
  return [
    { id: 'chatgpt', label: 'My ChatGPT sign-in', note: 'Use the ChatGPT account you signed in to Codex with.', available: true },
    { id: 'apiKey', label: 'An OpenAI API key', note: 'Codex uses OPENAI_API_KEY. OpenAI bills it separately from any ChatGPT subscription.', available: !!env.OPENAI_API_KEY, ...(env.OPENAI_API_KEY ? {} : { reason: needsKey('OPENAI_API_KEY') }) },
  ];
}
type ClaudeSubscriptionState = NonNullable<AccountRouteState['claudeSubscription']>;

function claudeSubscriptionStatus(status: RuntimeStatus | undefined): ClaudeSubscriptionState {
  if (!status) return { state: 'not-checked', reason: 'Lattice Aspect has not checked Claude Code yet. Press Check again, then choose your subscription.' };
  if (!status.installed) return { state: 'missing', reason: 'Claude Code was not found on this PC. Install Claude Code, sign in with a Claude subscription, then press Check again.' };
  if (status.signedIn === 'no') return { state: 'signed-out', reason: 'Sign in to Claude Code with your Claude subscription, then press Check again.' };
  if (status.signedIn !== 'yes') return { state: 'unknown', reason: 'Lattice Aspect could not confirm Claude Code’s sign-in. Press Check again, then choose your subscription.' };
  if (status.method !== 'claude.ai') return { state: 'not-subscription', reason: 'Claude Code did not report a Claude subscription sign-in. Sign in to Claude Code, then press Check again.' };
  if (status.apiProvider === 'other') return { state: 'not-subscription', reason: 'Claude Code did not report its first-party Claude provider. Sign in to Claude Code with your Claude subscription, then press Check again.' };
  return { state: 'ready', ...(status.subscriptionType ? { requestedPlan: status.subscriptionType } : {}), ...(status.reportedPlan ? { reportedPlan: status.reportedPlan } : {}), reason: status.reportedPlan ? `Claude Code confirmed your Claude subscription. It reports “${status.reportedPlan}”.` : 'Claude Code confirmed your Claude subscription.' };
}

function claudeSubscriptionChoice(status: RuntimeStatus | undefined): AccountChoice {
  const subscription = claudeSubscriptionStatus(status), base = { id: 'subscription', label: 'Use my Claude subscription' };
  if (subscription.state !== 'ready') return { ...base, note: 'Managed Claude agents and teams can use the subscription you signed in with in Claude Code.', available: false, reason: subscription.reason };
  return { ...base, note: `Use your Claude subscription for managed agents and teams. Their turns count against that subscription.${subscription.reportedPlan ? ` Claude Code reports “${subscription.reportedPlan}”.` : ''}`, available: true };
}
function claudeChoices(env: NodeJS.ProcessEnv, status?: RuntimeStatus): AccountChoice[] {
  return [claudeSubscriptionChoice(status), { id: 'api-key', label: 'An Anthropic API key', note: 'Claude uses ANTHROPIC_API_KEY. Anthropic bills it separately from any Claude subscription.', available: !!env.ANTHROPIC_API_KEY, ...(env.ANTHROPIC_API_KEY ? {} : { reason: needsKey('ANTHROPIC_API_KEY') }) }];
}

function codexState(config: AppConfig, env: NodeJS.ProcessEnv): AccountRouteState {
  const route = config.providers.codexManagedRoute, choices = codexChoices(env);
  const current = codexRoute(route) ? { id: route.account as string, label: choices.find((c) => c.id === route.account)!.label, fixed: false } : null;
  return { provider: 'codex', current, choices };
}
type ClaudeSubscriptionRoute = Extract<ClaudeAuthRoute, { credential: 'subscription-oauth' }>;

function claudeState(config: AppConfig, env: NodeJS.ProcessEnv, status?: RuntimeStatus): AccountRouteState {
  const route = claudeRoute(config.providers.claudeManagedAuth, config.providers.claudeManagedRoute), choices = claudeChoices(env, status);
  let current: AccountRouteState['current'] = null;
  if (route?.apiKeySource === 'ANTHROPIC_API_KEY') current = { id: 'api-key', label: choices.find((choice) => choice.id === 'api-key')!.label, fixed: false };
  else if (route?.credential === 'subscription-oauth') {
    const chosen = isClaudeChooserRoute(route, config.providers.claudeManagedRouteChoice);
    const label = chosen || 'selection' in route ? 'Your Claude subscription' : `${route.subscriptionType} subscription`;
    current = chosen ? { id: 'subscription', label, fixed: false } : { id: null, label, fixed: true };
  }
  else if (route) current = { id: null, label: 'An approved provider route', fixed: true };
  return { provider: 'claude', current, choices, claudeSubscription: claudeSubscriptionStatus(status) };
}

export function accountRoutes(config: AppConfig, env: NodeJS.ProcessEnv = process.env, claudeStatus?: RuntimeStatus): Record<Provider, AccountRouteState> {
  return { claude: claudeState(config, env, claudeStatus), codex: codexState(config, env) };
}

/** Saves the choice to data/config.json and applies it to this run; null turns the runtime's route off again. */
export function chooseAccountRoute(config: AppConfig, provider: Provider, choice: string | null, env: NodeJS.ProcessEnv = process.env, claudeStatus?: RuntimeStatus): void {
  const state = accountRoutes(config, env, claudeStatus)[provider];
  if (state.current?.fixed) throw coded('This route was set by hand in data/config.json. Change it there.', 'CONFLICT');
  const picked = choice === null ? undefined : state.choices.find((c) => c.id === choice);
  if (choice !== null && !picked) throw coded('This is not an account the app offers.', 'BAD_REQUEST');
  if (picked && !picked.available) throw coded(picked.reason ?? 'This account is not available.', 'UNAVAILABLE');
  const file = path.join(config.dataDir, 'config.json');
  // a file the app makes itself carries this build's version (upgrade plan 1.10); one that is already there keeps the
  // version it has, or none, so a file from before versions is still read as it was written (config/legacy-v0.ts); a new
  // install's first file also says which modules it has off (upgrade plan 5.2, config/file.ts freshConfig)
  let saved: Record<string, unknown> = freshConfig();
  if (fs.existsSync(file)) {
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; }
    catch { throw coded('data/config.json could not be read, so nothing was changed. Fix or remove it, then try again.', 'CONFLICT'); }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw coded('data/config.json could not be read, so nothing was changed. Fix or remove it, then try again.', 'CONFLICT');
  }
  const providers = { ...(saved.providers as Record<string, unknown> | undefined) };
  if (provider === 'codex') {
    const route = choice === null ? undefined : { account: choice as 'chatgpt' | 'apiKey', modelProvider: 'openai' as const };
    if (route) providers.codexManagedRoute = route; else delete providers.codexManagedRoute;
    writeJsonAtomic(file, { ...saved, providers });
    config.providers.codexManagedRoute = route;
    return;
  }
  if (choice === 'subscription') {
    const subscription = claudeSubscriptionStatus(claudeStatus);
    if (subscription.state !== 'ready') throw coded(subscription.reason, 'UNAVAILABLE');
    const route: ClaudeSubscriptionRoute = { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' };
    providers.claudeManagedAuth = 'provider-approved';
    providers.claudeManagedRoute = route;
    providers.claudeManagedRouteChoice = { choice: 'subscription', route };
    writeJsonAtomic(file, { ...saved, providers });
    config.providers.claudeManagedAuth = 'provider-approved';
    config.providers.claudeManagedRoute = route;
    config.providers.claudeManagedRouteChoice = { choice: 'subscription', route };
    return;
  }
  delete providers.claudeManagedRoute;
  delete providers.claudeManagedRouteChoice;
  if (choice === null) delete providers.claudeManagedAuth; else providers.claudeManagedAuth = 'api-key-approved';
  writeJsonAtomic(file, { ...saved, providers });
  config.providers.claudeManagedAuth = choice === null ? 'blocked' : 'api-key-approved';
  config.providers.claudeManagedRoute = undefined;
  config.providers.claudeManagedRouteChoice = undefined;
}
