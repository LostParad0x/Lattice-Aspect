import { coded } from '../lib/http.js';
import type { SecretProtector } from '../lib/dpapi.js';
import { SecretStore } from '../lib/secret-store.js';
import { HUB_BASE, hubWhoAmI, type HfWhoAmIResult } from './hub.js';
import type { HubAuthView } from '../../shared/local-hub.js';

/**
 * Optional user-supplied Hugging Face token for gated and private model repositories (Stage 2, 2026-11-24).
 *
 * Security invariants:
 * - Stored ONLY in Lattice Aspect's own SecretStore (`data/local-models/hf-token.json`, DPAPI-encrypted for the current
 *   Windows user). Never reads HF_TOKEN from the environment and never reads another tool's token file.
 * - Never logged, never returned on any route, never echoed in an error message, never persisted in a manifest, cache,
 *   prompt, or anything an agent or voice brain can read.
 * - Released ONLY via authorizationFor(origin) when origin exactly equals https://huggingface.co (or a test hubBase),
 *   and ONLY when a repository requires authentication (public models stay unauthenticated).
 * - Account summary holds ONLY { name, role } from /api/whoami-v2, kept in memory only.
 */

const TOKEN_FILE = 'local-models/hf-token.json';
const TOKEN_ENTROPY = 'agentic-os-local-hf-token';
const WRITE_ROLE_NOTE = 'This token has write access. Lattice Aspect only reads models — a read-only fine-grained token is safer.';

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface HubAuthOptions {
  dataDir: string;
  /** Tests only: stand-in DPAPI protector. */
  protector?: SecretProtector;
  /** Tests only: loopback stand-in base in place of https://huggingface.co. */
  hubBase?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

const hasControlOrSpace = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 32 || c === 127) return true;
  }
  return false;
};

/** Validate a pasted Hugging Face access token without ever quoting its value in an error message. */
export function validateHfToken(value: string): string | undefined {
  if (!value) return 'Paste a Hugging Face access token starting with hf_.';
  if (hasControlOrSpace(value)) return 'A Hugging Face token may not contain spaces or line breaks.';
  if (!value.startsWith('hf_')) return 'A Hugging Face access token starts with hf_.';
  if (value.length < 10 || value.length > 256 || !/^hf_[A-Za-z0-9]+$/.test(value)) {
    return 'That does not have the shape of a Hugging Face access token (hf_ followed by letters and digits).';
  }
  return undefined;
}

export class HubAuth {
  private readonly store: SecretStore;
  private readonly allowedOrigin: string;
  private account: HfWhoAmIResult | null = null;
  private gen = 0;
  private inflight: Promise<void> | null = null;

  constructor(private readonly opts: HubAuthOptions) {
    this.allowedOrigin = new URL(opts.hubBase ?? HUB_BASE).origin;
    this.store = new SecretStore(opts.dataDir, {
      file: TOKEN_FILE,
      entropy: TOKEN_ENTROPY,
      label: 'The Hugging Face token',
      validate: validateHfToken,
      ...(opts.protector ? { protector: opts.protector } : {}),
    });
  }

  /** Current non-sensitive status: secret state + cached { name, role } only. Never returns the token. */
  view(): HubAuthView {
    const s = this.store.view();
    if (s.state !== 'saved') {
      return { state: s.state, account: null, ...(s.note ? { note: s.note } : {}) };
    }
    const note = this.account?.canWrite ? WRITE_ROLE_NOTE : undefined;
    return { state: 'saved', account: this.account ? { name: this.account.name, role: this.account.role } : null, ...(note ? { note } : {}) };
  }

  private refreshFromHub(): Promise<void> {
    if (this.inflight) return this.inflight;
    const g = this.gen;
    const run = (async () => {
      try {
        const auth = await this.authorizationFor(this.allowedOrigin);
        if (!auth || this.gen !== g) return;
        const account = await hubWhoAmI(auth, {
          ...(this.opts.hubBase ? { hubBase: this.opts.hubBase } : {}),
          ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
          ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
        });
        if (this.gen === g) this.account = account;
      } catch {
        // Offline, timeout, or rejected on a status read: keep saved state; Check surfaces the error explicitly.
      }
    })().finally(() => { if (this.inflight === run) this.inflight = null; });
    this.inflight = run;
    return run;
  }

  /** Wait for initial SecretStore decryption check; if a token is saved and unchecked in this run, re-verify via whoami-v2 so account summary and write warnings survive restarts. */
  async readyView(opts: { allowNetwork?: boolean } = {}): Promise<HubAuthView> {
    const v = await this.store.ready();
    if (v.state === 'saved' && !this.account && opts.allowNetwork !== false) {
      await this.refreshFromHub();
    }
    return this.view();
  }

  /** Fast check whether a decrypted token is currently saved. */
  hasToken(): boolean {
    return this.store.state() === 'saved';
  }

  /** Wait for any startup decryption check, then return whether a valid token is saved. */
  async readyHasToken(): Promise<boolean> {
    const v = await this.store.ready();
    return v.state === 'saved';
  }

  /**
   * Return the Authorization header value ONLY for the exact allowed Hub origin (https://huggingface.co or test hubBase).
   * Returns undefined when no token is saved or when origin does not match. Never forwards to any other origin.
   */
  async authorizationFor(origin: string): Promise<string | undefined> {
    if (origin !== this.allowedOrigin) return undefined;
    const token = await this.store.get();
    return token ? `Bearer ${token}` : undefined;
  }

  /** Validate, verify with /api/whoami-v2 (no redirects, Hub origin only), then save encrypted via SecretStore. */
  async save(rawToken: unknown): Promise<HubAuthView> {
    if (typeof rawToken !== 'string') throw coded('Send the Hugging Face token as text.', 'BAD_REQUEST');
    const trimmed = rawToken.trim();
    const bad = validateHfToken(trimmed);
    if (bad) throw coded(bad, 'BAD_REQUEST');
    const account = await hubWhoAmI(`Bearer ${trimmed}`, {
      ...(this.opts.hubBase ? { hubBase: this.opts.hubBase } : {}),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
    });
    this.gen += 1;
    await this.store.save(trimmed);
    this.account = account;
    return this.view();
  }

  /** Re-verify the saved token against /api/whoami-v2 and refresh the in-memory { name, role, canWrite } summary. */
  async check(): Promise<HubAuthView> {
    const g = this.gen;
    const auth = await this.authorizationFor(this.allowedOrigin);
    if (!auth) throw coded('No Hugging Face token is saved yet.', 'NOT_FOUND');
    const account = await hubWhoAmI(auth, {
      ...(this.opts.hubBase ? { hubBase: this.opts.hubBase } : {}),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
    });
    if (this.gen === g) this.account = account;
    return this.view();
  }

  /** Remove the saved token from SecretStore and clear the in-memory account summary. Touches no network. */
  clear(): HubAuthView {
    this.gen += 1;
    this.store.clear();
    this.account = null;
    return this.view();
  }
}
