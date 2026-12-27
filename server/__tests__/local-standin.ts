import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

/**
 * A stand-in for the owner’s Strata server (WP11, 2026-11-04): the OpenAI-compatible routes the Local runtime uses, with
 * scripted replies. Used by the tests and, through qa/fake-model-server.mjs, by QA on the app stand-in. Loopback only.
 *
 * The reply follows the last user message:
 *   "read <path>"   asks for read_file on that path, then answers with the file's first line
 *   "write <path>"  at the start of a line, asks for write_file on that path, then answers "Written." (a line Agentic OS
 *                   puts in front of the message is no command, though the vault's says "what you write")
 *   "vault <words>" asks for vault_search with those words when that tool was offered, then answers with what came back
 *   "slow"          streams a word every 100 ms for a minute (to interrupt)
 *   "fail"          answers 500
 *   (no tools)      the app's own job (the project summary): a summary in the JSON it asks for
 *   anything else   streams "Hello from the stand-in model."
 *
 * Upgrade plan 4.5 (2026-11-11) adds, for the tests of a local model as a teammate:
 *   reply / queue   a scripted reply per request (StandInReply), from a function of the request or a queue the test fills;
 *                   either one, when it gives a reply, comes before the replies above
 *   strict          refuses what a strict server refuses: a tool call with no result after it, a result with no call, and
 *                   a request longer than its window (llama.cpp's exceed_context_size_error, n_ctx included unless
 *                   hideWindow, n_prompt_tokens unless hideCount), counting a token as charsPerToken characters (3 unless
 *                   set) of the messages and tools
 *   reportContext   false: the model list names no window (meta.n_ctx left out)
 * Every reply reports prompt_tokens counted that way, as a server's usage report does, unless reportUsage is false (review
 * of 4.5: a server that sends no usage report, so only a refusal's own count can correct the adapter's).
 *
 * Pictures (2026-11-23, local agents see pictures):
 *   inputModalities the model list's architecture.input_modalities (['text'] unless set; null leaves it out)
 *   llamaModels     llama.cpp's own `models` array beside `data`, with these capabilities ("multimodal" for a projector)
 *   props           served at GET /props (llama.cpp: { modalities: { vision } }); absent, /props answers 404
 *   imageTokens     what each image part counts in the usage report and the strict window (256 unless set, Gemma 3's);
 *                   the image's data URL itself is not counted as characters, as a server does not read it as text
 * A request with an image part to a stand-in that does not take pictures is refused as llama.cpp refuses one without its
 * projector (500, "image input is not supported").
 */
export const STANDIN_MODEL = 'qwen3.8-flash-next-iq3_xxs';

/** A scripted reply. text: streamed, then a whole end. tool / tools: tool calls. die: the text, then the connection is
 * destroyed in the middle of the reply. finishThenDie: the text and its finish reason, then the connection destroyed
 * (no [DONE]). unfinished: the text and the start of a tool call, then the stream closes cleanly
 * with no finish reason and no [DONE]. stall: the text, then nothing more. slow: a word every 100 ms for a minute.
 * status: that HTTP answer. Review of 4.5 (2026-11-11): rawTool: a whole reply with one tool call whose arguments are
 * exactly that text (valid JSON or not), ending with its finish reason ("tool_calls" unless set, "length" for a reply cut
 * at the server's limit). slowTool: one tool call whose arguments arrive a character every 100 ms, nothing else. */
export type StandInReply =
  | { text: string }
  | { tool: string; args: unknown; id?: string; text?: string }
  | { tools: Array<{ name: string; args: unknown; id?: string }> }
  | { rawTool: { name: string; arguments: string; finish?: string } }
  | { slowTool: { name: string; args: unknown } }
  | { die: string }
  | { finishThenDie: string }
  | { unfinished: { text?: string; tool?: { name: string; args: unknown } } }
  | { stall: string }
  | { slow: true }
  | { status: number; body: unknown };
export interface StandInRequest { body: any; lastUser: string; toolResult?: { content: string }; messages: any[] }

export interface StandIn { url: string; port: number; requests: Array<{ path: string; body?: any; auth?: string }>; aborted: number; queue: StandInReply[]; refused: Array<{ status: number; body: unknown }>; close(): Promise<void> }

const sse = (res: http.ServerResponse, obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ id: 'chatcmpl-standin', object: 'chat.completion.chunk', model: STANDIN_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });

