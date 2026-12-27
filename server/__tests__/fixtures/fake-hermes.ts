/**
 * A stand-in for Hermes's api-server (2026-11-02) as a fetch function: no port, no process, nothing reaches Hermes.
 * It records every request, starts runs, streams each run's events as server-sent events, and continues a run that
 * asked for approval once the approval arrives. `script` says what a run does.
 */
export interface FakeRunScript { approval?: { request_id: string; description: string }; output?: string; fail?: string }

export function fakeHermes(script: (input: string) => FakeRunScript = () => ({ output: 'Done.' })) {
  const requests: Array<{ method: string; path: string; auth: string | null; body?: unknown }> = [];
  const approvals: Array<{ run: string; choice: unknown; request_id: unknown }> = [];
  const runs = new Map<string, { script: FakeRunScript; push?: (e: Record<string, unknown>, end?: boolean) => void; backlog: Array<{ e: Record<string, unknown>; end: boolean }> }>();
  let n = 0, seq = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const emit = (runId: string, e: Record<string, unknown>, end = false) => {
    const r = runs.get(runId)!;
    if (r.push) r.push({ run_id: runId, ...e }, end); else r.backlog.push({ e: { run_id: runId, ...e }, end });
  };
  const finish = (runId: string) => {
    const s = runs.get(runId)!.script;
    if (s.fail) emit(runId, { event: 'run.failed', error: s.fail }, true);
    else emit(runId, { event: 'run.completed', output: s.output ?? 'Done.' }, true);
  };

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ method, path: url.pathname, auth, ...(body ? { body } : {}) });
    const p = url.pathname.replace(/^\/p\/[^/]+/, '');
    // as the real Hermes: its health check answers without a key (2026-11-17), everything else needs this profile's key
    if (method === 'GET' && p === '/v1/health') return json(200, { status: 'ok' });
    if (auth !== 'Bearer test-hermes-key-1') return json(401, { error: { message: 'Invalid gateway API key' } });
    if (!url.pathname.startsWith('/p/voice/')) return json(404, { error: { message: 'unknown profile' } });
    if (method === 'GET' && p === '/v1/models') return json(200, { object: 'list', data: [{ id: 'hermes-agent', object: 'model' }] });
    if (method === 'GET' && p === '/v1/capabilities') return json(200, { capabilities: ['runs', 'approvals'] });
    if (method === 'GET' && p === '/v1/skills') return json(200, { skills: [{ name: 'research' }, { name: 'summarize' }] });
    if (method === 'GET' && p === '/v1/toolsets') return json(200, { toolsets: [{ name: 'web' }, { name: 'terminal' }] });
    if (method === 'POST' && p === '/v1/runs') {
      const runId = `run_${(n += 1)}`;
      runs.set(runId, { script: script(String(body?.input ?? '')), backlog: [] });
      emit(runId, { event: 'run.queued' });
      const s = runs.get(runId)!.script;
      if (s.approval) emit(runId, { event: 'approval.request', ...s.approval, choices: ['once', 'session', 'always', 'deny'] });
      else finish(runId);
      return json(202, { run_id: runId, status: 'queued' });
    }
    let m = p.match(/^\/v1\/runs\/([\w-]+)\/events$/);
    if (method === 'GET' && m) {
      const r = runs.get(m[1]!);
      if (!r) return json(404, { error: { message: 'no run' } });
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          r.push = (e, end) => { c.enqueue(enc.encode(`id: ${(seq += 1)}\ndata: ${JSON.stringify(e)}\n\n`)); if (end) c.close(); };
          for (const b of r.backlog.splice(0)) r.push(b.e, b.end);
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    m = p.match(/^\/v1\/runs\/([\w-]+)\/approval$/);
    if (method === 'POST' && m) {
      approvals.push({ run: m[1]!, choice: body?.choice, request_id: body?.request_id });
      if (body?.choice === 'deny') emit(m[1]!, { event: 'run.failed', error: 'The step was denied.' }, true);
      else finish(m[1]!);
      return json(200, { ok: true });
    }
    return json(404, { error: { message: `no route ${method} ${p}` } });
  }) as typeof fetch;

  return { fetch: fetchFn, requests, approvals };
}
