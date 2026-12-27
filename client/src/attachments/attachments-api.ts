import { approvalToken, ApiError, request } from '../api';
import { ATTACHMENT_LIMITS, formatBytes, type AttachmentInfo, type AttachmentKind } from '@shared/attachments';

/** What the routes tell a page about one attachment (server/attachments/routes.ts). */
export interface AttachmentView extends AttachmentInfo { addedAt: string; image?: boolean; sent?: boolean }

let token: string | undefined;
const base = (kind: AttachmentKind, id: string) => `/api/attachments/${kind}/${encodeURIComponent(id)}`;
/** Where a chip's download link and an image's thumbnail point (download: always save, never show inline). */
export const attachmentUrl = (kind: AttachmentKind, id: string, fileId: string, download = false) => `${base(kind, id)}/${encodeURIComponent(fileId)}${download ? '?download=1' : ''}`;
/** Sniffed images only: the server gives these three types only to bytes it checked. */
export const isImage = (type: string) => /^image\/(png|jpeg|webp)$/.test(type);

/**
 * Why these files cannot be attached, in the composer's own words, before any byte is sent: the per-file size and the
 * conversation's count (the server checks again, and also refuses secret-looking names and a full conversation).
 */
export function composerProblem(files: ReadonlyArray<{ name: string; size: number }>, kept: number): string | undefined {
  const big = files.find(f => f.size > ATTACHMENT_LIMITS.fileBytes);
  if (big) return `"${big.name}" is ${formatBytes(big.size)}. Choose a file no larger than ${formatBytes(ATTACHMENT_LIMITS.fileBytes)}.`;
  const empty = files.find(f => f.size === 0);
  if (empty) return `"${empty.name}" is empty.`;
  if (kept + files.length > ATTACHMENT_LIMITS.files) return `A conversation keeps at most ${ATTACHMENT_LIMITS.files} attachments${kept ? ` (${kept} already)` : ''}. Remove some first.`;
  return undefined;
}

/** A send's body with the composer's attachments: their ids, or nothing at all when there are none (older servers). */
export function withAttachments<T extends object>(input: T, ids: readonly string[]): T & { attachments?: string[] } {
  return ids.length ? { ...input, attachments: [...ids] } : input;
}
/** Whether a kept retry still names exactly the composer's attachments; if not, it is a new message with a new key. */
export const sameAttachments = (sent: readonly string[] | undefined, now: readonly string[]) => (sent ?? []).join() === now.join();

/** A pasted image has no useful name ("image.png"): it is named for when it was pasted. */
export function pastedName(file: { name: string; type: string }, at = new Date()): string {
  if (file.name && file.name !== 'image.png' && file.name !== 'image.jpg') return file.name;
  const ext = file.type === 'image/jpeg' ? 'jpg' : file.type === 'image/webp' ? 'webp' : file.type === 'image/gif' ? 'gif' : 'png';
  const p = (n: number) => String(n).padStart(2, '0');
  return `pasted-${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}.${ext}`;
}

async function change<T>(method: string, url: string): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>(method, url, undefined, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}

export const attachmentsApi = {
  list: (kind: AttachmentKind, id: string) => request<{ attachments: AttachmentView[] }>('GET', base(kind, id)),
  remove: (kind: AttachmentKind, id: string, fileId: string) => change<{ attachments: AttachmentInfo[] }>('DELETE', `${base(kind, id)}/${encodeURIComponent(fileId)}`),
  /**
   * One upload: the raw file with its name in x-attachment-name (no multipart), behind the page key (the cookie) and this
   * start's approval token, with progress. A refusal comes back as the server's own words.
   */
  upload(kind: AttachmentKind, id: string, file: Blob, name: string, onProgress?: (fraction: number) => void): { done: Promise<AttachmentView>; abort: () => void } {
    const xhr = new XMLHttpRequest();
    const done = (async () => {
      if (!token) token = await approvalToken();
      return await new Promise<AttachmentView>((resolve, reject) => {
        xhr.open('POST', base(kind, id));
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Attachment-Name', encodeURIComponent(name));
        xhr.setRequestHeader('X-Agentic-OS-Approval', token!);
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
        xhr.onerror = () => reject(new ApiError('The upload didn\'t reach Lattice Aspect. Try again.', 0));
        xhr.onabort = () => reject(new ApiError('Upload cancelled.', 0, 'CANCELLED'));
        xhr.onload = () => {
          let data: { error?: string; code?: string; attachment?: AttachmentView } | null = null;
          try { data = JSON.parse(xhr.responseText); } catch { data = null; }
          if (xhr.status === 401 && data?.code === 'REMOTE_UNPAIRED') window.location.assign('/');
          if (xhr.status >= 200 && xhr.status < 300 && data?.attachment) resolve(data.attachment);
          else { if (xhr.status === 403) token = undefined; reject(new ApiError(data?.error ?? `${xhr.status} ${xhr.statusText}`, xhr.status, data?.code)); }
        };
        xhr.send(file);
      });
    })();
    return { done, abort: () => xhr.abort() };
  },
};
