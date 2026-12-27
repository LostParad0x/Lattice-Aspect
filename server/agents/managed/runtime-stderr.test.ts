import { describe, expect, it } from 'vitest';
import { RedactedStderrLines } from './runtime-stderr.js';

describe('RedactedStderrLines', () => {
  it.each([
    ['config at C:\\Users\\you\\.codex\\config.toml', 'config at ~\\.codex\\config.toml'],
    ['account QA.Person+tester@example.test failed', 'account [email] failed'],
    ['org-example123 denied', '[organization] denied'],
    ['"organization_id": "12345678-abcd"', '"organization_id": "[organization]"'],
  ])('scrubs identifying information from retained lines: %s', (input, output) => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line));
    stderr.write(input.slice(0, 12)); stderr.write(input.slice(12)); stderr.finish();
    expect(lines).toEqual([output]);
  });
  it('withholds an incomplete record, then redacts it as one complete line across chunks', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line));
    stderr.write('failed: api_key=sk-proj-abcdefghijkl');
    expect(lines).toEqual([]);
    stderr.write('mnopqrstuvwxyz012345\nnext line\n');
    expect(lines).toEqual(['failed: api_key=[redacted]', 'next line']);
  });

  it('redacts an EOF record and drops controls without retaining raw stderr', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 20);
    stderr.write('password=secret-value\u0000 more words that exceed the visible limit');
    expect(lines).toEqual([]);
    stderr.finish();
    expect(lines).toEqual(['password=[redacted]']);
  });

  it('caps a complete redacted line only after redaction', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 20);
    stderr.write('a public diagnostic that is too long\n');
    expect(lines).toEqual(['a public diagnostic…']);
  });

  it('omits an unterminated oversized record instead of retaining it', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 80, 12);
    stderr.write('this diagnostic is longer than twelve bytes');
    expect(lines).toEqual([]);
    stderr.write('\n');
    expect(lines).toEqual(['A runtime diagnostic line was omitted because it exceeded the safety limit.']);
  });

  it('suppresses a private-key block across lines, including an overlong begin line', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 80, 12);
    stderr.write('too long -----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----\nnext line\n');
    expect(lines).toEqual(['next line']);
  });

  it('scrubs caller-provided turn values before applying the visible cap', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 24, undefined, line => line.replaceAll('turn-secret-value', '[hidden]'));
    stderr.write('failed with turn-secret-value and additional public words\n');
    expect(lines).toEqual(['failed with [hidden] an…']);
  });

  it('keeps a split private-key marker across the raw-line limit and resumes only after the final end marker', () => {
    const lines: string[] = [], stderr = new RedactedStderrLines(line => lines.push(line), 80, 12);
    stderr.write('long message already discarded -----BE');
    stderr.write('GIN PRIVATE KEY-----\none\n-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----\ntwo\n');
    stderr.write('-----END PRIVATE KEY-----\nvisible\n');
    expect(lines).toEqual(['visible']);
  });
});
