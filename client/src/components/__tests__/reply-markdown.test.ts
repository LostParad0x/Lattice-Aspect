import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { copiesWhole, REPLY_FORMAT_MAX, ReplyMarkdown, replyBlocks, webHref } from '../ReplyMarkdown';

/** An agent's reply as formatting (2026-11-23): the safe subset, what is refused, streaming, copying and a 200 kB reply. */
const html = (text: string, mapText?: (s: string) => string) => renderToStaticMarkup(h(ReplyMarkdown, { text, ...(mapText ? { mapText } : {}) }));

describe('a reply shows its Markdown as formatting', () => {
  it('renders the safe subset: emphasis, modest headings, lists, code, quotes, tables and web links', () => {
    const out = html([
      '# Plan', '', 'Some **bold**, *emphasis* and `npm test`.', '', '- one', '- two', '', '1. first', '2. second', '',
      '> quoted', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '```ts', 'const x = 1;', '```', '', 'See [the docs](https://example.com/docs).',
    ].join('\n'));
    expect(out).toContain('<h3 class="reply-h reply-h1">Plan</h3>'); // a heading stays a step above the text, never a page title
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<em>emphasis</em>');
    expect(out).toContain('<code>npm test</code>');
    expect(out).toMatch(/<ul>\s*<li>one<\/li>/);
    expect(out).toMatch(/<ol>\s*<li>first<\/li>/);
    expect(out).toContain('<blockquote>');
    expect(out).toContain('<table>');
    expect(out).toMatch(/<pre><code class="language-ts">const x = 1;\n<\/code><\/pre><button type="button" class="reply-code-copy" aria-label="Copy code"/);
    expect(out).toContain('<a href="https://example.com/docs" target="_blank" rel="noreferrer noopener" title="https://example.com/docs">the docs</a>');
    expect(out).not.toContain('**');
  });

  it('never renders raw HTML: tags are shown as the typed text', () => {
    const out = html('Hello <script>alert(1)</script> and <img src=x onerror="alert(2)"> and <b>bold</b>\n\n<iframe src="https://evil.example"></iframe>');
    expect(out).not.toMatch(/<script|<img|<iframe|<b>/);
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('&lt;iframe');
  });

  it('opens only web links: script, file, data, agent-app and relative links are inert text', () => {
    for (const href of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<b>x</b>', 'claude://resume/abc', 'codex://thread/1', 'hermes://open', 'notes/plan.md', 'vbscript:msgbox']) {
      const out = html(`[click](${href})`);
      expect(out, href).not.toContain('<a ');
      expect(out, href).toContain('class="md-link-inert"');
    }
    expect(webHref('https://example.com/x')).toBe('https://example.com/x');
    expect(webHref('HTTP://example.com')).toBe('HTTP://example.com');
    expect(webHref('https://exa mple.com')).toBeUndefined();
    expect(webHref('//example.com')).toBeUndefined();
    // a bare address is a web link through GFM's autolinks, and still only http(s)
    expect(html('see https://example.com/a now')).toContain('<a href="https://example.com/a"');
  });

  it('fetches no picture: a remote image shows its text only, and nothing preloads it', () => {
    const out = html('![a chart](https://tracker.example/pixel.png) and ![](http://x.example/y.gif)');
    expect(out).not.toMatch(/<img|<link|preload/);
    expect(out).toContain('[a chart]');
    expect(out).toContain('[image]');
  });

  it('keeps the app\'s own links: plain words go through mapText, code does not', () => {
    const out = html('Done with T3 in **src/a.ts**, see `T4`.', (s) => s.replace(/T3/g, '[T3]').replace(/src\/a\.ts/g, '[src/a.ts]'));
    expect(out).toContain('Done with [T3] in <strong>[src/a.ts]</strong>');
    expect(out).toContain('<code>T4</code>');
  });
});

describe('streaming', () => {
  it('an open code fence is closed for display, so the arriving code reads as code', () => {
    const blocks = replyBlocks('Here:\n\n```js\nconst a = 1;\nconst b');
    expect(blocks).toEqual(['Here:\n', '```js\nconst a = 1;\nconst b\n```']);
    expect(html('Here:\n\n```js\nconst a = 1;')).toContain('<pre><code class="language-js">const a = 1;\n</code></pre>');
  });

  it('a growing reply keeps every earlier block exactly as it was, so only the last one is formatted again', () => {
    const full = 'Intro **bold**\n\n- one\n- two\n\nMore text that keeps\ngrowing';
    let before: string[] = [];
    for (let i = 1; i <= full.length; i++) {
      const now = replyBlocks(full.slice(0, i));
      for (let k = 0; k < before.length - 1; k++) expect(now[k], `at ${i}`).toBe(before[k]);
      before = now;
    }
    expect(before).toEqual(['Intro **bold**\n', '- one\n- two\n', 'More text that keeps\ngrowing']);
  });

  it('an unclosed bold stays in its own block and does not reformat the rest', () => {
    const out = html('First paragraph.\n\nSecond with **unclosed');
    expect(out).toContain('<p>First paragraph.</p>');
    expect(out).toContain('<p>Second with **unclosed</p>');
  });

  it('a blank line inside a fence, and a list item\'s indented paragraph, do not split the block', () => {
    expect(replyBlocks('```\na\n\nb\n```\n\nafter')).toEqual(['```\na\n\nb\n```\n', 'after']);
    expect(replyBlocks('1. item\n\n   more of it\n\nnext')).toEqual(['1. item\n\n   more of it\n', 'next']);
  });
});

describe('copying and size', () => {
  it('copying the whole reply copies its original text; a part copies what is shown', () => {
    expect(copiesWhole(' Plan\n\nSome bold text ', 'Plan Some bold text')).toBe(true);
    expect(copiesWhole('Some bold', 'Plan Some bold text')).toBe(false);
    expect(copiesWhole('', '')).toBe(false);
  });

  it('a 200 kB reply renders in bounded time, formatting the first part and showing the rest as typed', () => {
    const para = 'A paragraph with **bold**, `code`, a [link](https://example.com) and a list:\n\n- one\n- two\n\n';
    const text = para.repeat(Math.ceil(200_000 / para.length)).slice(0, 200_000);
    const t0 = performance.now();
    const out = html(text);
    const ms = performance.now() - t0;
    console.log(`[reply markdown] a ${text.length.toLocaleString()}-character reply rendered in ${Math.round(ms)} ms (formatted up to ${REPLY_FORMAT_MAX.toLocaleString()})`);
    expect(out).toContain(`The rest of this reply, ${(text.length - REPLY_FORMAT_MAX).toLocaleString()} characters, is shown as typed.`);
    expect(ms).toBeLessThan(5000);
  });
});
