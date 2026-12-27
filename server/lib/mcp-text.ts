import { redactSecrets } from '../agents/redact.js';
import { coded } from './http.js';

/** Redact the complete message before applying a page boundary, including credentials spanning that boundary. */
export function redactMcpText(value: string): string {
  return redactSecrets(value)
    .replace(/\baos_mcp_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[redacted]')
    .replace(/\b(?:password|passwd|token|secret|api[_-]?key|authorization|cookie|approvalToken)\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '[redacted]')
    .replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, ' ');
}

export function textPage(value: string, offset: number, size = 8000) {
  const text = redactMcpText(value);
  if (offset > text.length || offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? '') && /[\uD800-\uDBFF]/.test(text[offset - 1] ?? '')) throw coded('Invalid text offset.', 'BAD_REQUEST');
  let end = Math.min(offset + size, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[end] ?? '')) end--;
  return { text: text.slice(offset, end), textOffset: offset, nextTextOffset: end < text.length ? end : null, totalTextLength: text.length };
}
