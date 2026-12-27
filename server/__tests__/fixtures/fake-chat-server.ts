import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * A stand-in OpenAI-compatible model server on a loopback port (2026-11-23, the local voice brain's tests): GET /v1/models,
 * llama.cpp's GET /props, and POST /v1/chat/completions streamed as server-sent events. Each completion follows the next
 * step of a script, so a test says exactly what the "model" streams: text, reasoning, think tags, a tool call (its
 * arguments split across chunks), a reply that never calls a tool, a slow first token, or a connection that dies in the
 * middle. It records every request (body and headers) and serves nothing else. No real model is loaded.
 */

export interface Piece {
  text?: string;
  /** Streamed in the reasoning_content field, as llama.cpp's reasoning extraction sends it. */
  reasoning?: string;
  tool?: { name: string; args: unknown; id?: string };
  /** Wait this long before this piece. */
  delayMs?: number;
  /** Close the connection here, with no finish reason (the server went away). */
  die?: boolean;
}

export interface Step {
  pieces: Piece[];
  /** stop, tool_calls (the default when a tool piece is in the step) */
  finish?: string;
  promptTokens?: number;
  /** Answer with this status and body instead of a stream. */
  status?: number;
  body?: string;
}

export interface FakeChatServer {
  url: string;
  port: number;
  requests: Array<{ path: string; body: any; headers: http.IncomingHttpHeaders }>;
  /** The completions' bodies, in order. */
  chats(): any[];
  script: Step[];
  models: Array<{ id: string; meta?: Record<string, unknown> }>;
  /** /props' default_generation_settings.n_ctx; undefined answers 404 (a server with no /props). */
  nCtx?: number;
  /** /v1/models answers this status (401 asks for a key). */
  modelsStatus: number;
  close(): Promise<void>;
}

const sse = (res: http.ServerResponse, v: unknown) => res.write(`data: ${JSON.stringify(v)}\n\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fakeChatServer(o: { script?: Step[]; models?: FakeChatServer['models']; nCtx?: number } = {}): Promise<FakeChatServer> {
  const state: Omit<FakeChatServer, 'url' | 'port' | 'close' | 'chats'> = { requests: [], script: o.script ?? [], models: o.models ?? [{ id: 'stand-in-8b', meta: { n_ctx_train: 131072 } }], nCtx: 'nCtx' in o ? o.nCtx : 65536, modelsStatus: 200 };
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => void (async () => {
      let body: any;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      state.requests.push({ path: req.url ?? '', body, headers: req.headers });
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (state.modelsStatus !== 200) return void res.writeHead(state.modelsStatus).end('{}');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: state.models.map((m) => ({ object: 'model', owned_by: 'llamacpp', ...m })) }));
      }
      if (req.method === 'GET' && req.url === '/props') {
        if (state.nCtx === undefined) return void res.writeHead(404).end('{}');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ default_generation_settings: { n_ctx: state.nCtx }, modalities: { vision: false } }));
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const step = state.script.shift() ?? { pieces: [{ text: 'Okay.' }] };
        if (step.status) return void res.writeHead(step.status, { 'content-type': 'application/json' }).end(step.body ?? '{}');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let calls = 0, toolSeen = false;
        for (const p of step.pieces) {
          if (p.delayMs) await sleep(p.delayMs);
          if (res.destroyed) return;
          if (p.die) { res.socket?.destroy(); return; }
          if (p.reasoning) sse(res, { choices: [{ index: 0, delta: { reasoning_content: p.reasoning } }] });
          if (p.text) sse(res, { choices: [{ index: 0, delta: { content: p.text } }] });
          if (p.tool) {
            toolSeen = true;
            const index = calls++, args = JSON.stringify(p.tool.args), half = Math.ceil(args.length / 2);
            sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index, id: p.tool.id ?? `call_${index}`, type: 'function', function: { name: p.tool.name, arguments: args.slice(0, half) } }] } }] });
            sse(res, { choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: args.slice(half) } }] } }] });
          }
        }
        sse(res, { choices: [{ index: 0, delta: {}, finish_reason: step.finish ?? (toolSeen ? 'tool_calls' : 'stop') }] });
        sse(res, { choices: [], usage: { prompt_tokens: step.promptTokens ?? Math.round(raw.length / 3.5), completion_tokens: 12 } });
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(404).end();
    })());
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const fake = state as FakeChatServer;
  fake.url = `http://127.0.0.1:${port}`;
  fake.port = port;
  fake.chats = () => state.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => r.body);
  fake.close = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return fake;
}
