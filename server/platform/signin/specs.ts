import type { StoredSignInSpec } from './core.js';
import type { StoredSignInProvider } from '../../../shared/usage-signin.js';

/**
 * Where each tool keeps its sign-in, and where each provider answers with usage, as data for the one reader (core.ts).
 * Claude Code and Codex: from docs/research/usage-sources.md, which read two MIT apps' source (OpenQuota and
 * TaskbarQuota, THIRD_PARTY_NOTICES.md) through a web fetcher. The Grok CLI, Cursor and Antigravity (2026-11-12): from
 * OpenQuota's own source as fetched that day (src-tauri/src/providers/{grok,cursor,antigravity}: auth.rs, client.rs,
 * mapper.rs), reimplemented here; no code was copied. Nothing here was probed against a real file, a real credential or
 * a real provider, so every field is taken from that source alone, and the parsers (readers.ts) take an answer that does
 * not match as no reading, never a guess.
 *
 * Only these facts are ever read beside the token itself (core.ts reads only what a spec names): Claude's plan names,
 * Codex's account id and Cursor's plan name. Nothing here renews, writes or sends a sign-in anywhere but its provider.
 * OpenQuota's token renewals (Grok's, Cursor's, and Google's for Antigravity, with an embedded client secret) and its
 * write-back of a renewed token are left out on purpose: a lapsed sign-in is said, and the tool renews it itself.
 */

export interface UsageSourceSpec {
  provider: StoredSignInProvider;
  /** What the core needs: the stores, the token's place and the provider's exact hosts. */
  signIn: StoredSignInSpec;
  /** Whose usage it is, for the Settings paragraph. */
  company: string;
  /** Where the tool keeps its sign-in, in words for the Settings paragraph (never a path); "on this PC" by default. */
  kept?: string;
  /** The usage address. A GET with no side effect, or a POST that only reads (`method`). */
  url: string;
  /** Asked in turn when the address before failed for any reason but a refused sign-in (Antigravity's second host). */
  fallbackUrls?: string[];
  method?: 'GET' | 'POST';
  /** A POST's JSON body. */
  body?: Record<string, unknown>;
  /** The headers the source names, besides the ones the core owns (the sign-in, the User-Agent, a POST's Content-Type). */
  headers: Record<string, string>;
  /** A second address that names the plan, asked with the same headers after a reading (one GET; its failure is no fault). */
  plan?: { url: string; field: string };
  /** The facts the plan is named in, in the tool's own sign-in, when the provider's answer does not name it. */
  planFacts?: string[];
}

export const CLAUDE_SOURCE: UsageSourceSpec = {
  provider: 'claude',
  company: 'Anthropic',
  signIn: {
    id: 'claude', tool: 'Claude Code',
    stores: [{
      // research: `<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json` (OpenQuota, providers/claude/auth.rs)
      env: 'CLAUDE_CONFIG_DIR', home: ['.claude'], name: '.credentials.json',
      token: ['claudeAiOauth', 'accessToken'],
      // not named by the research: Claude Code's file is known to keep the expiry beside the token in milliseconds. If it
      // is not there the core reports no expiry and a lapsed sign-in shows as the provider's 401 instead.
      expiresAt: ['claudeAiOauth', 'expiresAt'],
      // research: the plan comes from the local credentials' `subscription_type` and `rate_limit_tier`; the spelling in
      // the file is not certain, so both spellings are asked for and the first present is used
      facts: { plan: ['claudeAiOauth', 'subscriptionType'], planSnake: ['claudeAiOauth', 'subscription_type'], tier: ['claudeAiOauth', 'rateLimitTier'], tierSnake: ['claudeAiOauth', 'rate_limit_tier'] },
    }],
    hosts: ['api.anthropic.com'],
  },
  // research: TaskbarQuota asks https://api.anthropic.com/api/oauth/usage (with ?cedar_ember=1, an extra it alone sends);
  // OpenQuota asks `{base}/api/oauth/usage`. The plain address is used.
  url: 'https://api.anthropic.com/api/oauth/usage',
  // research: OpenQuota sends anthropic-beta: oauth-2025-04-20 (it also sends a User-Agent copied from Claude Code; this
  // app never does: the core sends its own)
  headers: { 'anthropic-beta': 'oauth-2025-04-20' },
  planFacts: ['plan', 'planSnake'],
};

