import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AttachmentChips, MessageAttachments } from '../Attachments';
import { attachmentUrl, composerProblem, pastedName, sameAttachments, withAttachments, type AttachmentView } from '../attachments-api';

const conv = 'c'.repeat(32);
const view = (over: Partial<AttachmentView>): AttachmentView => ({ id: 'a0000000000000001', name: 'plan.md', size: 2048, type: 'text/markdown', addedAt: '2026-11-07T00:00:00Z', ...over });

/** Every element in a rendered tree, so a test can find the remove button and press it (no DOM needed). */
function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const props = node.props as { children?: ReactNode };
  return [node, ...elements(props.children)];
}

describe('the composer’s attachments (2026-11-07)', () => {
  it('says what is wrong in its own words before any byte is sent: size, an empty file, the count', () => {
    expect(composerProblem([{ name: 'clip.mov', size: 30 * 1024 * 1024 }], 0)).toBe('"clip.mov" is 30 MB. Choose a file no larger than 25 MB.');
    expect(composerProblem([{ name: 'blank.txt', size: 0 }], 0)).toBe('"blank.txt" is empty.');
    expect(composerProblem([{ name: 'a', size: 1 }, { name: 'b', size: 1 }], 19)).toBe('A conversation keeps at most 20 attachments (19 already). Remove some first.');
    expect(composerProblem([{ name: 'ok.txt', size: 10 }], 3)).toBeUndefined();
  });

  it('sends the ids only when there are attachments, and a retry keeps its key only with the same ones', () => {
    expect(withAttachments({ idempotencyKey: 'k', text: 'hi', draftVersion: 'v' }, [])).toEqual({ idempotencyKey: 'k', text: 'hi', draftVersion: 'v' });
    expect(withAttachments({ idempotencyKey: 'k', text: 'hi' }, ['a1', 'a2'])).toEqual({ idempotencyKey: 'k', text: 'hi', attachments: ['a1', 'a2'] });
    expect(sameAttachments(undefined, [])).toBe(true);
    expect(sameAttachments(['a1'], ['a1'])).toBe(true);
    expect(sameAttachments(['a1'], ['a1', 'a2'])).toBe(false);
  });

  it('names a pasted image for when it was pasted', () => {
    const at = new Date(2026, 10, 7, 9, 5, 3);
    expect(pastedName({ name: 'image.png', type: 'image/png' }, at)).toBe('pasted-20261107-090503.png');
    expect(pastedName({ name: '', type: 'image/jpeg' }, at)).toBe('pasted-20261107-090503.jpg');
    expect(pastedName({ name: 'diagram.png', type: 'image/png' }, at)).toBe('diagram.png');
  });

  it('shows a chip per attachment with its name, size and a remove control, and each upload’s progress or error', () => {
    const remove = vi.fn(), dismiss = vi.fn();
    const state = { items: [view({}), view({ id: 'a0000000000000002', name: 'shot.png', size: 70, type: 'image/png', image: true })], uploads: [{ key: 'u1', name: 'big.zip', size: 5 * 1024 * 1024, progress: 0.4 }, { key: 'u2', name: '.env', size: 9, progress: 0, error: '".env" looks like a credentials file. Lattice Aspect does not attach those; nothing was attached.' }], remove, dismiss };
    const html = renderToStaticMarkup(createElement(AttachmentChips, { kind: 'managed', id: conv, state }));
    expect(html).toContain('aria-label="Attachments"');
    expect(html).toContain('plan.md</span><span class="att-size">2.0 KB</span>');
    expect(html).toContain('aria-label="Remove plan.md"');
    expect(html).toContain(`<img class="att-thumb" src="/api/attachments/managed/${conv}/a0000000000000002" alt=""/>`);
    expect(html).toContain('aria-label="Uploading big.zip" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40"');
    expect(html).toContain('looks like a credentials file');
    expect(html).toContain('aria-label="Dismiss .env"');
    // pressing remove asks the server to remove that one; dismissing a failed upload drops its chip
    const tree = elements(AttachmentChips({ kind: 'managed', id: conv, state }));
    const button = (label: string) => tree.find(e => (e.props as { 'aria-label'?: string })['aria-label'] === label)!.props as { onClick: () => void };
    button('Remove plan.md').onClick();
    expect(remove).toHaveBeenCalledWith('a0000000000000001');
    button('Dismiss .env').onClick();
    expect(dismiss).toHaveBeenCalledWith('u2');
    expect(renderToStaticMarkup(createElement(AttachmentChips, { kind: 'managed', id: conv, state: { items: [], uploads: [], remove, dismiss } }))).toBe('');
  });

  it('shows a sent message’s attachments in the transcript: a download link each, a thumbnail only for an image', () => {
    const html = renderToStaticMarkup(createElement(MessageAttachments, { value: { kind: 'room', conversationId: conv, files: [{ id: 'a0000000000000003', name: 'brief.pdf', size: 3 * 1024 * 1024, type: 'application/pdf' }, { id: 'a0000000000000004', name: 'photo.jpg', size: 4096, type: 'image/jpeg' }] } }));
    expect(html).toContain('aria-label="2 attachments"');
    expect(html).toContain(`href="${attachmentUrl('room', conv, 'a0000000000000003', true)}" download="brief.pdf" title="Download brief.pdf"`);
    expect(html).toContain('brief.pdf</span><span class="att-size">3.0 MB</span>');
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(`src="/api/attachments/room/${conv}/a0000000000000004" alt="" loading="lazy"`);
    expect(attachmentUrl('room', conv, 'a0000000000000004', true)).toBe(`/api/attachments/room/${conv}/a0000000000000004?download=1`);
    expect(renderToStaticMarkup(createElement(MessageAttachments, { value: undefined }))).toBe('');
  });
});
