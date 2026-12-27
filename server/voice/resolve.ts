/**
 * Working out which team, task, agent, project or workspace a spoken reference means (2026-10-29). "This task" or no
 * name at all means what the page has selected; a name is matched against live records. When more than one fits, or
 * none does, the answer is a question with the real options, never a guess. Resolving a target never grants anything:
 * the action that uses it runs with its own checks.
 */
export interface Candidate<T> {
  id: string;
  /** Spoken forms: the name, a handle, "#12" for a task. */
  names: string[];
  value: T;
  /** How the options are read back in a question. */
  label: string;
}

export type Resolution<T> =
  | { ok: true; value: T; label: string; how: 'id' | 'selection' | 'only' | 'name' }
  | { ok: false; reason: 'ambiguous'; options: string[] }
  | { ok: false; reason: 'none'; options: string[] };

const DEICTIC = /^(?:it|this|that|this one|that one|current|the current one|selected|the selected one|here|same|the same one)$/;
const STOP = new Set(['the', 'a', 'an', 'my', 'our', 'team', 'task', 'agent', 'conversation', 'project', 'workspace', 'called', 'named', 'number', 'please', 'one', 'current', 'selected', 'this', 'that']);
const NUMBER_WORDS: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19', twenty: '20' };

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[@#'’"“”.,!?:;()[\]{}]/g, ' ')
    .replace(/[-_/]+/g, ' ')
    .split(/\s+/)
    .map((w) => NUMBER_WORDS[w] ?? w)
    .filter(Boolean)
    .join(' ');
}

const tokens = (text: string) => normalize(text).split(' ').filter((w) => w && !STOP.has(w));

const KINDS = '(?:team|task|agent|conversation|project|workspace)';

/** No name, "this", "it", "the task", "this team", "the current workspace": the selection, not a name. */
export function isDeictic(query: string | undefined): boolean {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return true;
  if (new RegExp(`^(?:this|that|the current|the selected|current|selected|the same)\\s+(?:${KINDS.slice(3, -1)}|one)$`).test(q)) return true;
  const rest = q.replace(new RegExp(`^(?:the\\s+)?${KINDS}\\b\\s*`), '').trim();
  return rest === '' || DEICTIC.test(rest);
}

/** Options read back in a question: at most six, so a spoken list stays short. */
const options = <T>(list: Candidate<T>[]) => list.slice(0, 6).map((c) => c.label);

export function resolveTarget<T>(query: string | undefined, candidates: Candidate<T>[], selectedId?: string): Resolution<T> {
  if (!candidates.length) return { ok: false, reason: 'none', options: [] };
  const q = (query ?? '').trim();
  const byId = q ? candidates.find((c) => c.id === q) : undefined;
  if (byId) return { ok: true, value: byId.value, label: byId.label, how: 'id' };
  if (isDeictic(q)) {
    const selected = selectedId ? candidates.find((c) => c.id === selectedId) : undefined;
    if (selected) return { ok: true, value: selected.value, label: selected.label, how: 'selection' };
    if (candidates.length === 1) return { ok: true, value: candidates[0]!.value, label: candidates[0]!.label, how: 'only' };
    return { ok: false, reason: 'ambiguous', options: options(candidates) };
  }
  const nq = normalize(q), qt = tokens(q);
  const exact = candidates.filter((c) => c.names.some((n) => normalize(n) === nq || (qt.length > 0 && tokens(n).join(' ') === qt.join(' '))));
  if (exact.length === 1) return { ok: true, value: exact[0]!.value, label: exact[0]!.label, how: 'name' };
  if (exact.length > 1) {
    // the selection breaks a tie only between records that all match the name
    const selected = selectedId ? exact.find((c) => c.id === selectedId) : undefined;
    if (selected) return { ok: true, value: selected.value, label: selected.label, how: 'selection' };
    return { ok: false, reason: 'ambiguous', options: options(exact) };
  }
  if (!qt.length) return { ok: false, reason: 'none', options: options(candidates) };
  const containing = candidates.filter((c) => c.names.some((n) => { const nt = tokens(n); return qt.every((t) => nt.some((w) => w === t || (t.length >= 3 && w.startsWith(t)))); }));
  if (containing.length === 1) return { ok: true, value: containing[0]!.value, label: containing[0]!.label, how: 'name' };
  if (containing.length > 1) return { ok: false, reason: 'ambiguous', options: options(containing) };
  return { ok: false, reason: 'none', options: options(candidates) };
}

/** The question asked back when a target is not clear. */
export function clarifyText(kind: string, query: string | undefined, r: Extract<Resolution<unknown>, { ok: false }>): string {
  if (r.reason === 'ambiguous') return `Which ${kind}${query ? ` for "${query}"` : ''}? ${r.options.join(', ')}.`;
  if (!r.options.length) return `There is no ${kind} to use.`;
  return `I can't find a ${kind}${query ? ` called "${query}"` : ''}. The ones I see are ${r.options.join(', ')}.`;
}