export const CODEX_SOURCE: UsageSourceSpec = {
  provider: 'codex',
  company: 'OpenAI',
  signIn: {
    id: 'codex', tool: 'Codex',
    stores: [
      // research: `<CODEX_HOME or ~/.codex>/auth.json`, `tokens.access_token` and `tokens.account_id` (both apps)
      { env: 'CODEX_HOME', home: ['.codex'], name: 'auth.json', token: ['tokens', 'access_token'], facts: { account: ['tokens', 'account_id'] } },
      // research: OpenQuota also looks in ~/.config/codex/auth.json
      { home: ['.config', 'codex'], name: 'auth.json', token: ['tokens', 'access_token'], facts: { account: ['tokens', 'account_id'] } },
    ],
    hosts: ['chatgpt.com'],
  },
  // research: GET https://chatgpt.com/backend-api/wham/usage (both apps). Their other addresses, the reset-credit read and
  // the POST that spends a reset credit, are never asked: this app asks only this one.
  url: 'https://chatgpt.com/backend-api/wham/usage',
  headers: {},
};

/**
 * The Grok CLI (xAI). One allowance with Grok Bot (the owner, 2026-11-12), so this one reading stands for both (platform/usage.ts).
 */
export const GROK_SOURCE: UsageSourceSpec = {
  provider: 'grok',
  company: 'xAI',
  kept: 'in its own sign-in file on this PC',
  signIn: {
    id: 'grok', tool: 'Grok CLI',
    // OpenQuota (grok/auth.rs): `~/.grok/auth.json` is an object whose top entries, whatever their names, may each hold a
    // `key`: every entry with a non-empty `key` is a sign-in, in the file's order. Grok 1.0.77 no longer keeps it under the
    // entry the CLI's README named (accounts.x.ai's sign-in address), which is why the first reader of this file found
    // nothing (2026-11-12); that entry still counts, as any other. Its expiry: the token's own JWT `exp`, else the entry's
    // `expires_at` or `expires` (RFC 3339). GROK_HOME names the folder, as the README says (OpenQuota reads ~/.grok only).
    stores: [{ env: 'GROK_HOME', home: ['.grok'], name: 'auth.json', token: ['*', 'key'], expiresAt: [['*', 'expires_at'], ['*', 'expires']], jwtExpiry: true }],
    hosts: ['cli-chat-proxy.grok.com'],
    // Grok 1.0.77's guide: it refreshes the tokens in auth.json itself; the README: "Run `grok login` to refresh."
    renew: 'Open the Grok CLI once so it renews it, or run grok login.',
    // README: a company's own proxy (GROK_CLI_CHAT_PROXY_BASE_URL), its own sign-in program (auth_provider_command in
    // config.toml's [auth], or GROK_AUTH_PROVIDER_COMMAND), or its own OIDC sign-in ([grok_com_config.oidc] in config.toml,
    // or GROK_OIDC_ISSUER and GROK_OIDC_CLIENT_ID). Any of them and this app does not read the usage (a review, 2026-11-10).
    companySignIn: {
      env: ['GROK_CLI_CHAT_PROXY_BASE_URL', 'GROK_AUTH_PROVIDER_COMMAND', 'GROK_OIDC_ISSUER', 'GROK_OIDC_CLIENT_ID'],
      files: [{ env: 'GROK_HOME', home: ['.grok'], name: 'config.toml', keys: [{ key: 'auth_provider_command', says: 'an auth_provider_command in its config.toml' }, { key: 'oidc', says: 'an OIDC sign-in in its config.toml' }] }],
    },
  },
  // OpenQuota (grok/client.rs): GET with the sign-in, X-XAI-Token-Auth: xai-grok-cli (what kind of token is sent) and
  // Accept: application/json. Its own User-Agent is its own; so is this app's. The Grok CLI's version headers are not sent.
  url: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
  headers: { 'X-XAI-Token-Auth': 'xai-grok-cli' },
  // OpenQuota: the plan's display name is `subscription_tier_display` of GET /v1/settings
  plan: { url: 'https://cli-chat-proxy.grok.com/v1/settings', field: 'subscription_tier_display' },
};

