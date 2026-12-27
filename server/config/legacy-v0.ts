import path from 'node:path';
import type { LocalCommand, LocalEndpointConfig } from '../local/endpoints.js';
import { localAppData } from '../lib/user-paths.js';

/**
 * What a version 0 data/config.json implied (upgrade plan 1.10, 2026-11-10). Until then the code carried the first
 * owner's two model servers as the default for any install that named none (WP11c, 2026-11-04; inventory finding 1 in
 * docs/research/personal-assumptions-inventory.md). That default is gone: an install with no config.json, and any
 * config.json that has a "configVersion", gets no local model server until one is named.
 *
 * A config.json written before versions existed (it has no "configVersion") is still read as it was written, so the
 * owner's own setup keeps working without his file being touched. These entries are that reading and nothing else:
 * they are not a default, no new install reaches them, and they leave the code once his file names them itself
 * ("local": { "endpoints": [...] }, see docs/MODULES.md, "Local models").
 *
 * Since 2026-11-26 the file alone is not enough: a version 0 file is read this way only in a data folder recorded as an
 * install from before versions (config/origin.ts), so a newcomer who writes a config.json by hand, without a version,
 * never reaches these entries.
 */

const PS = (file: string, ...args: string[]): LocalCommand => ({ command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-File', file, ...args], cwd: path.win32.dirname(file) });

/** The two servers as they were on 2026-11-04 (docs/LOCAL-MODELS.md §8), each asked for its native 262,144-token window. */
export function v0LocalEndpoints(env: NodeJS.ProcessEnv = process.env): LocalEndpointConfig[] {
  // Docker Desktop's per-user install and its own docker CLI, which talks to the Desktop engine from Windows
  const dockerDesktop = path.win32.join(localAppData(env), 'Programs', 'DockerDesktop');
  const dockerCli = path.win32.join(dockerDesktop, 'resources', 'bin', 'docker.exe');
  return [
    { id: 'strata-flash-next', label: 'Strata · Flash Next', baseUrl: 'http://127.0.0.1:8081/v1', healthPath: '/health',
      launcher: { ...PS('F:\\Local AI\\Strata\\app\\start-strata.ps1', '-Context', '262144'), cwd: 'F:\\Local AI\\Strata' }, stop: { ...PS('F:\\Local AI\\Strata\\app\\stop-strata.ps1'), cwd: 'F:\\Local AI\\Strata' },
      startTimeoutSec: 300, gpu: 'R9700', contextTokens: 262_144, staleFiles: ['F:\\Local AI\\Strata\\reports\\server-262144-ready.json'] },
    // The 27B is the container `qwen38-dflash-262k` in Docker Desktop, started with `docker start` (2026-11-04): the same
    // image as `qwen38-dflash` with --gpu-memory-utilization 0.96 and --max-model-len 262144. Its repository's
    // `qwen38.ps1 start` is for a native engine inside the distro, not this install, and is not used.
    { id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', baseUrl: 'http://127.0.0.1:8080/v1', healthPath: '/health',
      launcher: { command: dockerCli, args: ['start', 'qwen38-dflash-262k'] }, stop: { command: dockerCli, args: ['stop', 'qwen38-dflash-262k'] },
      startTimeoutSec: 1200, gpu: 'R9700', contextTokens: 262_144,
      requires: [{ label: 'Docker Desktop', pipe: 'dockerDesktopLinuxEngine', start: { command: path.win32.join(dockerDesktop, 'Docker Desktop.exe'), args: [] }, startTimeoutSec: 180 }] },
  ];
}

/** Whether a config.json as it is on disk is a version 0 file: it exists and carries no "configVersion". */
export const isV0 = (raw: unknown): boolean => !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { configVersion?: unknown }).configVersion === undefined;

/**
 * For the day a version 0 file is rewritten: what it implied, written into it, so the rewritten file means what the
 * old one meant. It names the two servers only where version 0 used them: no "local.endpoints", no "local.strataUrl",
 * and no AGENTIC_OS_STRATA_URL for this run (a stand-in names its own server that way and must never be handed the real
 * ones' launchers).
 */
export function withV0Defaults(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const local = (raw.local && typeof raw.local === 'object' && !Array.isArray(raw.local) ? raw.local : {}) as Record<string, unknown>;
  if (local.endpoints !== undefined || local.strataUrl !== undefined || env.AGENTIC_OS_STRATA_URL) return raw;
  return { ...raw, local: { ...local, endpoints: v0LocalEndpoints(env) } };
}
