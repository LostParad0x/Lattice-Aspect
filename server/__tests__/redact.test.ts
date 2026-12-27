import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../agents/redact.js';
import { safeText } from '../mcp-gateway/tools.js';

describe('redactSecrets after a "word: " prefix', () => {
  it('redacts an environment credential written straight after a label', () => {
    expect(redactSecrets('error: AWS_SECRET_ACCESS_KEY=abcd1234efgh5678')).toBe('error: AWS_SECRET_ACCESS_KEY=[redacted]');
    expect(redactSecrets('error: API_KEY=xyz9')).toBe('error: API_KEY=[redacted]');
    expect(redactSecrets('error: AWS_SECRET_ACCESS_KEY=abcd, next')).toBe('error: AWS_SECRET_ACCESS_KEY=[redacted], next');
  });

  it('redacts a named credential written straight after a label', () => {
    expect(redactSecrets('said: api_key=sk-short123')).toBe('said: api_key=[redacted]');
    expect(redactSecrets('error: password=hunter2')).toBe('error: password=[redacted]');
  });

  it('looks through several labels and assignments in a row', () => {
    expect(redactSecrets('msg: error: GITHUB_TOKEN=abc123 more')).toBe('msg: error: GITHUB_TOKEN=[redacted] more');
    expect(redactSecrets('err: x=API_KEY=zz1')).toBe('err: x=API_KEY=[redacted]');
    expect(redactSecrets('"error": AWS_SECRET_ACCESS_KEY=abcd')).toBe('"error": AWS_SECRET_ACCESS_KEY=[redacted]');
  });

  it('leaves ordinary labelled text and references alone', () => {
    for (const text of ['note: foo=bar', 'status: ok', 'PATH=/usr/bin', 'error: token=getToken', 'error: mode=fast', '{"error":"mode=fast"}', 'time: 12:30'])
      expect(redactSecrets(text)).toBe(text);
  });

  it('looks into quoted messages and stops at closing punctuation', () => {
    expect(redactSecrets('{"error":"AWS_SECRET_ACCESS_KEY=abcd1234"}')).toBe('{"error":"AWS_SECRET_ACCESS_KEY=[redacted]"}');
    expect(redactSecrets('"error": "API_KEY=abcd1234"')).toBe('"error": "API_KEY=[redacted]"');
    expect(redactSecrets("error: 'API_KEY=abcd1234'")).toBe("error: 'API_KEY=[redacted]'");
    expect(redactSecrets('"error": "request failed with API_KEY=abcd1234 set"')).toBe('"error": "request failed with API_KEY=[redacted] set"');
    expect(redactSecrets('failed (API_KEY=abcd1234)')).toBe('failed (API_KEY=[redacted])');
    expect(redactSecrets('[API_KEY=abcd1234]')).toBe('[API_KEY=[redacted]]');
    expect(redactSecrets('error: API_KEY=abcd1234.')).toBe('error: API_KEY=[redacted].');
    expect(redactSecrets('error: API_KEY=abcd1234. Retrying')).toBe('error: API_KEY=[redacted]. Retrying');
  });

  it('redacts values holding ":" or "!"', () => {
    expect(redactSecrets('error: API_KEY=ab:cd1234')).toBe('error: API_KEY=[redacted]');
    expect(redactSecrets('password=hunter2!')).toBe('password=[redacted]');
  });

  it('does not exhaust the stack on a long chain of assignments', () => {
    const text = 'e: ' + 'a='.repeat(2000) + 'a';
    expect(() => redactSecrets(text)).not.toThrow();
    expect(() => safeText(text, 2000)).not.toThrow();
  });

  it('reaches what the MCP gateway hands out', () => {
    const out = safeText('error: AWS_SECRET_ACCESS_KEY=abcd1234efgh5678\nsaid: api_key=sk-short123', 2000);
    expect(out).not.toContain('abcd1234efgh5678');
    expect(out).not.toContain('sk-short123');
  });
});
