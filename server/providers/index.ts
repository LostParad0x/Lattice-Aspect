import fs from 'node:fs';
import path from 'node:path';
import type { AgentProvider, AgentTurn, ProviderCapability, ProviderStatus } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import { discoverClaude, listClaudeSessions, readClaudeSessionExcerpt } from './claude.js';
import { discoverCodex, listCodexSessions, readCodexSessionExcerpt } from './codex.js';
import { readWindowsPathNowAsync, resolveBinary, resolveBinaryAsync, selectedBinary, type ResolvedBinary } from './common.js';
import { defaultGrokBinary } from '../agents/managed/crew-binaries.js';
import { TurnRunner, type TurnRecord } from '../agents/runner.js';
import { writeJsonAtomic } from '../store.js';

type Verified = Partial<Record<ProviderCapability['key'], { verifiedAt: string; evidence: string }>>;
const providerBinary = (p: AppConfig['providers'], provider: AgentProvider) => provider === 'claude' ? p.claudeBinary : provider === 'opencode' ? p.opencodeBinary ?? 'opencode' : provider === 'antigravity' ? p.antigravityBinary ?? 'agy' : provider === 'grok' ? p.grokBinary ?? defaultGrokBinary() : p.codexBinary;

export class ProviderRegistry {
  private cache = new Map<string, { at: number; status: Promise<ProviderStatus> }>();
  private binaries = new Map<string, { at: number; bin?: ResolvedBinary }>();
  private refreshing = new Map<string, Promise<ResolvedBinary | undefined>>();
  private verifiedFile: string;
  private verified: Record<'claude' | 'codex', Verified> = { claude: {}, codex: {} };
  /** Every provider turn Agentic OS runs (Agents-view messages and new agents) goes through this runner. */
  readonly runner: TurnRunner;
  /** Where a provider's own rate-limit report from a turn goes (the outbox keeps the newest; orchestration/usage.ts). */
  onUsage?: (provider: AgentProvider, info: unknown, at: string) => void;
  /** Where the structured records of turns Agentic OS runs go (Live Activity; activity/service.ts). Observation only. */
  onActivity?: (r: TurnRecord) => void;

  constructor(
    private readonly config: AppConfig,
    runnerOptions: { onFinish?: (turn: AgentTurn) => void } = {},
  ) {
    this.verifiedFile = path.join(config.dataDir, 'provider-verifications.json');
    try {
      if (fs.existsSync(this.verifiedFile)) this.verified = { claude: {}, codex: {}, ...JSON.parse(fs.readFileSync(this.verifiedFile, 'utf8')) };
    } catch {
      // ignore
    }
    this.runner = new TurnRunner({ resolve: (p) => this.resolve(p), dataDir: config.dataDir, onFinish: (t) => runnerOptions.onFinish?.(t), onUsage: (p, info, at) => this.onUsage?.(p, info, at), onActivity: (r) => this.onActivity?.(r) });
  }

  /** Ordinary binary results live for a minute. A person-initiated detector result, including a confirmed miss, stays
   * authoritative until the next detector scan: Check again is how a newcomer replaces that miss after installation. */
  resolve(provider: AgentProvider): ResolvedBinary | undefined {
    if (provider === 'cursor') return undefined;
    const named = providerBinary(this.config.providers, provider);
    const key = `${provider}\u0000${named}`;
    // A detector's latest async selection (including a confirmed miss) wins over this registry's older one-minute
    // result. This matters after an installer changes PATH while the desktop app stays open; turns still pin it before launch.
    const selected = selectedBinary(named);
    if (selected.known) {
      this.binaries.set(key, { at: Date.now(), ...(selected.bin ? { bin: selected.bin } : {}) });
      return selected.bin;
    }
    const hit = this.binaries.get(key);
    if (hit?.bin && Date.now() - hit.at < 60_000) return hit.bin;
    const bin = resolveBinary(named);
    this.binaries.set(key, { at: Date.now(), ...(bin ? { bin } : {}) });
    return bin;
  }

  /** Single-flight async binary lookup caching both hits and misses keyed by exact configured binary string (60s TTL). */
  refreshBinaryAsync(provider: AgentProvider): Promise<ResolvedBinary | undefined> {
    if (provider === 'cursor') return Promise.resolve(undefined);
    const named = providerBinary(this.config.providers, provider);
    const key = `${provider}\u0000${named}`;
    if (path.isAbsolute(named) || named.includes('/') || named.includes('\\')) {
      const bin = path.isAbsolute(named) ? resolveBinary(named) : undefined;
      this.binaries.set(key, { at: Date.now(), ...(bin ? { bin } : {}) });
      return Promise.resolve(bin);
    }
    const inFlight = this.refreshing.get(key);
    if (inFlight) return inFlight;
    const work = resolveBinaryAsync(named, { warmUp: true })
      .then((bin) => {
        this.binaries.set(key, { at: Date.now(), ...(bin ? { bin } : {}) });
        return bin;
      })
      .catch(() => {
        this.binaries.set(key, { at: Date.now() });
        return undefined;
      })
      .finally(() => {
        if (this.refreshing.get(key) === work) this.refreshing.delete(key);
      });
    this.refreshing.set(key, work);
    return work;
  }