/** What a strict server refuses, or undefined. */
function strictProblem(messages: any[], chars: number, window: number, perToken: number, hideWindow: boolean, hideCount = false): { status: number; body: unknown } | undefined {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === 'tool') {
      // a result must answer a call of the assistant message before its run of results
      let j = i - 1; while (j >= 0 && messages[j]?.role === 'tool') j--;
      const calls = messages[j]?.role === 'assistant' && Array.isArray(messages[j].tool_calls) ? messages[j].tool_calls.map((c: any) => c.id) : [];
      if (!calls.includes(m.tool_call_id)) return { status: 400, body: { error: { message: "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'.", type: 'invalid_request_error' } } };
    }
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    for (const c of m.tool_calls) { try { JSON.parse(c?.function?.arguments || '{}'); } catch { return { status: 400, body: { error: { message: 'Failed to parse tool call arguments as JSON.', type: 'invalid_request_error' } } }; } }
    const answered = new Set<string>(); for (let j = i + 1; j < messages.length && messages[j]?.role === 'tool'; j++) answered.add(messages[j].tool_call_id);
    const missing = m.tool_calls.map((c: any) => c.id).filter((id: string) => !answered.has(id));
    if (missing.length) return { status: 400, body: { error: { message: `An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: ${missing.join(', ')}`, type: 'invalid_request_error' } } };
  }
  const tokens = Math.ceil(chars / perToken);
  if (tokens > window) return { status: 400, body: { error: { code: 400, message: 'the request exceeds the available context size, try increasing it', type: 'exceed_context_size_error', ...(hideCount ? {} : { n_prompt_tokens: tokens }), ...(hideWindow ? {} : { n_ctx: window }) } } };
  return undefined;
}

