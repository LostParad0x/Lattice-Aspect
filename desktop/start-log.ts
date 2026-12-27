import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../server/agents/redact.js';

/**
 * What the last starts of the app did (2026-12-23), so someone whose copy does not open has a file to send. The desktop shell
 * writes it, on this PC only, in the app's profile folder: each start's steps with their times, and the error that ended one.
 * It never holds a conversation, a prompt or a file's content. The person's home folder is written as "~" and anything that
 * reads as a key or a token is taken out. A record, never a gate: a line that cannot be written is dropped.
 */
export const START_LOG_MAX_BYTES = 256 * 1024;
const LINE_MAX = 6000;

/** The text as it is written: no home folder, no secrets, one line, a bounded length. */
export function startLogText(text: string, home: string = os.homedir()): string {
  let out = redactSecrets(String(text));
  for (const spelled of [home, home.replaceAll('\\', '/'), home.replaceAll('\\', '\\\\')]) {
    if (spelled.length > 3) out = out.replace(new RegExp(spelled.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '~');
  }
  return out.replace(/\s*\r?\n\s*/g, ' | ').slice(0, LINE_MAX);
}

export class StartLog {
  private readonly began = Date.now();
  constructor(readonly file: string, private readonly home: string = os.homedir()) {}

  /** detail as a function is read inside the guard, so what it asks for can fail without failing the start. */
  write(event: string, detail: string | (() => string) = ''): void {
    try {
      const text = typeof detail === 'string' ? detail : detail();
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.trim();
      fs.appendFileSync(this.file, `${new Date().toISOString()} +${((Date.now() - this.began) / 1000).toFixed(1)}s ${event}${text ? `: ${startLogText(text, this.home)}` : ''}\n`);
    } catch { /* a record, never a gate */ }
  }

  /** An error with where it was thrown. */
  error(event: string, err: unknown): void {
    this.write(event, err instanceof Error ? err.stack || `${err.name}: ${err.message}` : String(err));
  }

  /** Over the cap, the newer half stays, from the start of a line. */
  private trim(): void {
    let size = 0;
    try { size = fs.statSync(this.file).size; } catch { return; }
    if (size <= START_LOG_MAX_BYTES) return;
    const kept = fs.readFileSync(this.file).subarray(-START_LOG_MAX_BYTES / 2).toString('utf8');
    fs.writeFileSync(this.file, kept.slice(kept.indexOf('\n') + 1));
  }
}