  /**
   * Non-blocking binary lookup for hot paths on the service thread: never spawns synchronous `where.exe`/`which`.
   * Explicit paths resolve immediately via file stat; bare command names return cached hits/misses (60s TTL) and
   * kick off a single-flight background `resolveBinaryAsync` refresh when unprimed or expired.
   */
  resolveNonBlocking(provider: AgentProvider): ResolvedBinary | undefined {
    return this.resolveAvailability(provider, 'view');
  }

  /** Admission shares the view's detector and fresh cache, but must settle a missing or expired entry. */
  resolveAvailability(provider: AgentProvider, purpose: 'view' | 'admission'): ResolvedBinary | undefined {
    if (provider === 'cursor') return undefined;
    const named = providerBinary(this.config.providers, provider);
    const key = `${provider}\u0000${named}`;
    const selected = selectedBinary(named);
    if (selected.known) {
      this.binaries.set(key, { at: Date.now(), ...(selected.bin ? { bin: selected.bin } : {}) });
      return selected.bin;
    }
    if (path.isAbsolute(named) || named.includes('/') || named.includes('\\')) {
      const bin = path.isAbsolute(named) ? resolveBinary(named) : undefined;
      this.binaries.set(key, { at: Date.now(), ...(bin ? { bin } : {}) });
      return bin;
    }
    const hit = this.binaries.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.bin;
    if (purpose === 'admission') return this.resolve(provider);
    void this.refreshBinaryAsync(provider);
    return hit?.bin;
  }

  /**
   * Async binary lookup for turn/session start paths (never spawns synchronous `where.exe`/`which`):
   * - Detector selections (`selectedBinary`) and explicit paths resolve immediately without `where.exe`.
   * - Fresh cached entries (< 60s) return immediately.
   * - Cold cache (`!hit`) awaits single-flight `refreshBinaryAsync(provider)` off the service thread so the
   *   first turn never receives a cold empty miss.
   * - Warm-but-expired entries return the cached binary immediately and trigger background single-flight refresh.
   */
  async resolveAsync(provider: AgentProvider): Promise<ResolvedBinary | undefined> {
    if (provider === 'cursor') return undefined;
    const named = providerBinary(this.config.providers, provider);
    const key = `${provider}\u0000${named}`;
    const selected = selectedBinary(named);
    if (selected.known) {
      this.binaries.set(key, { at: Date.now(), ...(selected.bin ? { bin: selected.bin } : {}) });
      return selected.bin;
    }
    if (path.isAbsolute(named) || named.includes('/') || named.includes('\\')) {
      const bin = path.isAbsolute(named) ? resolveBinary(named) : undefined;
      this.binaries.set(key, { at: Date.now(), ...(bin ? { bin } : {}) });
      return bin;
    }
    const hit = this.binaries.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.bin;
    if (!hit) return this.refreshBinaryAsync(provider);
    void this.refreshBinaryAsync(provider);
    return hit.bin;
  }

  binaryLookupPending(provider: AgentProvider): boolean {
    if (provider === 'cursor') return false;
    const key = provider + '\u0000' + providerBinary(this.config.providers, provider);
    const hit = this.binaries.get(key);
    return (!hit || Date.now() - hit.at >= 60_000) && this.refreshing.has(key);
  }

  isVerified(provider: 'claude' | 'codex', key: ProviderCapability['key']): boolean {
    return !!this.verified[provider][key];
  }

  markVerified(provider: 'claude' | 'codex', key: ProviderCapability['key'], evidence: string): void {
    this.verified[provider][key] = { verifiedAt: new Date().toISOString(), evidence };
    writeJsonAtomic(this.verifiedFile, this.verified);
    this.cache.delete(provider);
  }

  /** Capability discovery is cached for a minute; concurrent callers share one in-flight check. */
  async status(provider: 'claude' | 'codex', force = false, windowsPath?: readonly string[]): Promise<ProviderStatus> {
    const cached = this.cache.get(provider);
    if (!force && cached && Date.now() - cached.at < 60_000) return cached.status;
    const named = providerBinary(this.config.providers, provider);
    // Settings › provider refresh is another person-initiated scan. It uses the same bounded current PATH snapshot as
    // runtime detection rather than discoverClaude/discoverCodex's historical synchronous PATH resolution.
    const lookup = force
      ? (async () => resolveBinaryAsync(named, { fresh: true, windowsPath: windowsPath ?? await readWindowsPathNowAsync() }))()
      : this.resolveAsync(provider);
    const status = lookup.then(bin => provider === 'claude'
      ? discoverClaude(named, this.verified.claude, bin ?? null)
      : discoverCodex(named, this.verified.codex, bin ?? null));
    this.cache.set(provider, { at: Date.now(), status });
    status.catch(() => { if (this.cache.get(provider)?.status === status) this.cache.delete(provider); });
    return status;
  }

  async all(force = false): Promise<ProviderStatus[]> {
    const windowsPath = force ? await readWindowsPathNowAsync() : undefined;
    return Promise.all([this.status('claude', force, windowsPath), this.status('codex', force, windowsPath)]);
  }

  listSessions(provider: 'claude' | 'codex', limit: number, cwd?: string) {
    return provider === 'claude' ? listClaudeSessions(limit, cwd) : listCodexSessions(limit, cwd);
  }

  excerpt(provider: 'claude' | 'codex', sessionId: string) {
    return provider === 'claude' ? readClaudeSessionExcerpt(sessionId) : readCodexSessionExcerpt(sessionId);
  }
}