export function startStandIn(opts: { port?: number; key?: string; models?: string[]; context?: number; reportContext?: boolean; strict?: boolean; window?: number; charsPerToken?: number; hideWindow?: boolean; hideCount?: boolean; reportUsage?: boolean; reply?: (req: StandInRequest) => StandInReply | undefined; inputModalities?: string[] | null; llamaModels?: { capabilities: string[] }; props?: unknown; imageTokens?: number } = {}): Promise<StandIn> {
  const requests: StandIn['requests'] = [], queue: StandInReply[] = [], refused: StandIn['refused'] = [];
  const state = { aborted: 0 };
  const perToken = opts.charsPerToken ?? 3, window = opts.window ?? opts.context ?? 524288;
  const inputs = opts.inputModalities === undefined ? ['text'] : opts.inputModalities, imageTokens = opts.imageTokens ?? 256;
  const vision = !!inputs?.includes('image') || !!opts.llamaModels?.capabilities.includes('multimodal') || (opts.props as { modalities?: { vision?: unknown } } | undefined)?.modalities?.vision === true;
  // a message as the server counts it: its image parts' data not read as text, each counted at imageTokens instead
  const images = (m: any) => (Array.isArray(m?.content) ? m.content.filter((p: any) => p?.type === 'image_url').length : 0);
  const counted = (m: any) => (Array.isArray(m?.content) ? JSON.stringify({ ...m, content: m.content.map((p: any) => (p?.type === 'image_url' ? { ...p, image_url: { url: '' } } : p)) }).length : JSON.stringify(m).length);
  const wordsOf = (c: unknown) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '');
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!, auth = req.headers.authorization;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body: any; try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      requests.push({ path, ...(body !== undefined ? { body } : {}), ...(auth ? { auth } : {}) });
      const json = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (path === '/health') return json(200, { status: 'ok', model: STANDIN_MODEL, loaded: true, service: 'strata', api_key: !!opts.key });
      if (opts.key && auth !== `Bearer ${opts.key}`) return json(401, { error: { message: 'API key required' } });
      if (req.method === 'GET' && path === '/v1/models') return json(200, { object: 'list', ...(opts.llamaModels ? { models: (opts.models ?? [STANDIN_MODEL]).map(id => ({ name: id, model: id, capabilities: opts.llamaModels!.capabilities })) } : {}), data: (opts.models ?? [STANDIN_MODEL]).map(id => ({ id, object: 'model', status: { value: 'loaded' }, ...(opts.reportContext === false ? {} : { meta: { n_ctx: opts.context ?? 524288 } }), architecture: { ...(inputs ? { input_modalities: inputs } : {}), output_modalities: ['text'] } })) });
      if (req.method === 'GET' && path === '/props' && opts.props !== undefined) return json(200, opts.props);
      if (req.method === 'GET' && path === '/v1/status') return json(200, { service: 'strata', model: STANDIN_MODEL, loaded: true, context: { native: opts.context ?? 524288 }, last_timings: { predicted_per_second: 80.46 }, vram: {}, machine: { gpu: { name: 'Stand-in GPU', used_mib: 26112, total_mib: 32624 } } });
      if (req.method !== 'POST' || path !== '/v1/chat/completions') return json(404, { error: { message: 'not found' } });
      const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
      // the size a server would count: each message as sent, and the tools
      const pictures = messages.reduce((n, m) => n + images(m), 0);
      const chars = messages.reduce((n, m) => n + counted(m), 0) + (Array.isArray(body?.tools) ? JSON.stringify(body.tools).length : 0) + pictures * imageTokens * perToken;
      if (pictures && !vision) { const refusal = { status: 500, body: { error: { code: 500, message: 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj', type: 'server_error' } } }; refused.push(refusal); return json(refusal.status, refusal.body); }
      if (opts.strict) { const problem = strictProblem(messages, chars, window, perToken, !!opts.hideWindow, !!opts.hideCount); if (problem) { refused.push(problem); return json(problem.status, problem.body); } }
      const lastUser = wordsOf([...messages].reverse().find(m => m.role === 'user')?.content ?? '');
      const afterUser = messages.slice(messages.lastIndexOf([...messages].reverse().find(m => m.role === 'user')) + 1);
      const toolResult = [...afterUser].reverse().find((m: any) => m.role === 'tool');
      const scripted = opts.reply?.({ body, lastUser, toolResult, messages }) ?? queue.shift();
      if (scripted && 'status' in scripted) return json(scripted.status, scripted.body);
      if (!scripted && /\bfail\b/.test(lastUser)) return json(500, { error: { message: 'stand-in failure' } });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let closed = false;
      res.on('close', () => { if (!res.writableFinished) { closed = true; state.aborted++; } });
      // reportUsage false: no usage report at all (left out of the JSON), as a server that sends none
      const usage = () => { if (opts.reportUsage === false) return undefined; const prompt = Math.ceil(chars / perToken); return { prompt_tokens: prompt, completion_tokens: 12, total_tokens: prompt + 12 }; };
      const end = () => { sse(res, { ...chunk({}, 'stop'), usage: usage() }); res.write('data: [DONE]\n\n'); res.end(); };
      const words = (text: string, done: () => void) => { const parts = text.match(/\S+\s*/g) ?? []; let i = 0; const next = () => { if (closed) return; if (i >= parts.length) return done(); sse(res, chunk({ content: parts[i++] })); setTimeout(next, 5); }; next(); };
      const toolCalls = (calls: Array<{ name: string; args: unknown; id?: string }>) => {
        calls.forEach((c, index) => {
          sse(res, chunk({ role: 'assistant', content: null, tool_calls: [{ index, id: c.id ?? `call_${c.name}${calls.length > 1 ? `_${index}` : ''}`, type: 'function', function: { name: c.name, arguments: '' } }] }));
          const s = JSON.stringify(c.args); sse(res, chunk({ tool_calls: [{ index, function: { arguments: s.slice(0, 10) } }] })); sse(res, chunk({ tool_calls: [{ index, function: { arguments: s.slice(10) } }] }));
        });
        sse(res, { ...chunk({}, 'tool_calls'), usage: usage() }); res.write('data: [DONE]\n\n'); res.end();
      };
      const toolCall = (name: string, args: unknown) => toolCalls([{ name, args }]);
      if (scripted) {
        if ('text' in scripted && !('tool' in scripted)) return words(scripted.text, end);
        if ('tool' in scripted) return scripted.text ? words(scripted.text, () => toolCalls([{ name: scripted.tool, args: scripted.args, ...(scripted.id ? { id: scripted.id } : {}) }])) : toolCalls([{ name: scripted.tool, args: scripted.args, ...(scripted.id ? { id: scripted.id } : {}) }]);
        if ('tools' in scripted) return toolCalls(scripted.tools);
        if ('rawTool' in scripted) {
          const t = scripted.rawTool;
          sse(res, chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${t.name}`, type: 'function', function: { name: t.name, arguments: t.arguments } }] }));
          sse(res, { ...chunk({}, t.finish ?? 'tool_calls'), usage: usage() }); res.write('data: [DONE]\n\n'); return res.end();
        }
        if ('slowTool' in scripted) {
          const t = scripted.slowTool, s = JSON.stringify(t.args); let k = 0;
          sse(res, chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${t.name}`, type: 'function', function: { name: t.name, arguments: '' } }] }));
          const tick = () => { if (closed) return; if (k >= s.length) { sse(res, { ...chunk({}, 'tool_calls'), usage: usage() }); res.write('data: [DONE]\n\n'); return res.end(); } sse(res, chunk({ tool_calls: [{ index: 0, function: { arguments: s[k++] } }] })); setTimeout(tick, 100); };
          return tick();
        }
        if ('die' in scripted) return words(scripted.die, () => { if (!closed) req.socket.destroy(); });
        // the whole reply and its finish reason, then the connection destroyed instead of [DONE] and a clean end
        if ('finishThenDie' in scripted) return words(scripted.finishThenDie, () => { if (closed) return; sse(res, { ...chunk({}, 'stop'), usage: usage() }); setTimeout(() => req.socket.destroy(), 20); });
        if ('unfinished' in scripted) {
          return words(scripted.unfinished.text ?? '', () => {
            const t = scripted.unfinished.tool;
            if (t) { const s = JSON.stringify(t.args); sse(res, chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${t.name}`, type: 'function', function: { name: t.name, arguments: s.slice(0, Math.floor(s.length / 2)) } }] })); }
            res.end();
          });
        }
        if ('stall' in scripted) return words(scripted.stall, () => undefined);
        if ('slow' in scripted) { let n = 0; const tick = () => { if (closed) return; if (n++ > 600) return end(); sse(res, chunk({ content: `word${n} ` })); setTimeout(tick, 100); }; return tick(); }
      }
      const read = /\bread\s+(\S+)/.exec(lastUser), write = /^write\s+(\S+)/m.exec(lastUser);
      const vault = /\bvault\s+(.+)$/.exec(lastUser), offered = Array.isArray(body?.tools) && body.tools.some((t: any) => t?.function?.name === 'vault_search');
      if (vault && !offered) return words('I have no vault tool.', end);
      if (vault && !toolResult) return toolCall('vault_search', { query: vault[1]!.trim() });
      if (vault && toolResult) { let found = 'nothing'; try { const r = JSON.parse(String(toolResult.content)); found = r.results?.length ? r.results.map((x: any) => `${x.path}: ${x.snippet}`).join(' | ') : 'nothing'; } catch { found = String(toolResult.content).slice(0, 200); } return words(`The vault says: ${found}`, end); }
      if (/\bslow\b/.test(lastUser)) { let n = 0; const tick = () => { if (closed) return; if (n++ > 600) return end(); sse(res, chunk({ content: `word${n} ` })); setTimeout(tick, 100); }; return tick(); }
      if (read && !toolResult) return toolCall('read_file', { path: read[1] });
      if (read && toolResult) return words(`I read it: ${String(toolResult.content).split('\n')[0]!.replace(/^\d+\t/, '')}`, end);
      if (write && !toolResult) return toolCall('write_file', { path: write[1], content: 'hello from the stand-in\n' });
      if (write && toolResult) return words(String(toolResult.content).includes('declined') ? 'Not written: you declined.' : 'Written.', end);
      if (!Array.isArray(body?.tools)) return words('{"standing": "The stand-in model read the project.", "waiting": [], "next": []}', end);
      return words('Hello from the stand-in model.', end);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}`, port, requests, queue, refused, get aborted() { return state.aborted; }, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

// `tsx server/__tests__/local-standin.ts <port>`: run it on its own for QA (qa/fake-model-server.mjs).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || [4871, 4872, 4873, 4875, 4876, 4877, 4878, 8080, 8081, 8095, 18500].includes(port)) { console.error('Give a free port that is not one of the app\'s or Strata\'s.'); process.exit(2); }
  void startStandIn({ port }).then(s => console.log(`stand-in model server on ${s.url} (pid ${process.pid})`));
}
