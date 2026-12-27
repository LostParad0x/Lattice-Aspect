import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * One word for each thing (2026-11-03; the glossary is docs/SPATIAL-WORKSPACE.md, "Words"). The words the glossary
 * retired must not come back as labels anywhere in the client. A retired word may stay where it explains rather than
 * names: in a tooltip or a hint on the same line (`title=`, `title:`, `hint:`), or inside a block that starts with a
 * `// vocabulary: details` comment and runs to the next blank line (the folded details of a confirmation). Comments do
 * not count. VOCAB_ROOT points the scan somewhere else (to check an older tree fails it).
 */

const RETIRED: Array<{ term: string; why: string; except?: string[] }> = [
  { term: 'Waiting on you', why: 'Needs you is the one name (the bell, the project page, notifications)' },
  { term: 'waiting on you', why: 'Needs you is the one name' },
  { term: 'Acknowledge', why: 'the marks are Seen, Snooze and Resolve' },
  { term: 'Not running', why: 'a session that ended is Finished' },
  { term: 'Open, idle', why: 'Idle' },
  { term: 'Open, waiting', why: 'Idle' },
  { term: 'Recently active', why: 'Idle (the hint says it was only written to lately)' },
  { term: 'Request review', why: '"Request a review…" opens the dialog titled "Request a review"' },
  { term: 'Hand off now', why: '"Hand off…" opens the dialog titled "Hand off"' },
  { term: 'Hand off to…', why: '"Hand off…"' },
  { term: 'Prepare a handoff', why: 'the button opens a review request: "Request a review…"' },
  { term: 'Send this handoff', why: 'the confirmation is one line: "Send to X?"' },
  { term: 'Cancel pending handoff', why: 'one cancel question in the Outbox and on the Canvas' },
  { term: 'Cancel this pending handoff', why: 'one cancel question in the Outbox and on the Canvas' },
  { term: 'Claude relay', why: 'routes stay out of labels' },
  { term: 'Codex daemon', why: 'routes stay out of labels' },
  { term: "Codex's daemon", why: 'routes stay out of labels' },
  { term: 'Read-only turn', why: 'routes stay out of labels' },
  { term: '(Alt+C)', why: 'nothing binds Alt+C in the workspace', except: ['App.tsx'] },
  { term: 'Not in a project', why: '"No project" is the filter, its chip and its group' },
  { term: 'No agents open', why: 'the crew counts sessions' },
  { term: 'Reading agents', why: 'the crew counts sessions' },
  { term: 'Activity feed', why: 'Live Activity is the panel' },
  { term: 'Add agent', why: 'the Canvas puts a conversation on it ("Add conversation"); a new one is "New agent"' },
  { term: 'Note only', why: 'a plan review\'s third decision is "Neither approved nor held" (Neither on its radio), as the message and labels say' },
];

const root = process.env.VOCAB_ROOT ? path.resolve(process.env.VOCAB_ROOT) : path.resolve(__dirname, '..');

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Each line with comments blanked, and whether it sits where a retired word may stay. */
function lines(src: string): Array<{ n: number; text: string; allowed: boolean }> {
  const raw = src.split(/\r?\n/);
  // blank block comments (JSX ones too), keeping the line count
  const code = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).split(/\r?\n/);
  let details = false;
  return raw.map((line, i) => {
    if (/\/\/\s*vocabulary: details/.test(line)) details = true;
    else if (!line.trim()) details = false;
    const text = (code[i] ?? '').replace(/(^|[^:'"`\\])\/\/.*$/, '$1');
    return { n: i + 1, text, allowed: details || /\btitle[=:]|\bhint:/.test(text) };
  });
}

export function findRetired(dir = root): string[] {
  const found: string[] = [];
  for (const f of files(dir)) {
    const rel = path.relative(dir, f).replaceAll('\\', '/');
    for (const l of lines(fs.readFileSync(f, 'utf8'))) {
      if (l.allowed) continue;
      for (const r of RETIRED) if (l.text.includes(r.term) && !r.except?.some((x) => rel.endsWith(x))) found.push(`${rel}:${l.n}: "${r.term}" (${r.why})`);
    }
  }
  return found;
}

describe('one vocabulary', () => {
  it('no retired word is a label in the client', () => {
    expect(findRetired()).toEqual([]);
  });

  it('the scan finds a retired word in a label and lets it stay in a tooltip or folded details', () => {
    const tmp = fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMP ?? '.', 'vocab-'));
    try {
      fs.writeFileSync(path.join(tmp, 'a.tsx'), "export const A = () => <h2>Waiting on you</h2>;\n// Waiting on you, in a comment\nexport const B = () => <b title=\"Claude relay\">Into the live conversation</b>;\n// vocabulary: details\nconst ROUTE = {\n  relay: 'Claude relay',\n};\n\nexport const C = 'Read-only turn';\n");
      expect(findRetired(tmp)).toEqual(['a.tsx:1: "Waiting on you" (Needs you is the one name (the bell, the project page, notifications))', 'a.tsx:9: "Read-only turn" (routes stay out of labels)']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
