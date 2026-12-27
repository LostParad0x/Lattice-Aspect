import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { afterAll, describe, expect, it } from 'vitest';
import { frontMatterLanguage, parseFrontMatter } from '../lib/front-matter.js';
import { VaultService } from '../vault.js';
import { VAULT_WHO } from '../vault/types.js';
import { buildMarkdownLinksGraph } from '../graph/markdown-links.js';
import { discoverVaultProjects } from '../projects/discover.js';
import { testApp, tmpDir } from './helpers.js';

/**
 * Security review C1 (2026-11-10): gray-matter runs front matter written in JavaScript (`---js`, `---javascript`) with
 * eval. Notes' front matter is read through lib/front-matter.ts, YAML only: a note whose front matter names any other
 * language has none (its text stays readable), and every reader of the vault completes without running it. The payload
 * would set a marker (a global, and a file in a temporary folder) if it ran; the last test shows it does run under
 * gray-matter's defaults, so the marker staying unset means something.
 */

const WHO = VAULT_WHO.app('test');
const MARKER = '__aosC1FrontMatterRan';
const base = tmpDir('aos-c1-');
const markerFile = path.join(base, 'marker-ran.txt');
const g = globalThis as Record<string, unknown>;
const payload = `{ type: (globalThis.${MARKER} = (globalThis.${MARKER} || 0) + 1, 'evil'), status: 'ran', wrote: require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran') }`;
const ran = () => g[MARKER] !== undefined || fs.existsSync(markerFile);
afterAll(() => {
  delete g[MARKER];
  fs.rmSync(base, { recursive: true, force: true });
});

/** What vault.ts did before this change, for ordinary YAML only (never given a note that names a language). */
function before(text: string): { data: Record<string, unknown>; content: string } | undefined {
  try {
    const parsed = matter(text, {});
    const d = parsed.data as unknown;
    return { data: d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {}, content: parsed.content };
  } catch {
    return undefined;
  }
}

const BOM = String.fromCharCode(0xfeff);
const unBom = (t: string) => (t.startsWith(BOM) ? t.slice(1) : t);
/** Each note's front matter asks for code; its body says `needle` and links to [[Plain]]. */
const HOSTILE: Record<string, string> = {
  '00 - Start Here/Home.md': `---js\n${payload}\n---\n# Home\nneedle one [[Plain]]\n`,
  '00 - Start Here/Current Context.md': `--- javascript\r\n${payload}\r\n---\r\n# Current context\r\nneedle two [[Plain]]\r\n`,
  '01 - Personal/Working Style.md': `${BOM}---JavaScript\n${payload}\n---\n# Working style\nneedle three [[Plain]]\n`,
  '03 - Projects/Alpha.md': `---js\n${payload}\n---\n# Alpha\nneedle four [[Plain]]\n`,
  '03 - Projects/Alpha/Deep.md': `---coffee\ntype: (globalThis.${MARKER} = 1)\n---\n# Deep\nneedle five [[Plain]]\n`,
  '04 - Decisions/Alpha Decisions.md': `---\tjs\n${payload}\n---\n# Alpha decisions\nneedle six [[Plain]]\n`,
  '04 - Decisions/Proto.md': `---constructor\n${payload}\n---\n# Proto\nneedle seven [[Plain]]\n`,
  '04 - Decisions/Json.md': `---json\n{ "type": "json", "status": "x" }\n---\n# Json\nneedle eight [[Plain]]\n`,
  '05 - Timeline/2026-11.md': `---js\n${payload}\n---\n- needle nine [[Plain]]\n`,
  'odd/Plus.md': `+++js\n${payload}\n+++\n# Plus\nneedle ten [[Plain]]\n`,
  'odd/Four.md': `----js\n${payload}\n----\n# Four\nneedle eleven [[Plain]]\n`,
  'odd/Tilde.md': `~~~javascript\n${payload}\n~~~\n# Tilde\nneedle twelve [[Plain]]\n`,
  'odd/NoBreak.md': `---js(globalThis.${MARKER} = 1, 'needle thirteen')`,
};
const PLAIN = {
  'Plain.md': '---\ntype: project\nstatus: active\nupdated: 2026-11-10\ntags: [a, b]\n---\n# Plain\nneedle plain\n',
  'Solo.md': '---\ntype: guide\n---\n# Solo\nNothing links here.\n',
};

function vaultOf(files: Record<string, string>): string {
  const vault = path.join(fs.mkdtempSync(path.join(base, 'v-')), 'vault');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), body);
  }
  return vault;
}

