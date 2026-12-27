import type { Definition, Image, Link, Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

export interface MentionMaskAuditResult {
  readonly rawHandles: string[];
  readonly maskedHandles: string[];
  readonly suppressedInCodeOrQuotes: string[];
}

const markdownParser = unified().use(remarkParse).use(remarkGfm);

const MENTION_TOKEN_RE = /@([a-z][a-z0-9-]{0,23})/gi;
const PRE_MENTION_DISALLOWED_RE = /[\p{L}\p{N}_.@]/u;
const POST_MENTION_DISALLOWED_RE = /[\p{L}\p{N}_/-]/u;
const DOMAIN_LABEL_CHAR_RE = /[\p{L}\p{N}]/u;

function maskRangePreservingLines(chars: string[], start: number, end: number): void {
  const from = Math.max(0, Math.min(start, chars.length));
  const to = Math.max(from, Math.min(end, chars.length));
  for (let i = from; i < to; i += 1) {
    const ch = chars[i];
    if (ch !== '\n' && ch !== '\r') {
      chars[i] = ' ';
    }
  }
}

function findMatchingBracketEnd(source: string, openIdx: number, end: number): number {
  let depth = 0;
  for (let i = openIdx; i < end; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function maskLinkNode(source: string, chars: string[], node: Link, start: number, end: number): void {
  if (source[start] === '[') {
    const closeIdx = findMatchingBracketEnd(source, start, end);
    if (closeIdx >= 0 && closeIdx + 1 < end && source[closeIdx + 1] === '(') {
      maskRangePreservingLines(chars, closeIdx + 1, end);
    }
    return;
  }
  // Autolink (<https://...>) or GFM autolink literal (https://..., email@example.com): mask the entire URL/email span.
  maskRangePreservingLines(chars, start, end);
}

function maskImageNode(source: string, chars: string[], node: Image, start: number, end: number): void {
  if (source.startsWith('![', start)) {
    const closeIdx = findMatchingBracketEnd(source, start + 1, end);
    if (closeIdx >= 0 && closeIdx + 1 < end && source[closeIdx + 1] === '(') {
      maskRangePreservingLines(chars, closeIdx + 1, end);
      return;
    }
    if (node.url) {
      // Image reference (`![alt][ref]`): URL lives in its `definition` node, handled separately.
      return;
    }
  }
  maskRangePreservingLines(chars, start, end);
}

function maskDefinitionNode(source: string, chars: string[], _node: Definition, start: number, end: number): void {
  if (source[start] === '[') {
    const closeIdx = findMatchingBracketEnd(source, start, end);
    if (closeIdx >= 0 && closeIdx + 1 < end && source[closeIdx + 1] === ':') {
      maskRangePreservingLines(chars, closeIdx + 2, end);
      return;
    }
  }
  maskRangePreservingLines(chars, start, end);
}

/**
 * Pure opt-in AST masker that replaces fenced/indented `code`, `inlineCode`, `blockquote`,
 * and link/image URL spans with ASCII spaces while preserving exact line layout (`\n`, `\r`)
 * and UTF-16 string length.
 *
 * Strictly diagnostic/audit-only: NEVER alters live `GroupCollaborationEngine` / `shared/rooms.ts`
 * `parseRecipients` behavior.
 */
export function stripCodeAndQuotesForMentions(markdown: string): string {
  if (typeof markdown !== 'string' || markdown.length === 0) return '';

  let tree: Root;
  try {
    tree = markdownParser.parse(markdown) as Root;
  } catch {
    return markdown;
  }

  const chars = markdown.split('');

  visit(tree, (node: Nodes) => {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return;

    switch (node.type) {
      case 'code':
      case 'inlineCode':
      case 'blockquote':
        maskRangePreservingLines(chars, start, end);
        break;
      case 'link':
        maskLinkNode(markdown, chars, node, start, end);
        break;
      case 'image':
        maskImageNode(markdown, chars, node, start, end);
        break;
      case 'definition':
        maskDefinitionNode(markdown, chars, node, start, end);
        break;
      default:
        break;
    }
  });

  return chars.join('');
}

function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return text.slice(index - 2, index);
    }
  }
  return text[index - 1];
}

function charAt(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined;
  const cp = text.codePointAt(index);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

function extractKnownHandles(text: string, allowedHandles: ReadonlySet<string>): string[] {
  if (!text || allowedHandles.size === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  MENTION_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_RE.exec(text)) !== null) {
    const startIdx = match.index;
    const endIdx = startIdx + match[0].length;
    const prev = charBefore(text, startIdx);
    if (prev !== undefined && PRE_MENTION_DISALLOWED_RE.test(prev)) continue;

    const next = charAt(text, endIdx);
    if (next !== undefined && POST_MENTION_DISALLOWED_RE.test(next)) continue;
    if (next === '.') {
      const afterDot = charAt(text, endIdx + 1);
      if (afterDot !== undefined && DOMAIN_LABEL_CHAR_RE.test(afterDot)) continue;
    }

    const handle = (match[1] ?? '').toLowerCase();
    if (!allowedHandles.has(handle) || seen.has(handle)) continue;
    seen.add(handle);
    found.push(handle);
  }

  return found;
}

/**
 * Opt-in diagnostic/audit analyzer comparing known `@handle` occurrences in raw Markdown
 * against AST-masked Markdown (`stripCodeAndQuotesForMentions`).
 *
 * Strictly diagnostic: NEVER changes live `GroupCollaborationEngine` or `parseRecipients` behavior.
 */
export function auditMentionMasking(markdown: string, handles: readonly string[]): MentionMaskAuditResult {
  const normalized = new Set<string>();
  for (const h of handles) {
    const clean = h.trim().toLowerCase();
    if (clean) normalized.add(clean);
  }

  const rawHandles = extractKnownHandles(markdown, normalized);
  const masked = stripCodeAndQuotesForMentions(markdown);
  const maskedHandles = extractKnownHandles(masked, normalized);
  const maskedSet = new Set<string>(maskedHandles);
  const suppressedInCodeOrQuotes = rawHandles.filter((h) => !maskedSet.has(h));

  return {
    rawHandles,
    maskedHandles,
    suppressedInCodeOrQuotes,
  };
}
