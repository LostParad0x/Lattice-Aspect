import type { SecretProtector } from '../../lib/dpapi.js';

/**
 * A stand-in for Windows DPAPI (2026-11-17): what one "Windows user" protects, only that user can unprotect, the way a
 * Windows reinstall leaves a DPAPI file the new user identity cannot read. Nothing reaches Windows. `transient` makes
 * the next unprotect fail the way a PowerShell that does not answer fails; `calls` counts each use.
 */
export class StandInProtector implements SecretProtector {
  readonly kind = 'memory-test' as const;
  calls = { protect: 0, unprotect: 0 };
  transient = 0;
  constructor(readonly user = 'user-a') {}
  protect(plain: string): Promise<string> {
    this.calls.protect += 1;
    return Promise.resolve(`${this.user}.${Buffer.from([...Buffer.from(plain, 'utf8')].map((b) => b ^ 0x5a)).toString('base64')}`);
  }
  unprotect(cipher: string): Promise<string> {
    this.calls.unprotect += 1;
    if (this.transient > 0) { this.transient -= 1; return Promise.reject(Object.assign(new Error('Windows did not answer in time while protecting the secret.'), { code: 'UNAVAILABLE', transient: true })); }
    const [user, body] = cipher.split('.');
    // the words DPAPI itself gives for another user's blob; never the cipher or the plain text
    if (user !== this.user || !body) return Promise.reject(Object.assign(new Error('Windows could not protect or read the stored secret for this Windows user.'), { code: 'UNAVAILABLE' }));
    return Promise.resolve(Buffer.from([...Buffer.from(body, 'base64')].map((b) => b ^ 0x5a)).toString('utf8'));
  }
}
