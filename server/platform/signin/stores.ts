import { spawn } from 'node:child_process';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadSqlite } from '../../agents/codex-index.js';
import type { SignInStores } from './core.js';

/**
 * The core's two readers for a sign-in that is not in a plain file (2026-11-12): named rows of a SQLite file, and one
 * Windows generic credential. They read raw values and nothing else; what a value means (which row is the token, whether
 * it has lapsed, what is sent where) is the core's (core.ts), which is handed these readers by the real service alone
 * (app.ts). A stand-in service and the tests are handed none, or stand-ins, so they can never open this PC's Credential
 * Manager or a real tool's database.
 *
 * - SQLite: opened read-only (`readOnly`, as the Codex index is: agents/codex-index.ts), one parameterised lookup per
 *   named key, closed at once. Nothing is ever written to another tool's database.
 * - Windows credential: Windows PowerShell by its absolute path, never through a shell, running one fixed script (an
 *   encoded command) that calls CredReadW for the target name it is given in its environment (checked as a plain name by
 *   the script as well) and prints the blob as base64, or "none". Nothing is interpolated into the script. Its output is
 *   taken from stdout in memory only and never logged; stderr is not read. It is ended after CREDENTIAL_TIMEOUT_MS.
 *   Nothing is ever written to Credential Manager.
 */

export const CREDENTIAL_TIMEOUT_MS = 6_000;
/** More than any sign-in blob holds (the script itself refuses one over 64 KiB). */
const CREDENTIAL_OUT_CHARS = 128 * 1024;
const VALUE_CHARS = 64 * 1024;
const TARGET = /^[A-Za-z0-9:._-]{1,100}$/;

/** The values of the named rows of one table, opened read-only and closed again. */
export async function readSqliteRows(file: string, query: { table: string; keyColumn: string; valueColumn: string; keys: string[] }): Promise<Map<string, string>> {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite is not available in this Node.');
  const ident = (s: string) => /^[A-Za-z_][A-Za-z0-9_]{0,60}$/.test(s);
  if (![query.table, query.keyColumn, query.valueColumn].every(ident)) throw new Error('Not a plain SQLite name.');
  let conn: DatabaseSync | undefined;
  try {
    conn = new sqlite.DatabaseSync(file, { readOnly: true });
    const stmt = conn.prepare(`SELECT "${query.valueColumn}" AS v FROM "${query.table}" WHERE "${query.keyColumn}" = ? LIMIT 1`);
    const out = new Map<string, string>();
    for (const key of query.keys) {
      const v = (stmt.get(key) as { v?: unknown } | undefined)?.v;
      const text = typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : undefined;
      if (text !== undefined && text.length <= VALUE_CHARS) out.set(key, text);
    }
    return out;
  } finally {
    try {
      conn?.close();
    } catch {
      // already closed
    }
  }
}

/** The fixed script: CredReadW for the target in AGENTIC_OS_CREDENTIAL_TARGET, the blob as base64 on stdout, or "none". */
const CREDENTIAL_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$t = $env:AGENTIC_OS_CREDENTIAL_TARGET
if (-not $t -or $t -notmatch '^[A-Za-z0-9:._-]{1,100}$') { exit 3 }
Add-Type -Namespace AgenticOS -Name UsageCredential -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct Credential {
  public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
  public int AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
}
[DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
[DllImport("advapi32.dll")]
static extern void CredFree(IntPtr credential);
public static string Read(string target) {
  IntPtr p;
  if (!CredRead(target, 1, 0, out p)) { int e = Marshal.GetLastWin32Error(); return e == 1168 ? "none" : "error:" + e; }
  try {
    Credential c = (Credential)Marshal.PtrToStructure(p, typeof(Credential));
    int n = c.CredentialBlobSize;
    if (n <= 0 || c.CredentialBlob == IntPtr.Zero) return "blob:";
    if (n > 65536) return "error:size";
    byte[] b = new byte[n];
    Marshal.Copy(c.CredentialBlob, b, 0, n);
    return "blob:" + Convert.ToBase64String(b);
  } finally { CredFree(p); }
}
'@
[Console]::Out.Write([AgenticOS.UsageCredential]::Read($t))
`;
const ENCODED = Buffer.from(CREDENTIAL_SCRIPT, 'utf16le').toString('base64');

/** Windows PowerShell's absolute path, never from PATH. */
const powershell = (systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows') => path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** One generic credential's blob, or undefined when there is none by that name. Rejects (with no detail) otherwise. */
export function readWindowsCredential(target: string, opts: { timeoutMs?: number } = {}): Promise<Uint8Array | undefined> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows Credential Manager is read only on Windows.'));
  if (!TARGET.test(target)) return Promise.reject(new Error('Not a plain credential name.'));
  return new Promise((resolve, reject) => {
    // the least the script needs: the system folders, a temporary folder for Add-Type, and the one name to read
    const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: process.env.TEMP, TMP: process.env.TMP, AGENTIC_OS_CREDENTIAL_TARGET: target };
    const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED], { windowsHide: true, shell: false, env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let done = false;
    const finish = (then: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      then();
      out = '';
    };
    const timer = setTimeout(() => finish(() => { child.kill(); reject(new Error('Windows did not answer in time.')); }), opts.timeoutMs ?? CREDENTIAL_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      if (out.length > CREDENTIAL_OUT_CHARS) finish(() => { child.kill(); reject(new Error('Windows answered with more than a sign-in holds.')); });
    });
    child.on('error', () => finish(() => reject(new Error('Windows PowerShell could not be started.'))));
    child.on('close', (code) => finish(() => {
      const text = out.trim();
      if (code !== 0) return reject(new Error('Windows Credential Manager could not be read.'));
      if (text === 'none') return resolve(undefined);
      if (text.startsWith('blob:') && /^[A-Za-z0-9+/]*=*$/.test(text.slice(5))) return resolve(Buffer.from(text.slice(5), 'base64'));
      reject(new Error('Windows Credential Manager could not be read.'));
    }));
  });
}

/** The readers the real service hands the core: a credential only on Windows, where Antigravity keeps it. */
export function realSignInStores(): SignInStores {
  return { sqliteRows: readSqliteRows, ...(process.platform === 'win32' ? { windowsCredential: (target: string) => readWindowsCredential(target) } : {}) };
}
