import path from 'node:path';
import { spawn } from 'node:child_process';
import { coded } from './http.js';

/**
 * Windows DPAPI for the current Windows user (2026-10-29, moved here from the API-funded voice's key store on
 * 2026-11-02): a secret the owner enters is protected by the operating system and only its ciphertext is written. Each
 * use binds its ciphertext to its own purpose (the entropy): another program unprotecting blobs for this user still
 * needs it. Where the OS offers no protected store, storing is refused rather than writing plain text.
 */
export interface SecretProtector {
  readonly kind: 'windows-dpapi' | 'memory-test' | 'unavailable';
  readonly note?: string;
  protect(plain: string): Promise<string>;
  unprotect(cipher: string): Promise<string>;
}

const script = (entropy: string, protect: boolean) => `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $n=[Text.Encoding]::UTF8.GetBytes('${entropy}'); ${protect
  ? `$b=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); $e=[Security.Cryptography.ProtectedData]::Protect($b,$n,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($e))`
  : `$e=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $b=[Security.Cryptography.ProtectedData]::Unprotect($e,$n,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))`}`;

/**
 * Windows PowerShell's ProtectedData. The PowerShell path is absolute (never from PATH), the script is an encoded
 * command, and the secret travels on stdin only: never on the command line, where other processes can read it, and
 * never in the environment.
 */
export class WindowsDpapi implements SecretProtector {
  readonly kind = 'windows-dpapi' as const;
  private readonly exe: string;
  constructor(private readonly entropy: string, systemRoot = process.env.SystemRoot ?? 'C:\\Windows') {
    if (!/^[a-z0-9/._-]{4,80}$/i.test(entropy)) throw new Error('DPAPI entropy must be a short fixed label.');
    this.exe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  protect(plain: string): Promise<string> {
    return this.run(script(this.entropy, true), plain);
  }
  unprotect(cipher: string): Promise<string> {
    return this.run(script(this.entropy, false), cipher);
  }
  private run(command: string, input: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: process.env.TEMP, TMP: process.env.TMP };
      const child = spawn(this.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let failed = false;
      // transient: Windows did not answer, which says nothing about whether the secret can be read (secret-store.ts)
      const timer = setTimeout(() => { failed = true; child.kill(); reject(Object.assign(coded('Windows did not answer in time while protecting the secret.', 'UNAVAILABLE'), { transient: true })); }, 20_000);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      // stderr can quote the script, never the secret (that is on stdin); it is still not echoed anywhere
      child.stderr.on('data', () => undefined);
      child.on('error', () => { if (failed) return; failed = true; clearTimeout(timer); reject(Object.assign(coded('Windows PowerShell is not available to protect the secret.', 'UNAVAILABLE'), { transient: true })); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failed) return;
        const text = Buffer.concat(out).toString('utf8');
        out.length = 0;
        if (code !== 0 || !text) return reject(coded('Windows could not protect or read the stored secret for this Windows user.', 'UNAVAILABLE'));
        resolve(text);
      });
      child.stdin.end(input, 'utf8');
    });
  }
}

/** For tests only: reversible, never chosen by the service on its own. */
export class MemoryProtector implements SecretProtector {
  readonly kind = 'memory-test' as const;
  protect(plain: string): Promise<string> {
    return Promise.resolve(Buffer.from([...Buffer.from(plain, 'utf8')].map((b) => b ^ 0x5a)).toString('base64'));
  }
  unprotect(cipher: string): Promise<string> {
    return Promise.resolve(Buffer.from([...Buffer.from(cipher, 'base64')].map((b) => b ^ 0x5a)).toString('utf8'));
  }
}

export class NoProtector implements SecretProtector {
  readonly kind = 'unavailable' as const;
  readonly note = 'This operating system has no protected store Lattice Aspect can use, so a secret cannot be saved here.';
  protect(): Promise<string> {
    return Promise.reject(coded(this.note, 'UNSUPPORTED'));
  }
  unprotect(): Promise<string> {
    return Promise.reject(coded(this.note, 'UNSUPPORTED'));
  }
}

export function defaultProtector(entropy: string): SecretProtector {
  return process.platform === 'win32' ? new WindowsDpapi(entropy) : new NoProtector();
}
