import { hasInvisibleText, requestTextRuns, visibleRequestText } from './request-model';

// Only style escapes we generated. A provider can also send the literal text "\u202E".
export function markedRequestText(text: string) {
  if (!hasInvisibleText(text)) return text;
  return requestTextRuns(text).map((part, i) => i % 2
    ? <mark key={i} className="rq-codepoint" title="Hidden or unusual character">{visibleRequestText(part)}</mark>
    : part);
}
