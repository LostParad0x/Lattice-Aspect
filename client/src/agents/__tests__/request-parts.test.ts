import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PendingRequest } from '@shared/unified';
import { RequestCard, waitingApproval } from '../components/RequestCard';
import { requestAnswers } from '../components/request-model';

vi.mock('../managed-api', () => ({ managedApi: { answer: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * A command request in its parts (2026-12-01, after the second real turn drew "Network for this agent is …", the command,
 * the agent's description and "Runs as you without an operating-system sandbox." as one mono block): the agent's own
 * description as a plain sentence under the heading, the command alone in the recessed block, and the app's notes as quiet
 * lines under it. The decisions, their labels and their order are the request's, unchanged.
 */
const detail = 'Network for this agent is "Ask when needed". node src/app.js\nRun the greeter script with node\nRuns as you without an operating-system sandbox.';
const request = (over: Partial<PendingRequest> = {}): PendingRequest => ({
  id: 'r1', sessionId: 's1', actionId: 'a1', nativeId: 'n1', nativeTurnId: 't1', itemId: 'i1', generation: 'g', argsDigest: 'd'.repeat(64), policyVersion: 3, binding: 'b'.repeat(64),
  kind: 'approval', title: 'Run this PowerShell command?', detail, scope: 'C:\\Temp\\proj', questions: [], decisions: ['allow-once', 'allow-task', 'allow-run', 'allow-agent', 'deny', 'cancel'], state: 'pending', createdAt: '2026-12-01T10:00:00.000Z', ...over,
});
const draw = (r: PendingRequest) => renderToStaticMarkup(createElement(RequestCard, { request: r, refresh: () => undefined }));
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => m[2]);

describe('invisible characters in an approval', () => {
  const unmarked = (html: string) => html.replace(/<\/?mark\b[^>]*>/g, '');

  it('gives a real hidden space a distinct mark while leaving a typed escape and ordinary spaces alone', () => {
    const r = request({ detail: '', parts: { command: 'echo \\u00A0 \u00A0 end' } });
    const html = draw(r);
    expect(html).toMatch(/echo \\u00A0 <mark class="rq-codepoint"[^>]*>\\u00A0<\/mark> end/);
    expect(waitingApproval(r).once).toBe(false);
    expect(waitingApproval(request({ detail: '', parts: { command: 'echo ok\r\n\tmore' } })).once).toBe(true);
  });

  it.each([0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x00a0, 0x1680, 0x2007, 0x2009, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff, 0x034f, 0xe0001])('shows code point %i and always requires review', (code) => {
    const mark = String.fromCodePoint(code);
    const escape = code > 0xffff ? '\\u{E0001}' : '\\u' + code.toString(16).toUpperCase().padStart(4, '0');
    const command = 'ab' + mark + 'cd' + mark;
    const r = request({ title: 'Run?', detail: '', scope: '', parts: { command } });
    const bar = waitingApproval(r), full = draw(r);
    expect(bar.once).toBe(false);
    expect(bar.deny).toBe(true);
    expect(bar.summary).toContain('ab' + escape + 'cd' + escape);
    expect(unmarked(full)).toContain('ab' + escape + 'cd' + escape);
    expect(full.match(/class="rq-codepoint"/g)).toHaveLength(2);
    expect(full).not.toContain(mark);
    expect(r.parts?.command).toBe(command);
  });

  it('reveals marks in paths, replacements, notes and legacy details, including text outside a short diff preview', () => {
    const r = request({ title: 'Run\u2069?', scope: 'work\u202A', detail: 'original\u200D', parts: {
      file: 'report\u202E.txt', changes: [{ old: 'from\u2068', new: 'row\n'.repeat(400) + 'to\u200C' }], notes: ['check\u200B'],
    } });
    expect(waitingApproval(r).once).toBe(false);
    const full = draw(r);
    for (const phrase of ['Run\\u2069?', 'work\\u202A', 'original\\u200D', 'report\\u202E.txt', 'from\\u2068', 'to\\u200C', 'check\\u200B']) expect(unmarked(full)).toContain(phrase);
    for (const field of ['title', 'scope', 'detail']) {
      const single = request({ [field]: 'a\u200Bb', parts: { command: 'echo' } });
      expect(waitingApproval(single).once).toBe(false);
      expect(unmarked(draw(single))).toContain('a\\u200Bb');
    }
    expect(waitingApproval(request({ parts: { command: 'echo \\u202E' } })).once).toBe(true);
  });

  it('escapes questions and option labels for display while retaining the original answer', () => {
    const r = request({ kind: 'input', detail: '', questions: [{ id: 'q', question: 'Go\u200B?', options: ['Y\u200Des'] }] });
    const full = draw(r);
    expect(unmarked(full)).toContain('Go\\u200B?');
    expect(unmarked(full)).toContain('Y\\u200Des');
    expect(requestAnswers(r.questions, { q: { choices: [0], own: false, other: '' } })).toEqual({ q: ['Y\u200Des'] });
  });
});

const parts = { about: 'Run the greeter script with node', command: 'node src/app.js', notes: ['Network for this agent is "Ask when needed".', 'Runs as you without an operating-system sandbox.'] };

describe('a command request drawn from its parts', () => {
  it('puts the description under the heading, the command alone in the block and each note on its own quiet line', () => {
    const html = draw(request({ parts }));
    expect(html).toContain('<p class="rq-title">Run this PowerShell command?</p><p class="rq-about">Run the greeter script with node</p><pre class="rq-detail rq-command">node src/app.js</pre>');
    expect(html).toContain('<div class="rq-notes"><p class="rq-note">Network for this agent is &quot;Ask when needed&quot;.</p><p class="rq-note">Runs as you without an operating-system sandbox.</p></div>');
    // the block holds the command and nothing else
    const block = /<pre class="rq-detail rq-command">([\s\S]*?)<\/pre>/.exec(html)![1];
    expect(block).toBe('node src/app.js');
    expect(html).not.toContain('<pre class="rq-detail">');
  });
  it('keeps a multi-line command whole in its block, line breaks and all', () => {
    const command = 'cd src\nnode app.js --name "Robin"\nnode app.js --check';
    const html = draw(request({ parts: { command, notes: ['Runs as you without an operating-system sandbox.'] } }));
    expect(html).toContain('<pre class="rq-detail rq-command">cd src\nnode app.js --name &quot;Robin&quot;\nnode app.js --check</pre>');
    expect(html).not.toContain('class="rq-about"');
  });
  it('a request without parts (an older one, another runtime’s) shows its detail whole, as before', () => {
    const html = draw(request());
    expect(html).toContain(`<pre class="rq-detail">${detail.replace(/"/g, '&quot;')}</pre>`);
    expect(html).not.toContain('rq-command');
    expect(html).not.toContain('rq-note');
  });
  it('the decisions, their labels and their order are the same with parts or without', () => {
    expect(buttons(draw(request({ parts })))).toEqual(buttons(draw(request())));
  });
});

/**
 * A file request in its parts (2026-12-01, after the third real turn drew "Allow Edit?" over
 * {"file_path":"C:\\Temp\\aos-bui-trial3\\proj\\src\\app.js","old_string":…} in its block): the file's name with its folder
 * quiet beside it, the change as diff lines in the block, a Write as its first lines with a line count, and a quiet line for
 * replace_all. The heading stays the request's title; detail is never parsed.
 */
describe('a file request drawn from its parts', () => {
  const file = 'C:\\Temp\\aos-bui-trial3\\proj\\src\\app.js';
  const args = { file_path: file, old_string: "const name = 'World';", new_string: "const name = 'Lattice';", replace_all: false };
  const edit = (p: PendingRequest['parts'], over: Partial<PendingRequest> = {}) => request({ title: 'Allow Edit?', detail: JSON.stringify(args), decisions: ['allow-once', 'deny', 'cancel'], scope: 'C:\\Temp\\aos-bui-trial3\\proj', parts: p, ...over });
  it('an Edit: the heading, the name with its folder relative to the project, and the change as removed and added lines', () => {
    const html = draw(edit({ file, changes: [{ old: "const name = 'World';", new: "const name = 'Lattice';" }] }));
    expect(html).toContain('<p class="rq-title">Allow Edit?</p><p class="rq-file" title="C:\\Temp\\aos-bui-trial3\\proj\\src\\app.js"><span class="rq-file-name">app.js</span><span class="rq-file-dir">src</span></p>');
    expect(html).toContain('<div class="tp-dl t-del"><span class="tp-dl-sign" aria-label="removed">−</span><span class="tp-dl-text">const name = &#x27;World&#x27;;</span></div><div class="tp-dl t-add"><span class="tp-dl-sign" aria-label="added">+</span><span class="tp-dl-text">const name = &#x27;Lattice&#x27;;</span></div>');
    // no raw arguments anywhere on the card
    expect(html).not.toContain('file_path');
    expect(html).not.toContain('old_string');
    expect(html).not.toContain('Replaces every occurrence');
  });
  it('a file outside the project keeps its whole folder; one at the project’s top shows no folder', () => {
    expect(draw(edit({ file: 'D:\\Other\\notes.md', changes: [{ old: 'a', new: 'b' }] }))).toContain('<span class="rq-file-name">notes.md</span><span class="rq-file-dir">D:\\Other</span>');
    expect(draw(edit({ file: 'C:\\Temp\\aos-bui-trial3\\proj\\README.md', changes: [{ old: 'a', new: 'b' }] }))).toContain('<span class="rq-file-name">README.md</span></p>');
    // the project's folder matched without regard to case or the kind of separator
    expect(draw(edit({ file: 'c:/temp/aos-bui-trial3/proj/src/lib/x.ts', changes: [{ old: 'a', new: 'b' }] }))).toContain('<span class="rq-file-dir">src/lib</span>');
  });
  it('replace_all is a quiet line; several changes are each headed; a cut change says so', () => {
    expect(draw(edit({ file, changes: [{ old: 'World', new: 'Lattice', all: true }] }))).toContain('<p class="rq-note">Replaces every occurrence.</p>');
    const multi = draw(edit({ file, changes: [{ old: 'a', new: 'b' }, { old: 'c', new: 'd', all: true }] }));
    expect(multi).toContain('<div class="tp-dl t-note"><span class="tp-dl-text">Change 1 of 2</span></div>');
    expect(multi).toContain('<span class="tp-dl-text">Change 2 of 2 · replaces every occurrence</span>');
    expect(draw(edit({ file, changes: [{ old: 'a', new: 'b' }], cut: true }))).toContain('<p class="rq-note">Part of this change was too long to keep here, so only its start is shown.</p>');
  });
  it('a Write: its first lines and how many it writes', () => {
    const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const html = draw(edit({ file, content }, { title: 'Allow Write?' }));
    expect(html).toContain('<span class="tp-dl-text">line 12</span>');
    expect(html).not.toContain('line 13<');
    expect(html).toContain('<p class="rq-note">20 lines; the first 12 are shown.</p>');
    expect(draw(edit({ file, content: 'one\n' }))).toContain('<p class="rq-note">1 line.</p>');
  });
  it('the decisions are the same with file parts or without, and without parts the detail is shown whole as before', () => {
    const p = { file, changes: [{ old: 'a', new: 'b' }] };
    expect(buttons(draw(edit(p)))).toEqual(buttons(draw(edit(undefined))));
    expect(draw(edit(undefined))).toContain('<pre class="rq-detail">{&quot;file_path&quot;');
  });
});
