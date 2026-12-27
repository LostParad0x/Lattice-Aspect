/**
 * The touch view's addresses (Issues and Releases package E, 2026-11-20; docs/issues/notes/E.md): a small page of its own,
 * `touch.html` in the client build, for capturing issues and checking whether a fix is available from a phone or a tablet.
 * It is served only through the remote door, beside the full workspace, at `/touch` and any path under it (the page reads
 * its own place from the address), and at its file name. The local listener answers those paths with a plain 404, so the
 * PC's workspace never offers it and a tab on 127.0.0.1 cannot open it.
 *
 * Serving it widens nothing a device may do: the page is static, the door's checks (the switch, the Host, HTTPS, the
 * Tailscale login, a paired device's cookie) run before it as before, an unpaired device still gets the pairing page for
 * these paths like any other, and every read and change the page makes goes through the routes a paired device already
 * had, with the same guards.
 */
export const TOUCH_FILE = 'touch.html';
/** Where the door serves it (and where its links point). */
export const TOUCH_PATH = '/touch';

/** Whether a request path (decoded, without the leading slash) is the touch view: `touch`, `touch/...` or `touch.html`. */
export function isTouchPath(rel: string): boolean {
  return rel === 'touch' || rel === TOUCH_FILE || rel.startsWith('touch/');
}

/** What the local listener says for those paths. */
export const TOUCH_LOCAL_ONLY = 'The touch view only opens through remote access. On this PC, use the workspace.';
