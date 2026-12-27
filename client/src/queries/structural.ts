/**
 * Keeps what did not change (upgrade plan 0.4, 2026-11-10). A poll hands back a whole new object every few seconds,
 * most of it identical to the last. `keepEqual(previous, next)` returns `previous` itself when the two are equal all
 * the way down, and otherwise a value shaped like `next` in which every equal part is the very object `previous`
 * held. A reader that depends on one part (`useMemo(..., [list.agents])`) then recomputes only when that part changed.
 * Plain JSON values only: objects, arrays, strings, numbers, booleans and null, which is what the service answers with.
 */
export function keepEqual<T>(previous: T | undefined, next: T): T {
  return reuse(previous, next) as T;
}

const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function reuse(a: unknown, b: unknown): unknown {
  if (Object.is(a, b)) return a;
  if (Array.isArray(a) && Array.isArray(b)) {
    let same = a.length === b.length;
    const out = new Array<unknown>(b.length);
    for (let i = 0; i < b.length; i++) {
      out[i] = i < a.length ? reuse(a[i], b[i]) : b[i];
      if (out[i] !== a[i]) same = false;
    }
    return same ? a : out;
  }
  if (plain(a) && plain(b)) {
    const keys = Object.keys(b);
    let same = keys.length === Object.keys(a).length;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      out[key] = key in a ? reuse(a[key], b[key]) : b[key];
      if (!(key in a) || out[key] !== a[key]) same = false;
    }
    return same ? a : out;
  }
  return b;
}
