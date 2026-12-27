/** Public builds use major.minor.patch with an optional beta sequence. Older share packets
 * use a date and a dotted sequence. Compare both numerically and reject malformed versions. */
export const RELEASE_VERSION = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}(?:-beta\.[1-9]\d{0,4})?$/;
export const isBuildVersion = (v: unknown): v is string =>
  typeof v === 'string' && (RELEASE_VERSION.test(v) || /^\d{1,4}(?:\.\d{1,4}){1,4}$/.test(v));

export function newerVersion(a: string, b: string): boolean {
  if (!isBuildVersion(a) || !isBuildVersion(b)) return false;
  const [left, aBeta] = a.split('-beta.'), [right, bBeta] = b.split('-beta.');
  const x = left!.split('.').map(Number), y = right!.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const delta = (x[i] ?? 0) - (y[i] ?? 0);
    if (delta) return delta > 0;
  }
  return bBeta !== undefined && (aBeta === undefined || Number(aBeta) > Number(bBeta));
}
