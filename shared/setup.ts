import { z } from 'zod/v3';
import type { HardwareProfile } from './local-hardware.js';
import type { DetectionReport } from './local-backends.js';

/**
 * The first-run setup (upgrade plan 5.3, 2026-11-10): what both sides share. A new install has no notes folder, no
 * project and no model server, and nothing said what to do. The setup joins what exists into one guided start: your
 * notes, your AI coding tools, local models when the PC has them, your first project, then a summary. It is shown on a
 * start with no vault configured and no project registered, and never again once it was finished or dismissed, which is
 * remembered in the app's own state (workspace.json), not in the browser. Settings opens it again ("Set up again").
 */

/** How the setup ended, as remembered in workspace.json's preferences. */
export interface SetupState {
  outcome: 'finished' | 'dismissed';
  at: string;
}

export const SETUP_GIT_MISSING = 'Lattice Aspect could not find Git. The setup guide, agents without a project, team worktrees, shared projects and notes history need it. Install Git for Windows, then close and reopen Lattice Aspect.';

export type SetupFeature = 'local-models' | 'voice' | 'local-media';
export interface SetupJobStatus { state: 'running' | 'done' | 'failed' | 'cancelled' | 'stopped'; step?: string }
export interface SetupStatus {
  jobs?: Partial<Record<SetupFeature, SetupJobStatus>>;
  /** Older services omit this. A missing Git blocks only the features that use it. */
  gitAvailable?: boolean;
  gitProblem?: string;
  /** Whether the page shows the setup by itself on this start. */
  due: boolean;
  /** Why it is or is not shown, in words. */
  reason: string;
  vault: {
    /** The vault this start reads, or null. */
    path: string | null;
    available: boolean;
    /** A vault saved in data/config.json that this start does not read yet: it is read from the next start. */
    saved?: string;
  };
  /** Projects registered, archived ones included. */
  projects: number;
  state?: SetupState;
}

/** The notes step: an existing folder of notes, or a starter vault made in an empty folder. */
export const setupVaultSchema = z.object({ kind: z.enum(['existing', 'starter']), folder: z.string().trim().min(1).max(1000) }).strict();
export type SetupVaultInput = z.infer<typeof setupVaultSchema>;

export interface SetupVaultResult {
  /** The folder now named as the vault in data/config.json. */
  path: string;
  kind: SetupVaultInput['kind'];
  /** The notes the starter vault was made with (starter only). */
  created?: string[];
  /** The copy of data/config.json made before it was changed, when there was one. */
  backup?: string;
  /** What happens next, in words: the vault is read from the next start. */
  message: string;
}

/** Finishing or dismissing the setup. */
export const setupStateSchema = z.object({ outcome: z.enum(['finished', 'dismissed']) }).strict();

/** When the setup shows by itself: a start with no vault configured and no project, and only until it ends once. */
export function setupDue(input: { vaultConfigured: boolean; projects: number; state?: SetupState }): { due: boolean; reason: string } {
  if (input.state) return { due: false, reason: `The setup was ${input.state.outcome} on ${input.state.at.slice(0, 10)}; Settings opens it again.` };
  if (input.vaultConfigured) return { due: false, reason: 'A notes folder is already configured, so this is not a fresh start.' };
  if (input.projects > 0) return { due: false, reason: 'A project is already registered, so this is not a fresh start.' };
  return { due: true, reason: 'A fresh start: no notes folder is configured and no project is registered.' };
}

/** The AI coding tools the app can work with, for a PC that has none yet: each vendor's own page. */
export const SUPPORTED_TOOLS: ReadonlyArray<{ key: string; name: string; what: string; url: string }> = [
  { key: 'claude', name: 'Claude Code', what: 'Anthropic’s coding assistant, used with a Claude account.', url: 'https://docs.claude.com/en/docs/claude-code' },
  { key: 'codex', name: 'Codex CLI', what: 'OpenAI’s coding assistant, used with a ChatGPT account.', url: 'https://github.com/openai/codex' },
  { key: 'antigravity', name: 'Antigravity CLI', what: 'Google’s coding assistant, used with a Google account.', url: 'https://antigravity.google/docs/install' },
  { key: 'grok', name: 'Grok CLI', what: 'xAI’s coding assistant, used with an xAI account.', url: 'https://docs.x.ai' },
];

/**
 * The local models step's one line, or undefined when it is not shown: only a PC with a graphics card of its own (not
 * the processor's) or a model server already found has anything to say here.
 */
export function localModelsLine(profile?: Pick<HardwareProfile, 'gpus'>, report?: Pick<DetectionReport, 'backends'> | null): string | undefined {
  const cards = (profile?.gpus ?? []).filter((g) => g.integrated.value === false);
  const found = (report?.backends ?? []).filter((b) => b.installed || b.running);
  if (!cards.length && !found.length) return undefined;
  const gib = (b: number | null) => (b ? ` (${Math.round(b / 1024 ** 3)} GB)` : '');
  const cardText = cards.length ? `${cards.length === 1 ? 'A graphics card' : `${cards.length} graphics cards`}: ${cards.map((g) => `${g.name}${gib(g.dedicatedTotalBytes.value)}`).join(', ')}.` : 'No separate graphics card was found.';
  const serverText = found.length ? ` Model servers found: ${found.map((b) => `${b.label}${b.running ? ' (running)' : ''}`).join(', ')}.` : ' No model server was found.';
  return cardText + serverText;
}
