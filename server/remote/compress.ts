import type { MiddlewareHandler } from 'hono';
import { compress } from 'hono/compress';

/**
 * Compression for the remote door only (upgrade plan 0.5, 2026-11-10; docs/REMOTE-COMPANION.md, "Compression").
 *
 * On the PC the app's window reads the service over loopback, where size costs nothing and compressing would add work
 * to the process that is already the bottleneck: the local listener never mounts this, and it does nothing for a
 * request no door marked. Through the door the iPad fetches the client build over Tailscale, and gzip cuts it to about
 * a quarter.
 *
 * The one security question compression raises: when a compressed answer holds a secret beside text someone else can
 * influence, its length over TLS says how much of that text repeats the secret, and enough guesses spell it out
 * (BREACH). Three things are needed at once: a secret in the body, text an attacker chooses in the same body, and many
 * answers to compare. The device cookie is SameSite=Strict, so another site cannot make a paired browser ask with
 * guesses of its own; what is left is text that reaches the app some other way (a page an agent read, a feed, a file).
 *
 * So nothing is compressed unless it is listed here, and what is listed was read first and holds neither a secret nor
 * text from outside the build:
 *  - the client build's files (any GET outside /api/): the same bytes for every reader;
 *  - GET /api/changelog: the build's own CHANGELOG.md as JSON.
 *
 * Left out on purpose, and why:
 *  - /api/page/approval: this start's approval token;
 *  - /api/remote/*: pairing codes and claim secrets, the claim that sets the device cookie, devices and pairings;
 *  - /api/platform/*: the MCP gateway's routes (its event stream among them, which compression would hold back, and
 *    which never answers through the door anyway) and the agent set-up route, which hands out a credential;
 *  - /api/voice/*, /api/local/*, /api/terminals*: call set-up, endpoint configuration, terminal sessions;
 *  - GET /api/agents, the largest poll (277 kB measured) and the one this package set out to shrink: it holds no
 *    credential the app issues, but it does hold conversation text (each session's title, a 220-character preview of
 *    its latest message or tool call, and a running turn's message and result). A key pasted into a conversation can
 *    sit there beside text an agent took from a web page, which is the mix above. Adding it is one line here and is
 *    The owner’s decision; upgrade plan 0.4b cuts the same list at its source instead;
 *  - every other route that returns content word for word (transcripts, managed sessions with their context text,
 *    rooms and teams, files and /api/files/media's streamed bytes, vault notes, attachments, drafts, notes, memory,
 *    search, exports, events, activity), for the same reason;
 *  - every other route under /api/, because it was not read for this. A route is added only after it has been.
 * Answers to anything but GET, and everything sent to a device that is not paired, are never compressed either.
 */
export const DOOR_COMPRESSED_API: ReadonlySet<string> = new Set(['/api/changelog']);

/** Whether a door request's answer may be compressed: decided from the request alone, before any handler runs. */
export function doorCompresses(method: string, pathname: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  return pathname === '/api' || pathname.startsWith('/api/') ? DOOR_COMPRESSED_API.has(pathname) : true;
}

/**
 * The types that are compressed: what the client build and c.json() send as text. Never an event stream or line-by-line
 * JSON (compression would hold their chunks back), and never a format that is compressed already (png, woff2).
 */
const DOOR_COMPRESSED_TYPES = /^\s*(?:text\/(?:html|javascript|css)|application\/(?:json|manifest\+json|wasm)|image\/svg\+xml|font\/ttf)\s*(?:;|$)/i;

/**
 * gzip for the answers above, for a request that came through the door and named the encodings it accepts. Hono's own
 * middleware does the work after the handler: it leaves alone an answer that already has a Content-Encoding or a
 * Transfer-Encoding, a 206, a HEAD, Cache-Control: no-transform and a client that does not take gzip, and it keeps
 * every header the app set (the page policy, nosniff, Cache-Control), adding only Content-Encoding and Vary.
 */
export function doorCompression(): MiddlewareHandler {
  const gzip = compress({ encoding: 'gzip', contentTypeFilter: (type) => DOOR_COMPRESSED_TYPES.test(type) });
  return async (c, next) => {
    if (!c.get('listener')?.door || !doorCompresses(c.req.method, c.req.path) || c.req.header('accept-encoding') === undefined || typeof CompressionStream === 'undefined') {
      await next();
      return;
    }
    await gzip(c, next);
  };
}
