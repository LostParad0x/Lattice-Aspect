/**
 * Pass or fail, read from a teammate's own result text (a completion report's `tests[].result`, 2026-10-11): reports
 * carry no status field, so this is a reading of the words, labelled as such wherever it is shown.
 */
export type TestVerdict = 'pass' | 'fail' | 'unknown';

export function verdictOf(result: string | undefined): TestVerdict {
  const t = result ?? '';
  if (/\b(fail|failed|failing|failure|failures|error|errors)\b/i.test(t) && !/\b0 (fail|failed|failures|errors)\b/i.test(t)) return 'fail';
  return /\b(pass|passed|passing|ok|success|succeeded|green)\b/i.test(t) ? 'pass' : 'unknown';
}
