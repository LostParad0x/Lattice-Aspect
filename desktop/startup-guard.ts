import fs from 'node:fs';
import path from 'node:path';
import { assertV2RuntimeIsolation, readChannelDefaultRepo, resolveStrictInstallChannel, type InstallChannel } from '../shared/install-channel.js';
import { profileFolder } from './identity.js';

/**
 * Fail-closed desktop channel startup guard (WP-2.5 I4, I8, I13, J1, J2).
 * Zero npm imports so desktop/packaging.test.ts stays satisfied.
 */
export interface DesktopStartupInput {
  readonly explicit?: unknown;
  readonly env: NodeJS.ProcessEnv;
  readonly appRoot: string;
  readonly appDataDir: string | (() => string);
  readonly profile?: string;
  readonly shared: boolean;
  readonly home?: string;
}

export interface DesktopStartupHooks {
  readonly showError?: (message: string) => void;
  readonly writeError: (message: string) => void;
  readonly appExit: (code: number) => void;
  readonly processExit: (code: number) => void;
}

/**
 * Resolves the shell's channel strictly (no silent 'v1' default) and validates that a v2 profile
 * cannot overlap v1's Electron profile, install, local, or user-dir folders before Electron takes locks.
 */
export function initDesktopChannel(input: DesktopStartupInput): { channel: InstallChannel; userData: string } {
  const channel = resolveStrictInstallChannel({
    explicit: input.explicit,
    env: input.env,
    appRoot: input.appRoot,
  });
  // An explicit profile is self-contained. Ask Windows for its roaming directory only if it is needed,
  // inside the guarded startup path. A missing Known Folder must never escape as an uncaught exception.
  const appData = input.profile ? '' : typeof input.appDataDir === 'function' ? input.appDataDir() : input.appDataDir;
  const userData = profileFolder(appData, {
    profile: input.profile,
    shared: input.shared,
    channel,
  });
  if (channel === 'v2') {
    assertV2RuntimeIsolation({
      channel: 'v2',
      profileDir: userData,
      env: input.env,
      home: input.home,
    });
  }
  return { channel, userData };
}

/**
 * Runs initDesktopChannel and aborts execution unconditionally on any refusal:
 * writes the refusal message, calls app.exit(2), calls process.exit(2), AND rethrows so synchronous
 * module evaluation cannot proceed with a default channel even if app.exit() returns synchronously.
 */
export function enforceDesktopStartupOrAbort(
  input: DesktopStartupInput,
  hooks: DesktopStartupHooks,
): { channel: InstallChannel; userData: string } {
  try {
    return initDesktopChannel(input);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try { hooks.writeError(`Refused: ${reason}\n`); } catch { /* the packaged app may have no console */ }
    // Explain how to recover without displaying raw arguments, local paths or a protocol payload.
    const variable = reason.match(/environment variable ([A-Z][A-Z0-9_]+) \(/)?.[1];
    const guidance = variable
      ? `The folder set by ${variable} overlaps a folder kept for another copy of Lattice Aspect. Remove this setting or choose a separate folder, then open Lattice Aspect again.`
      : reason.includes('overlaps')
        ? 'This profile overlaps a folder kept for another copy of Lattice Aspect. Choose a separate profile folder and try again.'
        : /appData|roaming/i.test(reason)
          ? 'Windows couldn’t find your roaming profile folder. Check that your Windows profile is available and try again.'
          : 'This copy of Lattice Aspect doesn’t match its startup settings. Open it from the shortcut the installer made. If that doesn’t help, reinstall Lattice Aspect.';
    try { hooks.showError?.(guidance); } catch { /* keep refusing even when Windows cannot show a dialog */ }
    hooks.appExit(2);
    hooks.processExit(2);
    throw err;
  }
}

/** Only the marker inside the packaged shell can select this layout. Never infer it from a sibling folder. */
export function installedRuntimeRoot(appRoot: string, stamp: string | undefined): string | undefined {
  const file = path.join(appRoot, 'app-dist', 'channel.json');
  if (!fs.existsSync(file)) return undefined;
  const marker = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { channel?: unknown; runtime?: unknown; defaultRepo?: unknown };
  if (marker.runtime === undefined) return undefined;
  if (marker.channel !== 'v2' || marker.runtime !== 'installed' || marker.defaultRepo !== undefined || !stamp || !/^[a-f0-9]{64}$/.test(stamp)) {
    throw new Error('This copy of Lattice Aspect is damaged. Reinstall Lattice Aspect.');
  }
  const runtime = path.join(path.dirname(appRoot), 'runtime');
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(runtime, 'dist', 'build-manifest.json'), 'utf8')) as { stamp?: string; buildId?: string };
    if (!fs.lstatSync(runtime).isSymbolicLink() && manifest.stamp === stamp && /^[a-f0-9]{64}$/.test(manifest.buildId ?? '')) return runtime;
  } catch { /* never fall back to a saved checkout when the installed service is missing */ }
  throw new Error('Part of this copy of Lattice Aspect is missing or from another version. Reinstall Lattice Aspect.');
}

/**
 * Whether this copy works from a source checkout that a person may choose: a run from source, or a shell packaged
 * without its own service. An installed release carries its service, so it never asks for a repository, damaged or not.
 */
export function asksForRepository(input: { readonly packaged: boolean; readonly bundle: boolean; readonly appRoot: string }): boolean {
  if (input.bundle) return false;
  if (!input.packaged) return true;
  try {
    return (JSON.parse(fs.readFileSync(path.join(input.appRoot, 'app-dist', 'channel.json'), 'utf8').replace(/^\uFEFF/, '')) as { runtime?: unknown }).runtime === undefined;
  } catch { return true; }
}

export interface DesktopRepoCandidateInput {
  readonly installChannel: InstallChannel;
  readonly bundle: boolean;
  readonly appRoot: string;
  readonly cliRepo?: string;
  readonly envRepo?: string;
  readonly savedRepoPath?: string;
  readonly installedRoot?: string;
  readonly installedRepoPath?: string;
}

/**
 * Resolves the desktop shell's candidate repository before validateRepo and assertV2RuntimeIsolation.
 * For v2, falls back to the embedded defaultRepo in app-dist/channel.json when no CLI, env, or saved repo is set.
 */
export function resolveDesktopRepoCandidate(input: DesktopRepoCandidateInput): string | undefined {
  if (input.bundle) return input.appRoot;
  // An earlier developer shell automatically saved a machine-specific repoPath. It must not override an upgrade.
  if (input.installChannel === 'v2' && input.installedRoot) return input.cliRepo ?? input.installedRepoPath ?? input.installedRoot;
  return input.cliRepo ?? input.envRepo ?? input.savedRepoPath ?? (input.installChannel === 'v2' ? readChannelDefaultRepo(input.appRoot) : undefined);
}

export interface PersistV2RepoInput {
  readonly installChannel: InstallChannel;
  readonly isPackaged: boolean;
  readonly profile?: string;
  readonly bundle: boolean;
  readonly savedRepoPath?: string;
}

/**
 * Returns true when a packaged v2 shell should save its validated repository into desktop.json on first start
 * (called only after validateRepo and assertV2RuntimeIsolation succeed, and never overwriting an existing savedRepoPath).
 */
export function shouldPersistV2RepoPath(input: PersistV2RepoInput): boolean {
  return input.installChannel === 'v2' && input.isPackaged && !input.profile && !input.bundle && !input.savedRepoPath;
}