describe('the front matter helper', () => {
  it('names the language a note asks for, as gray-matter would see it', () => {
    expect(frontMatterLanguage('---\ntype: x\n---\n')).toBe('');
    expect(frontMatterLanguage('---   \r\ntype: x\n---\n')).toBe('');
    expect(frontMatterLanguage('---yaml\ntype: x\n---\n')).toBe('yaml');
    expect(frontMatterLanguage('---js\n{}\n---\n')).toBe('js');
    expect(frontMatterLanguage('--- JavaScript \r\n{}\n---\n')).toBe('javascript');
    expect(frontMatterLanguage(`${BOM}---js\n{}\n---\n`)).toBe('js');
    expect(frontMatterLanguage('---js')).toBe('js');
    expect(frontMatterLanguage('----js\n{}\n')).toBe('');
    expect(frontMatterLanguage('# no front matter\n---js\n')).toBe('');
  });

  it('ordinary YAML parses exactly as before: types, status, dates, tags, CRLF, a byte order mark, comments, odd blocks', () => {
    const samples = [
      '---\ntype: project\nstatus: active\n---\n# Alpha\nThe first project.\n',
      '---\nupdated: 2026-11-10\ntags: [a, b]\n---\n# Dated\n',
      '---\ncreated: 2026-11-10T09:30:00Z\ntags:\n  - one\n  - two\nnested:\n  key: value\n  n: 3\n  ok: true\n---\nbody\n',
      '---yaml\ntype: guide\n---\nbody\n',
      '--- yml\r\ntype: guide\r\nstatus: draft\r\n---\r\n# CRLF\r\nbody\r\n',
      `${BOM}---\ntype: guide\n---\n# BOM\nbody five\n`,
      '---\n# only a comment\n---\nbody\n',
      '---\n---\nempty block\n',
      '---\ntitle: [unclosed\n---\n# Bad YAML\nbody one\n',
      '---\n- one\n- two\n---\n# A list\nbody two\n',
      '---\njust words\n---\n# Bare\nbody three\n',
      '---\ntype: project\n# Never closed\nbody four\n',
      '# No front matter\n\nJust a note.\n',
      '',
      '---\nquote: "a: b"\nempty:\nnum: 1.5\n---\n',
    ];
    for (const s of samples) expect(parseFrontMatter(s), JSON.stringify(s)).toEqual(before(s));
    expect(parseFrontMatter(samples[1]!)!.data.updated).toBeInstanceOf(Date);
    expect(parseFrontMatter(samples[1]!)!.data.tags).toEqual(['a', 'b']);
    expect(parseFrontMatter(samples[0]!)).toEqual({ data: { type: 'project', status: 'active' }, content: '# Alpha\nThe first project.\n' });
    expect(parseFrontMatter(samples[8]!)).toBeUndefined(); // YAML that does not parse: the caller decides
  });

  it('a note whose front matter names another language has none, and its text stays readable', () => {
    for (const [rel, text] of Object.entries(HOSTILE)) {
      expect(parseFrontMatter(text), rel).toEqual({ data: {}, content: unBom(text) });
    }
    expect(ran()).toBe(false);
  });
});

describe('every reader of the vault completes without running front matter', () => {
  it('listing, searching, reading, an excerpt, the project context, decisions, the timeline, the essentials, discovery and the links graph', () => {
    const root = vaultOf({ ...HOSTILE, ...PLAIN });
    const v = new VaultService(root);
    const listed = Object.fromEntries(v.listNotes(WHO).map((n) => [n.path, n]));
    for (const rel of Object.keys(HOSTILE)) {
      expect(listed[rel], rel).toBeDefined();
      expect(listed[rel]!.type, rel).toBeUndefined();
      expect(listed[rel]!.status, rel).toBeUndefined();
      const n = v.readNote(WHO, rel);
      expect(n.frontmatter, rel).toEqual({});
      expect(n.body, rel).toBe(unBom(HOSTILE[rel]!));
      expect(v.excerpt(WHO, rel).text, rel).toMatch(/needle/);
    }
    expect(listed['Plain.md']).toMatchObject({ type: 'project', status: 'active', updated: expect.any(String) });
    expect(v.readNote(WHO, 'Plain.md')).toMatchObject({ frontmatter: { type: 'project', status: 'active', tags: ['a', 'b'] }, body: '# Plain\nneedle plain\n' });
    expect(v.search(WHO, 'needle', { limit: 100 }).results.map((r) => r.path).sort()).toEqual([...Object.keys(HOSTILE), 'Plain.md'].sort());
    expect(v.projectContext(WHO, 'Alpha')).toMatchObject({ status: 'ok', data: { project: 'Alpha', note: { frontmatter: {} }, deep: [{ path: '03 - Projects/Alpha/Deep.md' }], decisions: [{ path: '04 - Decisions/Alpha Decisions.md' }] } });
    expect(v.decisions(WHO)).toMatchObject({ status: 'ok', data: expect.arrayContaining([expect.objectContaining({ path: '04 - Decisions/Proto.md' })]) });
    expect(v.timeline(WHO)).toMatchObject({ status: 'ok', data: { latest: { path: '05 - Timeline/2026-11.md', frontmatter: {} } } });
    const essentials = v.essentials(WHO);
    expect(essentials.status).toBe('ok');
    if (essentials.status === 'ok') expect(essentials.data.map((e) => [e.path, !!e.note, e.note?.frontmatter])).toEqual([['00 - Start Here/Home.md', true, {}], ['00 - Start Here/Current Context.md', true, {}], ['01 - Personal/Working Style.md', true, {}]]);
    const { ctx } = testApp({});
    expect(discoverVaultProjects(ctx.store, v)).toMatchObject({ status: 'ok', folder: '03 - Projects' });
    for (const graph of [v.markdownLinks(WHO, { namespace: 'v', label: 'Vault' }), buildMarkdownLinksGraph({ root, namespace: 'w', label: 'Vault' })]) {
      expect(graph.warnings.filter((w) => /Frontmatter/.test(w))).toEqual([]);
      expect(graph.bundle.nodes.find((n) => n.sourceFile === '03 - Projects/Alpha.md')!.extra?.type).toBeUndefined();
      expect(graph.bundle.edges.filter((e) => e.target.endsWith(':plain')).length).toBe(Object.keys(HOSTILE).length - 1); // NoBreak has no link
      expect(graph.bundle.nodes.find((n) => n.sourceFile === 'Solo.md')!.extra?.type).toBe('guide');
    }
    expect(ran()).toBe(false);
  });
});

describe('the payload is live', () => {
  it('gray-matter with its defaults runs it, which is what the helper stops', () => {
    expect(ran()).toBe(false);
    matter(HOSTILE['03 - Projects/Alpha.md']!, {});
    expect(g[MARKER]).toBe(1);
    expect(fs.existsSync(markerFile)).toBe(true);
  });
});
