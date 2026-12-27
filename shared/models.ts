/** A model alias or full name: one CLI argument that cannot be read as a flag. */
export const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;

const EFFORT_LABELS: Record<string, string> = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };

/** "xhigh" becomes "Extra high"; unknown levels pass through. */
export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

/** Friendly names: claude-opus-5-5 becomes "Opus 5.5", gpt-6-astra becomes "GPT-6 Astra". Unknown names pass through. */
export function modelLabel(id: string): string {
  const c = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  if (c) return `${cap(c[1]!)} ${c[2]}.${c[3]}`;
  const g = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(id);
  if (g) return `GPT-${g[1]}${g[2] ? ` ${g[2].split('-').map(cap).join(' ')}` : ''}`;
  return id;
}

const SANDBOX_LABELS: Record<string, string> = { 'danger-full-access': 'full access', 'workspace-write': 'workspace write', 'read-only': 'read-only' };
const APPROVAL_LABELS: Record<string, string> = { never: 'never asks', 'on-request': 'asks when it needs to', 'on-failure': 'asks after a failure', untrusted: 'asks before untrusted commands' };

/** A Codex thread's sandbox and approval policy in words, e.g. "full access, never asks". Unknown values pass through. */
export function codexPermissionsLabel(sandbox?: string, approval?: string): string | undefined {
  const parts = [sandbox && (SANDBOX_LABELS[sandbox] ?? sandbox), approval && (APPROVAL_LABELS[approval] ?? approval)].filter(Boolean);
  return parts.length ? parts.join(', ') : undefined;
}

const CLAUDE_MODES: Record<string, string> = { bypassPermissions: 'bypass', default: 'ask before acting', manual: 'ask before acting', acceptEdits: 'accept edits', auto: 'auto', dontAsk: "don't ask", plan: 'plan' };

/** A Claude permission mode in the words the Claude app uses. Unknown modes pass through. */
export function claudeModeLabel(mode: string): string {
  return CLAUDE_MODES[mode] ?? mode;
}

/** Whether a Claude session in this mode can change files without asking anyone (unknown modes: cannot tell). */
export function claudeModeWrites(mode: string | undefined): boolean | 'unknown' {
  if (!mode) return 'unknown';
  if (mode === 'bypassPermissions' || mode === 'acceptEdits' || mode === 'auto' || mode === 'dontAsk') return true;
  if (mode === 'default' || mode === 'manual' || mode === 'plan') return false;
  return 'unknown';
}

/** Whether a Codex sandbox lets the thread change files (unknown sandboxes: cannot tell). */
export function codexSandboxWrites(sandbox: string | undefined): boolean | 'unknown' {
  if (!sandbox) return 'unknown';
  if (sandbox === 'read-only') return false;
  if (sandbox === 'workspace-write' || sandbox === 'danger-full-access') return true;
  return 'unknown';
}

function cap(word: string): string {
  return word ? `${word[0]!.toUpperCase()}${word.slice(1)}` : word;
}
