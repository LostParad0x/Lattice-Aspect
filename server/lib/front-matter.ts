import { createRequire } from 'node:module';
import type grayMatter from 'gray-matter';

// Loading the YAML parser touches dozens of files on Windows. A workspace
// without notes needs none of them to reach its first usable window.
const requireMatter = createRequire(import.meta.url);
let matter: typeof grayMatter | undefined;

/**
 * Notes' front matter, YAML only (security review C1, 2026-11-10). gray-matter takes the parser from the text after the
 * opening `---` (`---js`, `--- JavaScript`), and its JavaScript parser runs that block with eval: any note could make
 * the service run code, as the owner, the next time the vault was listed, searched or read. Every caller parses front
 * matter here and nowhere else (eslint.config.js refuses gray-matter anywhere else):
 *  - a block that names any language but YAML is no front matter: the whole text stays the note's body, never an error;
 *  - the delimiters and the language are fixed here, never taken from a note, and every other engine gray-matter knows
 *    (javascript, js, coffee, coffeescript, cson, json) is replaced by one that refuses, should the check above miss;
 *  - options are always given, so gray-matter keeps no cache of its own (which would hold every note ever read).
 * YAML itself is read with js-yaml's safe schema (gray-matter's own engine), which builds plain data and no objects.
 */

export interface FrontMatter {
  /** A plain object; anything else YAML can hold (a list, a bare value) reads as none. */
  data: Record<string, unknown>;
  /** The text after the front matter (the whole text when there is none), byte order mark removed. */
  content: string;
}

const refuse = (): never => {
  throw new Error('Only YAML front matter is read.');
};
const REFUSED = { parse: refuse, stringify: refuse };
const BOM = String.fromCharCode(0xfeff);
const unBom = (text: string): string => (text.charAt(0) === BOM ? text.slice(1) : text);
const YAML_NAMES = new Set(['', 'yaml', 'yml']);
const OPTIONS = { language: 'yaml', delimiters: '---' as const, engines: { javascript: REFUSED, js: REFUSED, coffee: REFUSED, coffeescript: REFUSED, cson: REFUSED, json: REFUSED } };

/**
 * The language a note's opening line names, as gray-matter would see it ('' when none). gray-matter strips a byte order
 * mark, then takes the rest of the line after `---`; here the rest of the line is taken whole (gray-matter drops its last
 * character when the text has no line break), so a name gray-matter could act on is always caught.
 */
export function frontMatterLanguage(text: string): string {
  const s = unBom(text);
  if (!s.startsWith('---') || s.charAt(3) === '-') return '';
  const rest = s.slice(3);
  const end = rest.search(/\r?\n/);
  return (end === -1 ? rest : rest.slice(0, end)).trim().toLowerCase();
}

/**
 * Front matter as a plain object and the text after it. A block naming another language is no front matter
 * ({ data: {}, content: the whole text }); YAML that does not parse is `undefined`, for the caller to decide.
 */
export function parseFrontMatter(text: string): FrontMatter | undefined {
  if (!YAML_NAMES.has(frontMatterLanguage(text))) return { data: {}, content: unBom(text) };
  matter ??= requireMatter('gray-matter') as typeof grayMatter;
  try {
    const parsed = matter(text, OPTIONS);
    const d = parsed.data as unknown;
    return { data: d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {}, content: parsed.content };
  } catch {
    return undefined;
  }
}
