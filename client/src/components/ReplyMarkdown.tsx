import { Children, memo, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';

/**
 * An agent's reply as formatting, not as typed characters (2026-11-23): paragraphs, emphasis, modest headings, lists, code
 * spans, fenced code with a copy control, block quotes, tables and links, through the react-markdown and remark-gfm the app
 * already uses for notes and the Editor's preview. Display only: what the app stores, and what Copy copies, is the reply as
 * the agent wrote it.
 *
 * Safety, which is the point:
 * - No raw HTML is ever rendered: react-markdown shows it as the typed text without a raw plugin, and none is added.
 * - Only http and https links are links, opened the way the app opens a web link (a new window, which the desktop shell
 *   hands to the system browser). Everything else (javascript:, file:, data:, claude://, codex://, hermes://, a relative
 *   path) is inert text with its target on hover: a reply never opens anything by itself, and never an agent app (rule 2).
 * - Images are never fetched: a reply's picture shows its text. The app's own picture cards are separate rows, unchanged.
 * - Bounded: past REPLY_FORMAT_MAX characters the rest is shown as typed. The reply is formatted in blocks (paragraphs at
 *   the margin), each kept while its text is unchanged, so a streaming reply formats only its last block again and an
 *   unclosed code fence is closed for display, so it reads as code while it arrives instead of flickering.
 */
export const REPLY_FORMAT_MAX = 50_000;

/** Only web links open; undefined: the link is shown as inert text. */
export function webHref(href: string | undefined | null): string | undefined {
  const h = (href ?? '').trim();
  return /^https?:\/\/[^\s]+$/i.test(h) ? h : undefined;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The reply cut into blocks: at blank lines outside code fences, where the next line starts at the margin (an indented line
 * belongs to the block above: a list item's later paragraph, an indented code block). An open fence at the end is closed.
 */
export function replyBlocks(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let cur: string[] = [], fence: string | undefined, blank = false;
  for (const line of lines) {
    const f = FENCE.exec(line)?.[1];
    if (fence) {
      cur.push(line);
      if (f && f[0] === fence[0] && f.length >= fence.length && line.trim() === f) fence = undefined;
      continue;
    }
    if (!line.trim()) { blank = true; cur.push(line); continue; }
    if (blank && !/^\s/.test(line) && cur.some((l) => l.trim())) { blocks.push(cur.join('\n')); cur = []; }
    blank = false;
    if (f) fence = f;
    cur.push(line);
  }
  if (cur.some((l) => l.trim())) blocks.push(fence ? `${cur.join('\n')}\n${fence}` : cur.join('\n'));
  return blocks;
}

/** Strings in a node's children through `map` (task numbers and paths in a team conversation); elements as they are. */
function mapText(children: ReactNode, map: ((s: string) => ReactNode) | undefined): ReactNode {
  if (!map) return children;
  return Children.map(children, (c) => (typeof c === 'string' ? map(c) : c));
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null), [copied, setCopied] = useState(false);
  const copy = () => {
    const code = ref.current?.querySelector('code')?.textContent ?? ref.current?.textContent ?? '';
    void navigator.clipboard?.writeText(code.replace(/\n$/, '')).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); }, () => undefined);
  };
  return <div className="reply-code">
    <pre ref={ref}>{children}</pre>
    <button type="button" className="reply-code-copy" aria-label={copied ? 'Copied' : 'Copy code'} title={copied ? 'Copied' : 'Copy code'} onClick={copy}>{copied ? <Check size={12} /> : <Copy size={12} />}</button>
  </div>;
}

function components(map?: (s: string) => ReactNode): Components {
  const text = (Tag: 'p' | 'li' | 'td' | 'th' | 'em' | 'strong' | 'del') => ({ children }: { children?: ReactNode }) => <Tag>{mapText(children, map)}</Tag>;
  // headings stay modest in a conversation: the largest is a step above the text
  const heading = (level: 1 | 2 | 3) => ({ children }: { children?: ReactNode }) => { const Tag = level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5'; return <Tag className={`reply-h reply-h${level}`}>{mapText(children, map)}</Tag>; };
  return {
    p: text('p'), li: text('li'), td: text('td'), th: text('th'), em: text('em'), strong: text('strong'), del: text('del'),
    h1: heading(1), h2: heading(2), h3: heading(3), h4: heading(3), h5: heading(3), h6: heading(3),
    a: ({ href, children }) => {
      const web = webHref(href);
      return web ? <a href={web} target="_blank" rel="noreferrer noopener" title={web}>{children}</a> : <span className="md-link-inert" title={href ? `${href} (a reply does not open this)` : undefined}>{children}</span>;
    },
    img: ({ alt, src }) => <span className="md-img-inert" title={typeof src === 'string' && src ? `${src} (a reply's picture is not fetched)` : undefined}>[{alt || 'image'}]</span>,
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
    input: ({ checked, type }) => (type === 'checkbox' ? <input type="checkbox" checked={!!checked} disabled readOnly /> : null),
  };
}

const plugins = [remarkGfm];
const Block = memo(function Block({ text, parts }: { text: string; parts: Components }) {
  return <ReactMarkdown remarkPlugins={plugins} components={parts}>{text}</ReactMarkdown>;
});

/**
 * The formatted reply. `mapText` turns plain words into the app's own links (a team's task numbers and project paths);
 * `className` joins the message text's own class. Copying a selection of the whole reply copies the original text.
 */
export function ReplyMarkdown({ text, className, mapText: map }: { text: string; className?: string; mapText?: (s: string) => ReactNode }) {
  const parts = useMemo(() => components(map), [map]);
  const head = text.length > REPLY_FORMAT_MAX ? text.slice(0, REPLY_FORMAT_MAX) : text, rest = text.length > REPLY_FORMAT_MAX ? text.slice(REPLY_FORMAT_MAX) : '';
  const blocks = useMemo(() => replyBlocks(head), [head]);
  const box = useRef<HTMLDivElement>(null);
  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    const el = box.current, sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (el && sel && copiesWhole(sel.toString(), el.innerText)) { e.clipboardData.setData('text/plain', text); e.preventDefault(); }
  };
  return <div ref={box} className={`md reply-md${className ? ` ${className}` : ''}`} onCopy={onCopy}>
    {blocks.map((b, i) => <Block key={i} text={b} parts={parts} />)}
    {rest ? <div className="reply-rest"><div className="faint">The rest of this reply, {rest.length.toLocaleString()} characters, is shown as typed.</div><div className="reply-plain">{rest}</div></div> : null}
  </div>;
}

/** Whether a copied selection is the whole reply (then the original text is copied, Markdown and all). */
export function copiesWhole(selected: string, shown: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return !!norm(shown) && norm(selected) === norm(shown);
}

/** A copy control for a whole reply: the original text, exactly as the agent wrote it. */
export function CopyReply({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className="room-tuning reply-copy" aria-label={copied ? 'Copied' : 'Copy this reply as written'} title={copied ? 'Copied' : 'Copy this reply as written'} onClick={() => void navigator.clipboard?.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); }, () => undefined)}>{copied ? <Check size={12} /> : <Copy size={12} />}</button>;
}

