import { approvalToken, ApiError, request } from '../../api';

/**
 * What the shared project's tabs of package P3 (agents and runs, terminals and previews, administration) send: reads are
 * the app's ordinary GETs (the page key rides in its cookie), and every change carries this start's approval token,
 * fetched once and fetched again after a 403, as package 3A's client does (client/src/collab/api.ts). A refused change is
 * never sent again by itself. Nothing here keeps what passes through it: a backup's passphrase goes into one request's
 * header or body and is held nowhere in this module.
 */

let token: string | undefined;
async function tokenNow(): Promise<string> {
  if (!token) token = await approvalToken();
  return token;
}
const forget = (error: unknown) => { if (error instanceof ApiError && error.status === 403) token = undefined; };

export const read = <T>(url: string): Promise<T> => request<T>('GET', url);

export async function change<T>(url: string, data: unknown = {}): Promise<T> {
  const t = await tokenNow();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': t }); }
  catch (error) { forget(error); throw error; }
}

/** A file sent as the body (a backup to restore, an export to import): its bytes, with the token, and any extra headers. */
export async function upload<T>(url: string, bytes: Blob | ArrayBuffer, headers: Record<string, string> = {}): Promise<T> {
  const t = await tokenNow();
  const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'x-agentic-os-approval': t, ...headers }, body: bytes });
  let data: { error?: string; code?: string; issues?: string[] } & Record<string, unknown> = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const error = new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data.code, data.issues, data);
    forget(error);
    throw error;
  }
  return data as T;
}

const e = encodeURIComponent;
/** The base of one shared project's routes. */
export const projectBase = (projectId: string): string => `/api/collab/projects/${e(projectId)}`;
export { e as enc };
