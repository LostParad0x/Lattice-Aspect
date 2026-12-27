import type { PowerShellAdapterOptions } from './powershell-adapter.js';
import { PosixProcessHost, type PosixProcessInspector } from './posix-host.js';
import {
  RustWin32BrokerClient,
  type RustBrokerClientOptions,
} from './rust-broker-client.js';
import type { ProcessHost } from './contract.js';
import { primeWindowsSelf } from './windows-self.js';

export * from './contract.js';
export {
  BrokerUnavailableError,
  buildWindowsCommandLine,
  quoteWindowsArg,
  resolveRustBrokerBinaryPath,
  RustWin32BrokerClient,
  type RustBrokerClientOptions,
  type StreamedRuntimeSpawnReply,
  type StreamedRuntimeSpawnRequest,
  type StreamedRuntimeSpawnWatch,
} from './rust-broker-client.js';
export type { PowerShellAdapterOptions } from './powershell-adapter.js';
export { parseLinuxProcStatStartTicks, PosixProcessHost, type PosixProcessInspector } from './posix-host.js';

export interface CreateProcessHostOptions {
  backend?: 'auto' | 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
  rustBroker?: RustBrokerClientOptions;
  powershell?: PowerShellAdapterOptions;
  posixInspector?: PosixProcessInspector;
}

/** Start the one host that will own jobs after startup. No process is launched
 * on its behalf until the caller acquires its storage and journal locks. */
export async function prepareWindowsProcessHost(options?: CreateProcessHostOptions): Promise<ProcessHost> {
  const host = await createProcessHost(options);
  if (host instanceof RustWin32BrokerClient) {
    const health = host.health();
    if (health.serviceVerified && health.ready) await primeWindowsSelf(host);
  }
  return host;
}

async function createPowerShellFallback(options?: PowerShellAdapterOptions): Promise<ProcessHost> {
  const { PowerShellProcessHostAdapter } = await import('./powershell-adapter.js');
  const ps = new PowerShellProcessHostAdapter(options);
  await ps.warm();
  return ps;
}

/**
 * Unified ProcessHost factory:
 * - On POSIX: returns `PosixProcessHost`.
 * - On Win32 (`auto`): starts the standalone Rust Win32 custody broker (`Decision 5B`).
 *   If the binary is missing, fails to start, times out, or fails parent verification
 *   (`ready.serviceVerified === false`, locked owner decision 2026-12-02), closes the Rust
 *   broker immediately and falls back cleanly to `PowerShellProcessHostAdapter`.
 */
export async function createProcessHost(options: CreateProcessHostOptions = {}): Promise<ProcessHost> {
  const mode = options.backend ?? 'auto';
  if (mode === 'posix-pgid' || (mode === 'auto' && process.platform !== 'win32')) {
    return new PosixProcessHost(options.posixInspector);
  }
  if (mode === 'powershell-fallback') {
    return createPowerShellFallback(options.powershell);
  }

  let fallbackReason: string | undefined;
  const rust = new RustWin32BrokerClient({
    ...options.rustBroker,
    onFallbackReason(reason) {
      fallbackReason = reason;
      options.rustBroker?.onFallbackReason?.(reason);
    },
  });

  if (mode === 'rust-broker-5b') {
    await rust.ensureStarted();
    return rust;
  }

  try {
    await rust.ensureStarted();
    return rust;
  } catch (err) {
    await rust.shutdown().catch(() => undefined);
    const reason = fallbackReason ?? (err instanceof Error ? err.message : String(err));
    return createPowerShellFallback({
      ...options.powershell,
      fallbackReason: reason,
    });
  }
}
