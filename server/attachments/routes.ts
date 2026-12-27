import fs from 'node:fs';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { ATTACHMENT_KINDS, type AttachmentKind, type AttachmentRecord } from '../../shared/attachments.js';
import { info } from './store.js';
import { sameKey } from '../lib/page-key.js';

/** What a page is told about one attachment: what a chip shows, whether it is an image, and whether a message sent it. */
const view = (r: AttachmentRecord) => ({ ...info(r), addedAt: r.addedAt, ...(r.image ? { image: true } : {}), ...(r.sentIn !== undefined ? { sent: true } : {}) });

/** A Content-Disposition naming the saved (already safe) name, with an ASCII fallback (RFC 6266 and 5987). */
export function disposition(kind: 'attachment' | 'inline', name: string): string {
  const ascii = [...name].map(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) < 127 && ch !== '"' && ch !== '\\' ? ch : '_').join('');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/**
 * Attachments' routes (2026-11-07; docs/INTEGRATIONS.md "Attachments"). Every change holds the page key (originGuard)
 * and, like the managed and room changes, the per-boot approval token from an exact app Origin; reads are the app's
 * ordinary GETs. Through the remote door they behave exactly as other page-keyed routes do, with nothing of their own.
 * An upload is the raw file (application/octet-stream) with its name in x-attachment-name (percent-encoded), streamed
 * and counted as it arrives: past the cap the rest is never read. The conversation must exist; a change needs it not
 * archived.
 */
export function registerAttachmentRoutes(api: Hono, ctx: AppContext) {
  const store = ctx.attachments;
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
  };
  const target = (c: Context, change: boolean): { kind: AttachmentKind; id: string } => {
    const kind = c.req.param('kind') ?? '', id = c.req.param('id') ?? '';
    if (!ATTACHMENT_KINDS.includes(kind as AttachmentKind) || !/^[a-f0-9]{32}$/.test(id)) throw coded('Not found.', 'NOT_FOUND');
    if (kind === 'managed') {
      const s = ctx.agents.managed?.get(id);
      if (!s || s.id !== id) throw coded('Managed session not found.', 'NOT_FOUND');
      if (change && s.archivedAt) throw coded('This conversation is archived. Restore it to attach files.', 'CONFLICT');
    } else if (ctx.rooms.conversation(id).archived && change) throw coded('This conversation is archived. Nothing was attached.', 'CONFLICT');
    return { kind: kind as AttachmentKind, id };
  };
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try { if (mutate) approved(c); return c.json(await fn(c)); } catch (error) { return fail(c, error); }
  };

  api.get('/attachments/:kind/:id', wrap((c) => { const t = target(c, false); return { attachments: store.list(t.kind, t.id).map(view) }; }));
  api.post('/attachments/:kind/:id', async (c) => {
    try {
      approved(c);
      const t = target(c, true);
      const name = c.req.header('x-attachment-name');
      if (!name?.trim()) throw coded('Name the file in x-attachment-name. Nothing was attached.', 'BAD_REQUEST');
      const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (type !== 'application/octet-stream') throw coded('Send the file itself as application/octet-stream. Nothing was attached.', 'BAD_REQUEST');
      const length = c.req.header('content-length'), declared = length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : undefined;
      const record = await store.add(t.kind, t.id, name, c.req.raw.body, declared);
      return c.json({ attachment: view(record), attachments: store.pending(t.kind, t.id) }, 201);
    } catch (error) { return fail(c, error); }
  });
  api.get('/attachments/:kind/:id/:fileId', (c) => {
    try {
      const t = target(c, false), r = store.get(t.kind, t.id, c.req.param('fileId') ?? '');
      const file = store.pathOf(t.kind, t.id, r);
      if (!fs.existsSync(file)) throw coded('This attachment is no longer kept.', 'GONE');
      // a sniffed image may be shown inline (the transcript's thumbnail); everything else is only ever a download
      const inline = !!r.image && c.req.query('download') !== '1';
      c.header('Content-Type', r.image ? r.type : 'application/octet-stream');
      c.header('Content-Disposition', disposition(inline ? 'inline' : 'attachment', r.name));
      c.header('Content-Security-Policy', "default-src 'none'; sandbox");
      c.header('Content-Length', String(fs.statSync(file).size));
      return c.body(fs.readFileSync(file));
    } catch (error) { return fail(c, error); }
  });
  api.delete('/attachments/:kind/:id/:fileId', wrap((c) => { const t = target(c, true); return { attachments: store.remove(t.kind, t.id, c.req.param('fileId') ?? '') }; }, true));
}
