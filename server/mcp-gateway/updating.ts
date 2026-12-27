import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { userDir } from '../lib/user-paths.js';
import { resolveInstallChannel, v2ChannelPaths } from '../../shared/install-channel.js';

/**
 * Whether Agentic OS is being updated right now (upgrade plan 1.5, 2026-11-10). `node scripts/release.mjs install
 * --restart` closes the app to replace its build, and while it is closed this gateway cannot reach it. That command
 * keeps a small marker file for the time the app is down (scripts/release-restart.mjs writes it and removes it on every
 * way out): when the update began, when the marker stops counting, and the PID of the command that wrote it.
 *
 * The gateway reads it only when the service's port refuses the connection (backend.ts), and believes it only while it
 * is fresh: begun, not past its expiry, never older than an hour whatever it says, and its writer still there. A command
 * that was killed leaves a marker nobody believes, and a marker that cannot be read is no marker. Every other failure
 * keeps the answer it had.
 *
 * Where: <home>/.agentic-os/updating.json, beside the leases folder. Never under %LOCALAPPDATA%, which the Claude
 * desktop app redirects for the sessions it starts. AOS_UPDATE_MARKER names another file (tests, stand-ins).
 */
export const UPDATE_MARKER_ENV = 'AOS_UPDATE_MARKER';
/** No update is believed for longer than this, whatever expiry its marker carries. */
export const UPDATE_MARKER_MAX_MS = 60 * 60_000;

export function updateMarkerFile(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[UPDATE_MARKER_ENV];
  if (named && path.isAbsolute(named)) return path.resolve(named);
  if (resolveInstallChannel({ env }) === 'v2') return v2ChannelPaths(env).updateMarker;
  return path.join(userDir(), 'updating.json');
}

/** Whether a process with this id is there. One this user may not signal is there. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A marker that could be read: when its update began and stops counting, and whether it is believed now (and if not, why). */
export interface UpdateMarker { began: string; expires: string; fresh: boolean; why?: string }

/**
 * The marker as it stands, or undefined when there is none that can be read. `fresh` is the rule above; a marker that is
 * there and not fresh is one an install left behind, which the health list says (upgrade plan 1.7).
 */
export function readUpdateMarker(file: string = updateMarkerFile(), now: number = Date.now()): UpdateMarker | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const marker = JSON.parse(fs.readFileSync(file, 'utf8')) as { began?: unknown; expires?: unknown; pid?: unknown; host?: unknown } | null;
    if (!marker || typeof marker !== 'object' || typeof marker.began !== 'string' || typeof marker.expires !== 'string') return undefined;
    const began = Date.parse(marker.began), expires = Date.parse(marker.expires);
    if (!Number.isFinite(began) || !Number.isFinite(expires)) return undefined;
    const found = { began: new Date(began).toISOString(), expires: new Date(expires).toISOString() };
    // a minute's grace for a clock that was set between the write and this read
    if (began > now + 60_000) return { ...found, fresh: false, why: 'it is dated in the future' };
    if (now >= expires) return { ...found, fresh: false, why: 'it is past its expiry' };
    if (now - began > UPDATE_MARKER_MAX_MS) return { ...found, fresh: false, why: 'it is more than an hour old' };
    // a process id means something on the PC that wrote it only; there, a writer that is gone is an update that ended
    if (typeof marker.pid === 'number' && Number.isSafeInteger(marker.pid) && marker.pid > 0 && (typeof marker.host !== 'string' || marker.host === os.hostname()) && !pidAlive(marker.pid)) return { ...found, fresh: false, why: 'the command that wrote it is gone' };
    return { ...found, fresh: true };
  } catch { return undefined; }
}

export function updateInProgress(file: string = updateMarkerFile(), now: number = Date.now()): boolean {
  return readUpdateMarker(file, now)?.fresh === true;
}
