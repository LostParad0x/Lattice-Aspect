import { execFile } from 'node:child_process';

/**
 * Whether Windows Firewall lets people reach the engine's listener (Shared projects package Z2). Read only: this never
 * changes a firewall setting. Windows asks once, the first time a program listens on a network address, whether it may
 * accept connections ("Windows Defender Firewall has blocked some features of this app"); if the person closes that
 * prompt, Windows writes a rule that blocks the program. So the answer is one of:
 *
 * - `off`: the firewall is off for the current network's profile;
 * - `allowed`: an inbound rule allows this program on the current profile;
 * - `blocked`: an inbound rule blocks it (the prompt was dismissed, or someone blocked it);
 * - `prompt`: no rule yet: Windows will ask when the engine first listens;
 * - `unknown`: not Windows, or the question could not be answered in time.
 *
 * One PowerShell process, at most 15 seconds, its output cut at 16 KiB; asked when sharing starts and at most once every
 * ten minutes. Tests hand in their own runner and never start PowerShell.
 */
export type FirewallState = 'off' | 'allowed' | 'blocked' | 'prompt' | 'unknown';
export type ScriptRunner = (script: string) => Promise<string | null>;

const runPowerShell: ScriptRunner = (script) => new Promise((resolve) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, maxBuffer: 16 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? null : String(stdout)));
});

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The script: the current profile, whether the firewall is on for it, and this program's inbound rules for it. */
export function firewallScript(program: string): string {
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$cat = (Get-NetConnectionProfile | Select-Object -First 1).NetworkCategory',
    'if ($cat -eq "DomainAuthenticated") { $p = "Domain" } elseif ($cat -eq "Private") { $p = "Private" } else { $p = "Public" }',
    'Write-Output ("profile=" + $p)',
    'Write-Output ("enabled=" + (Get-NetFirewallProfile -Name $p).Enabled)',
    `Get-NetFirewallApplicationFilter -Program ${psQuote(program)} | Get-NetFirewallRule | Where-Object { $_.Direction -eq "Inbound" -and $_.Enabled -eq "True" } | ForEach-Object { Write-Output ("rule=" + $_.Action + "|" + $_.Profile) }`,
  ].join('; ');
}

/** Reads the script's output into one answer. */
export function readFirewall(output: string | null): { state: FirewallState; profile: string | null } {
  if (output === null) return { state: 'unknown', profile: null };
  const profile = /^profile=(\w+)/m.exec(output)?.[1] ?? null;
  if (!profile) return { state: 'unknown', profile: null };
  if (/^enabled=False/im.test(output)) return { state: 'off', profile };
  const rules = [...output.matchAll(/^rule=(\w+)\|([\w, ]+)/gm)].map((m) => ({ action: m[1]!, profiles: m[2]! })).filter((r) => r.profiles === 'Any' || r.profiles.split(/,\s*/).includes(profile));
  // Windows applies a block rule over an allow rule
  if (rules.some((r) => r.action === 'Block')) return { state: 'blocked', profile };
  if (rules.some((r) => r.action === 'Allow')) return { state: 'allowed', profile };
  return { state: 'prompt', profile };
}

export async function checkFirewall(program: string, run: ScriptRunner = runPowerShell, platform: NodeJS.Platform = process.platform): Promise<{ state: FirewallState; profile: string | null }> {
  if (platform !== 'win32') return { state: 'unknown', profile: null };
  return readFirewall(await run(firewallScript(program)));
}
