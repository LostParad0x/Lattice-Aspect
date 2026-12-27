import { redactSecrets } from '../redact.js';
import os from 'node:os';
import { diagnosticPrivacy } from '../../../shared/diagnostic-privacy.js';

/** A provider's stderr is untrusted: retain only completed, redacted lines. An unfinished line stays transient until EOF,
 * so a secret split across chunks cannot reach a diagnostic record. */
export const STDERR_LINE_LIMIT = 400;
export const STDERR_RAW_LINE_LIMIT = 16_384;
const NAMED_SECRET = /\b(?:token|password|passwd|pwd|secret|api[_-]?key|x-api-key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|credential)s?\b\s*[:=]\s*[^\r\n]*/gi;
const PRIVATE_MARKER = /-----(BEGIN|END) [A-Z0-9 ]{0,80}PRIVATE KEY-----/gi;

export class RedactedStderrLines {
  private partial = '';
  private discarded = false;
  private privateBlock = false;
  private markerTail = '';
  private hideLine = false;

  constructor(private readonly onLine: (line: string) => void, private readonly limit = STDERR_LINE_LIMIT, private readonly rawLimit = STDERR_RAW_LINE_LIMIT, private readonly scrub?: (line: string) => string) {}

  write(chunk: Buffer | string): void {
    const text = String(chunk);
    for (const part of text.split(/(\n)/)) {
      if (part === '\n') { this.flush(); continue; }
      // Even after dropping an oversized line, its last characters can introduce a multiline key block.
      // Keep only enough overlap for the longest marker and process each new boundary in stream order.
      const window = this.markerTail + part;
      for (const marker of window.matchAll(PRIVATE_MARKER)) {
        if (marker.index! + marker[0].length <= this.markerTail.length) continue;
        this.hideLine = true;
        this.privateBlock = marker[1]!.toUpperCase() === 'BEGIN';
      }
      this.markerTail = window.slice(-108);
      if (this.discarded || this.hideLine) continue;
      if (this.partial.length + part.length > this.rawLimit) { this.partial = ''; this.discarded = true; continue; }
      this.partial += part;
    }
  }

  /** EOF makes the last record complete. Nothing raw survives this call. */
  finish(): void { this.flush(); }

  private flush(): void {
    const hidden = this.hideLine, discarded = this.discarded;
    const raw = this.partial; this.partial = '';
    this.markerTail = ''; this.discarded = false; this.hideLine = this.privateBlock;
    if (hidden) return;
    if (discarded) { this.onLine('A runtime diagnostic line was omitted because it exceeded the safety limit.'); return; }
    if (!raw.trim()) return;
    // Control characters can interrupt a bare-assignment boundary, so remove them before the shared redactor. The
    // stricter complete-line pass then drops all of a named secret's value, including a short identifier it cannot know.
    const line = redactSecrets(raw.replace(/\p{Cc}+/gu, ' ')).replace(NAMED_SECRET, match => `${match.slice(0, match.search(/[:=]/) + 1)}[redacted]`).replace(/\s+/g, ' ').trim();
    const scrubbed = diagnosticPrivacy(this.scrub ? this.scrub(line) : line, os.homedir());
    if (scrubbed) this.onLine(scrubbed.length > this.limit ? `${scrubbed.slice(0, this.limit - 1)}…` : scrubbed);
  }
}
