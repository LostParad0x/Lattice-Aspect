import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { PROOF_ROUTE, pageProof, proofNonce, sameKey, START_ID } from './page-key.js';

export function sameDataFolder(a: string, b: string): boolean {
  const normalize = (p: string) => {
    let full = path.resolve(p);
    try { full = fs.realpathSync.native(full); } catch { /* missing folders compare lexically */ }
    return process.platform === 'win32' ? full.replace(/^\\\\\?\\/, '').toLowerCase() : full;
  };
  return normalize(a) === normalize(b);
}

/**
 * What answers on a port. "agentic-os" is only what the listener says of itself (its health route's ok and name), which
 * anything can say: which data folder it serves is proved, never read from the answer (proveService, security review H1).
 */
export type ServiceStatus = { kind: 'free' } | { kind: 'occupied' } | { kind: 'agentic-os'; url: string };

/** One GET on 127.0.0.1 with no redirects, a bounded body and a time limit: the status and the text, or the error code. */
function getText(port: number, route: string, ms: number): Promise<{ status: number; text: string } | { error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number; text: string } | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = http.get(`http://127.0.0.1:${port}${route}`, { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 64 * 1024) { finish({ error: 'TOO_LARGE' }); req.destroy(); }
      });
      res.on('error', () => finish({ error: 'RESET' }));
      res.on('end', () => finish({ status: res.statusCode ?? 0, text: body }));
    });
    const timer = setTimeout(() => { finish({ error: 'TIMEOUT' }); req.destroy(); }, ms);
    req.on('error', (err: NodeJS.ErrnoException) => finish({ error: err.code ?? 'ERROR' }));
  });
}

/** No redirects, bounded response and timeout: never mistake a hung listener for a free port. */
export async function probeService(port: number): Promise<ServiceStatus> {
  const got = await getText(port, '/api/health', 2000);
  if ('error' in got) return got.error === 'ECONNREFUSED' ? { kind: 'free' } : { kind: 'occupied' };
  try {
    const value = JSON.parse(got.text);
    if (got.status === 200 && value?.ok === true && value.name === 'agentic-os') return { kind: 'agentic-os', url: `http://127.0.0.1:${port}` };
  } catch { /* a different service */ }
  return { kind: 'occupied' };
}

/**
 * What a listener did when asked for the proof: "proven"; "absent" when nothing listens on the port (the connection was
 * refused); "silent" when something took the connection but gave no answer in time; "reset" when the connection was
 * dropped before an answer came, which is what a service that is stopping or restarting does (Ctrl+C, tsx watch on a
 * save), so it is the service not being there right now, never an accusation (second review of claude/upgrade-sec-reads,
 * item 6); "wrong" for anything else: an answer without the proof (another shape, a wrong proof, a service from before
 * the proof), an oversized answer.
 */
export type ProofAnswer = 'proven' | 'absent' | 'silent' | 'reset' | 'wrong';
const RESETS = new Set(['ECONNRESET', 'RESET', 'EPIPE', 'ECONNABORTED']);

/**
 * Asks the listener on 127.0.0.1:<port> to prove it holds `key` (page-key.ts, pageProof): a fresh nonce each time, the
 * answer compared in constant time, and the key itself never sent.
 */
export async function askProof(port: number, key: string, ms = 2000): Promise<ProofAnswer> {
  return (await askService(port, key, ms)).answer;
}

/**
 * askProof, and with a proof the service's start id (lib/page-key.ts START_ID), from which the holder of the key works out
 * the page's credential for that start (pageSession). The id is taken only from an answer that proved the key.
 */
export async function askService(port: number, key: string, ms = 2000): Promise<{ answer: ProofAnswer; start?: string }> {
  const nonce = proofNonce();
  const got = await getText(port, `${PROOF_ROUTE}?nonce=${nonce}`, ms);
  if ('error' in got) return { answer: got.error === 'ECONNREFUSED' ? 'absent' : got.error === 'TIMEOUT' ? 'silent' : RESETS.has(got.error) ? 'reset' : 'wrong' };
  if (got.status !== 200) return { answer: 'wrong' };
  try {
    const value = JSON.parse(got.text) as { proof?: unknown; start?: unknown } | null;
    if (typeof value?.proof !== 'string' || !sameKey(value.proof, pageProof(key, port, nonce))) return { answer: 'wrong' };
    return { answer: 'proven', ...(typeof value.start === 'string' && START_ID.test(value.start) ? { start: value.start } : {}) };
  } catch {
    return { answer: 'wrong' };
  }
}

/** Whether the listener on 127.0.0.1:<port> proves it holds `key`. */
export async function proveService(port: number, key: string, ms = 2000): Promise<boolean> {
  return (await askProof(port, key, ms)) === 'proven';
}