/** Antigravity (Google; the agy CLI and the Antigravity app). Pools by model family: Gemini, and Claude with the others. */
export const ANTIGRAVITY_SOURCE: UsageSourceSpec = {
  provider: 'antigravity',
  company: 'Google',
  kept: 'in Windows Credential Manager on this PC',
  signIn: {
    id: 'antigravity', tool: 'Antigravity',
    // OpenQuota (antigravity/auth.rs, providers/credential_store.rs): the generic credential `gemini:antigravity`, kept by
    // go-keyring; its blob may be wrapped as `go-keyring-base64:<base64>`; JSON with the access token as `access_token`
    // or `accessToken`, at its top or under `token`, and its expiry as `expiry` or `expires_at` (RFC 3339). Read through
    // Windows' own credential API (stores.ts), only on Windows. The renewal token beside it is
    // never read.
    stores: [{
      kind: 'windows-credential', target: 'gemini:antigravity',
      token: [['token', 'access_token'], ['token', 'accessToken'], ['access_token'], ['accessToken'], ['token']],
      expiresAt: [['token', 'expiry'], ['token', 'expires_at'], ['token', 'expiresAt'], ['expiry'], ['expires_at'], ['expiresAt']],
    }],
    hosts: ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'],
    renew: 'Run agy once and it renews it.',
    // Google's access token lasts an hour and only agy renews it, so the row goes quiet about an hour after agy was last
    // used (the owner, 2026-12-27: this app no longer renews it with Google's own client values).
    // OpenQuota (antigravity/client.rs) asks this route with User-Agent: antigravity. Whether the route needs it is not
    // known; it is sent as OpenQuota sends it, so the reading is asked as the one that is known to answer.
    userAgent: 'antigravity',
    // Asked that way, the answer on the owner's account held the Claude and GPT pools alone, on every one of 241 kept
    // readings (2026-11-13 to 11-24) and again once every pool the answer names was read. CC Switch's notes on the same route
    // (src-tauri/src/services/agy_account/quota.rs, read 2026-11-24 for the facts, no code taken) say why, as measured by
    // its authors: Google decides what to answer by the User-Agent. Without `antigravity` it refuses (403); with it but
    // without `antigravity/cli/<version>`, or with a version below 1.2.0, it answers with the Claude and GPT group only and
    // leaves the Gemini group out. CC Switch sends its own name with that mark in brackets, completed with the version of
    // the agy installed. So does this app (core.ts, `clientMark`), with the version agy last reported here, first; the
    // plain ask above stays as the fallback, and what each ask answered is kept as structure for the page (readers.ts,
    // the answer's shape), so this is seen on a real answer and not taken on trust a third time.
    clientMark: 'antigravity/cli/',
  },
  // OpenQuota: POST {base}/v1internal:retrieveUserQuotaSummary with the body {}, Accept: application/json, the daily host
  // first and then the other. Its fallbacks (fetchAvailableModels, retrieveUserQuota, the running language server) are
  // not asked here.
  url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  fallbackUrls: ['https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'],
  method: 'POST',
  body: {},
  headers: {},
};

export const USAGE_SOURCES: readonly UsageSourceSpec[] = [CLAUDE_SOURCE, CODEX_SOURCE, GROK_SOURCE, ANTIGRAVITY_SOURCE];

export const usageSource = (provider: string): UsageSourceSpec | undefined => USAGE_SOURCES.find((s) => s.provider === provider);
