import fs from 'node:fs';
import path from 'node:path';
import { coded } from './http.js';
import { defaultProtector, type SecretProtector } from './dpapi.js';
import { writeJsonAtomic } from '../store.js';

/**
 * Named secrets the owner enters, kept with Windows DPAPI for the current Windows user (2026-11-17, voice talk package
 * A). One file per secret under the data folder, in the shape the Hermes key has had since 2026-11-02
 * (`{ version: 1, protector, cipher, savedAt }`), so a file written before this store keeps working unchanged. Each
 * secret binds its ciphertext to its own entropy label.
 *
 * A secret has a state, worked out by actually decrypting it (at start and after each save) and cached: `none` (no
 * file), `saved` (the file decrypts for this Windows user) or `unreadable` (the file is there but this Windows user
 * cannot decrypt it, which is what a Windows reinstall leaves behind). Before this, a file that existed counted as a
 * saved key, and after the owner’s reinstall the app said "Key saved" while every request was refused.
 *
 * The value is returned only by get(), to the code that sends it; never by a route, never in a log line or an error.
 * Saving over an unreadable file replaces it. Another secret is one line:
 * `new SecretStore(dataDir, { file: 'voice/<name>-key.json', entropy: 'agentic-os-voice-<name>' })`.
 */
export type SecretState = 'none' | 'checking' | 'saved' | 'unreadable';

/** What the owner is told about a secret that is there but cannot be decrypted. */
export const SECRET_UNREADABLE = 'It was saved before a Windows reinstall or under another Windows user, so enter it again.';
const SECRET_DAMAGED = 'Its file is damaged, so enter it again.';

export interface SecretView { state: SecretState; /** Set for `unreadable`: one plain sentence saying why and what to do. */ note?: string }

export interface SecretOptions {
  /** The file under the data folder, for example `voice/hermes-key.json`. */
  file: string;
  /** The DPAPI entropy label this secret's ciphertext is bound to (a short fixed label). */
  entropy: string;
  /** Tests pass a stand-in; the default is DPAPI on Windows and a refusal elsewhere. */
  protector?: SecretProtector;
  /** What it is, for errors: "The Hermes api-server key" (default "The saved secret"). */
  label?: string;
  /** Checks a value before it is kept; returns the message to refuse it with, never quoting the value. */
  validate?: (value: string) => string | undefined;
}

interface Known { state: SecretState; note?: string; /** A transient failure (Windows did not answer): the next use tries again. */ retry?: boolean }

export class SecretStore {
  readonly file: string;
  private readonly protector: SecretProtector;
  private known?: Known;
  private value?: string;
  private checking?: Promise<SecretState>;
  /** Bumped on every save and clear, so a check that started before one does not overwrite what it found. */
  private generation = 0;

  constructor(dataDir: string, private readonly o: SecretOptions) {
    if (path.isAbsolute(o.file) || o.file.split(/[\\/]/).includes('..')) throw new Error('A secret file must be a path inside the data folder.');
    this.file = path.join(dataDir, o.file);
    this.protector = o.protector ?? defaultProtector(o.entropy);
    void this.check();
  }

  /**
   * The cached state, at once. Until the start check has finished, a file that is there reads as `checking` (FIX1: the
   * status never waits for Windows to decrypt it); await ready() where the final state matters.
   */
  state(): SecretState {
    if (!fs.existsSync(this.file)) return 'none';
    if (!this.known) return 'checking';
    return this.known.state === 'none' ? 'saved' : this.known.state;
  }

  /** The state and, for `unreadable`, the sentence to show. Never the value. */
  view(): SecretView {
    const state = this.state();
    return state === 'unreadable' ? { state, note: this.known?.note ?? SECRET_UNREADABLE } : { state };
  }

  /** Resolves once the latest check (at start, or after a save) has finished. */
  async ready(): Promise<SecretView> {
    await this.checking?.catch(() => undefined);
    return this.view();
  }

  /** Decrypt the file again and cache what was found. Nothing is returned but the state. */
  check(): Promise<SecretState> {
    const gen = this.generation;
    const run = this.read().then((r) => {
      if (gen === this.generation) { this.known = r.known; this.value = r.value; }
      return r.known.state;
    });
    this.checking = run;
    return run;
  }

  private async read(): Promise<{ known: Known; value?: string }> {
    if (!fs.existsSync(this.file)) return { known: { state: 'none' } };
    let cipher: unknown;
    try {
      cipher = (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { cipher?: unknown }).cipher;
    } catch {
      return { known: { state: 'unreadable', note: SECRET_DAMAGED } };
    }
    if (typeof cipher !== 'string' || !cipher) return { known: { state: 'unreadable', note: SECRET_DAMAGED } };
    try {
      const value = await this.protector.unprotect(cipher);
      if (!value) return { known: { state: 'unreadable', note: SECRET_UNREADABLE } };
      return { known: { state: 'saved' }, value };
    } catch (err) {
      // the protector's own sentence only when it says the failure is passing (Windows did not answer) or that this
      // system cannot keep secrets at all; any other failure to decrypt is a file this Windows user cannot read
      const e = err as { transient?: boolean; message?: string };
      if (e.transient) return { known: { state: 'unreadable', note: `${e.message ?? 'Windows did not answer.'} Try again.`, retry: true } };
      if (this.protector.kind === 'unavailable') return { known: { state: 'unreadable', note: this.protector.note ?? SECRET_UNREADABLE } };
      return { known: { state: 'unreadable', note: SECRET_UNREADABLE } };
    }
  }

  /** Keep a new value (over an unreadable file too), then decrypt what was written to confirm it reads back. */
  async save(value: string): Promise<SecretView> {
    const v = value.trim();
    const refused = this.o.validate?.(v);
    if (refused) throw coded(refused, 'BAD_REQUEST');
    const cipher = await this.protector.protect(v);
    this.generation += 1;
    this.value = undefined;
    writeJsonAtomic(this.file, { version: 1, protector: this.protector.kind, cipher, savedAt: new Date().toISOString() });
    const state = await this.check();
    if (state !== 'saved') throw coded(`It was written but could not be read back. ${this.view().note ?? ''}`.trim(), 'UNAVAILABLE');
    return this.view();
  }

  clear(): void {
    this.generation += 1;
    fs.rmSync(this.file, { force: true });
    this.known = { state: 'none' };
    this.value = undefined;
    this.checking = undefined;
  }

  /**
   * The value, for the code that sends it; undefined when none is saved. An unreadable secret fails at once with the
   * sentence above (no new attempt to decrypt), unless the last failure was a passing one.
   */
  async get(): Promise<string | undefined> {
    await this.checking?.catch(() => undefined);
    if (!fs.existsSync(this.file)) return undefined;
    if (this.value && this.known?.state === 'saved') return this.value;
    if (this.known?.state === 'unreadable' && !this.known.retry) throw this.unreadable();
    const state = await this.check();
    if (state === 'saved' && this.value) return this.value;
    if (state === 'none') return undefined;
    throw this.unreadable();
  }

  /** The error an unreadable secret fails with: what it is and the one sentence, never anything of the value. */
  private unreadable(): Error {
    const note = this.known?.note ?? SECRET_UNREADABLE;
    return coded(`${this.o.label ?? 'The saved secret'} can't be read: ${note.replace(/^(Its|It|This)\b/, (w) => w.toLowerCase())}`, 'NOT_APPROVED');
  }
}
