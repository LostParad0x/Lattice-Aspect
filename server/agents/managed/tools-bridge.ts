import { randomUUID } from 'node:crypto';

/**
 * The tool bridge's process (turn-tools.ts): a stdio MCP server a runtime without a channel of its own (Grok, Local ·
 * Hermes, Gemini in Standard Local) starts for its session. It has exactly two capabilities: list the tools of the turn
 * that is running, and run one of them, each by asking the running service on its local listener with its secret
 * (turn-tool-routes.ts). It reads nothing else, writes nothing to disk, keeps no state between requests, and prints the
 * secret nowhere. The list is asked again at every tools/list, so it follows the turn; between turns it is empty.
 *
 * It ends when its stdin closes, and since the review of 2026-11-10 also by itself (Hermes' gateway may keep the servers
 * it starts): once the service has refused its secret (that secret's turn ended, or the service restarted: it is never
 * accepted again), when the process that started it is gone, or when nothing has asked it for IDLE_MS and no turn of its
 * session is running.
 */
export const TURN_TOOLS_URL_ENV = 'AGENTIC_OS_TURN_TOOLS_URL';
export const TURN_TOOLS_TOKEN_ENV = 'AGENTIC_OS_TURN_TOOLS_TOKEN';
/** A shorter idle wait for a test; never a longer one than IDLE_MS. */
export const TURN_TOOLS_IDLE_ENV = 'AGENTIC_OS_TURN_TOOLS_IDLE_MS';
/** How long the bridge waits with no request before it asks whether a turn of its session is still running. */
export const IDLE_MS = 10 * 60_000;
const URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const FETCH_MS = 20_000;
const HEADER = 'x-agentic-os-turn-tools';

/** The service's address and the session's secret, or undefined when either is missing or not of its form. */
export function bridgeSettings(env: NodeJS.ProcessEnv): { url: string; token: string } | undefined {
  const url = env[TURN_TOOLS_URL_ENV] ?? '', token = env[TURN_TOOLS_TOKEN_ENV] ?? '';
  if (!URL_RE.test(url) || Number(url.slice(url.lastIndexOf(':') + 1)) > 65535 || !TOKEN_RE.test(token)) return undefined;
  return { url, token };
}

/** The idle wait: IDLE_MS, or a shorter one given in TURN_TOOLS_IDLE_ENV (at least 200 ms). */
export function idleLimit(env: NodeJS.ProcessEnv): number {
  const n = Number(env[TURN_TOOLS_IDLE_ENV]);
  return Number.isInteger(n) && n >= 200 && n < IDLE_MS ? n : IDLE_MS;
}

/** Whether a process is still there. A parent the bridge cannot name is never a reason to end. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** What the service says of the bridge's session now: a turn with tools is running, none is, it refused the secret, or
 * it could not be reached. */
export type TurnState = 'running' | 'between' | 'refused' | 'unreachable';

/**
 * Why the bridge should end now, or undefined to keep it (one look of its lifetime check): the process that started it is
 * gone; or nothing has asked it for idleMs and the service says no turn of its session is running (or refuses its secret,
 * or cannot be reached). The service is asked only once the bridge has been idle that long.
 */
export async function endReason(input: { parentAlive: boolean; idleFor: number; idleMs: number; turn: () => Promise<TurnState> }): Promise<string | undefined> {
  if (!input.parentAlive) return 'the process that started it is gone';
  if (input.idleFor < input.idleMs) return undefined;
  const state = await input.turn();
  return state === 'running' ? undefined : `idle, and ${state === 'between' ? 'no turn of its conversation is running' : state === 'refused' ? 'Lattice Aspect no longer accepts it' : 'Lattice Aspect could not be reached'}`;
}

interface ListedTool { name: string; description?: string; inputSchema: { type: 'object'; [key: string]: unknown } }

export async function serveToolBridge(settings: { url: string; token: string }, opts: { idleMs?: number; parentPid?: number } = {}): Promise<void> {
  const [{ Server }, { StdioServerTransport }, { CallToolRequestSchema, ListToolsRequestSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const idleMs = opts.idleMs ?? IDLE_MS, parentPid = opts.parentPid ?? process.ppid;
  let last = Date.now(), ending = false, looking = false;
  const send = (route: string, payload?: unknown): Promise<Response> => fetch(`${settings.url}${route}`, {
    method: payload === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(FETCH_MS),
    headers: { [HEADER]: settings.token, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const ask = async (route: string, payload?: unknown): Promise<unknown> => {
    last = Date.now();
    let res: Response;
    try { res = await send(route, payload); } catch (error) {
      throw new Error((error as Error).name === 'TimeoutError' ? 'Lattice Aspect did not answer within 20 seconds.' : 'Lattice Aspect could not be reached.');
    }
    // a refused secret is never accepted again: the answer goes out first, then the bridge ends
    if (res.status === 404) { endSoon('Lattice Aspect no longer accepts it'); throw new Error('Lattice Aspect did not accept this tool bridge (its turn has ended, the conversation is gone or the service restarted).'); }
    if (!res.ok) throw new Error(`Lattice Aspect refused the request (HTTP ${res.status}).`);
    return res.json() as Promise<unknown>;
  };
  const turn = async (): Promise<TurnState> => {
    let res: Response;
    try { res = await send('/api/turn-tools'); } catch { return 'unreachable'; }
    if (res.status === 404) return 'refused';
    if (!res.ok) return 'unreachable';
    const listed = await res.json().catch(() => undefined) as { tools?: unknown } | undefined;
    return Array.isArray(listed?.tools) && listed.tools.length ? 'running' : 'between';
  };

  const server = new Server({ name: 'agentic_os_tools', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const listed = await ask('/api/turn-tools') as { tools?: unknown };
    const tools: ListedTool[] = [];
    for (const t of Array.isArray(listed?.tools) ? listed.tools.slice(0, 64) : []) {
      const { name, description, inputSchema } = (t ?? {}) as { name?: unknown; description?: unknown; inputSchema?: unknown };
      if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) continue;
      const schema = inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema) ? inputSchema as Record<string, unknown> : {};
      tools.push({ name, ...(typeof description === 'string' ? { description: description.slice(0, 4000) } : {}), inputSchema: { ...schema, type: 'object' } });
    }
    return { tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const answer = await ask('/api/turn-tools/call', { name: request.params.name, input: request.params.arguments ?? {}, callId: randomUUID() }) as { text?: unknown; success?: unknown; images?: unknown };
      // pictures the tool returned (2026-11-23): MCP image items, at most four, each a PNG, JPEG or WebP the service read
      const images = (Array.isArray(answer?.images) ? answer.images.slice(0, 4) : []).flatMap((i) => {
        const { data, mimeType } = (i ?? {}) as { data?: unknown; mimeType?: unknown };
        return typeof data === 'string' && /^image\/(png|jpeg|webp)$/.test(String(mimeType)) ? [{ type: 'image' as const, data, mimeType: String(mimeType) }] : [];
      });
      return { content: [{ type: 'text' as const, text: typeof answer?.text === 'string' ? answer.text : '' }, ...images], isError: answer?.success !== true };
    } catch (error) {
      return { content: [{ type: 'text' as const, text: (error as Error).message }], isError: true };
    }
  });
  const transport = new StdioServerTransport();
  const end = (why?: string) => {
    if (ending) return;
    ending = true; clearInterval(timer);
    if (why) process.stderr.write(`The Lattice Aspect tool bridge ended: ${why}.\n`);
    void server.close().catch(() => undefined).finally(() => process.exit(0));
  };
  // after the answer that is being sent has left (writes to stdout go out in order)
  function endSoon(why: string) { setTimeout(() => process.stdout.write('', () => end(why)), 50); }
  const look = async () => {
    if (looking || ending) return;
    looking = true;
    try {
      const why = await endReason({ parentAlive: processAlive(parentPid), idleFor: Date.now() - last, idleMs, turn });
      if (why) end(why);
      else if (Date.now() - last >= idleMs) last = Date.now(); // a turn is running: another full wait before asking again
    } catch { /* the next look decides */ } finally { looking = false; }
  };
  const timer = setInterval(() => void look(), Math.min(60_000, Math.max(100, Math.floor(idleMs / 4))));
  timer.unref();
  process.stdin.once('end', () => end());
  process.stdin.once('close', () => end());
  await server.connect(transport);
}

if (process.argv[2] === '--turn-tools') {
  const settings = bridgeSettings(process.env), idleMs = idleLimit(process.env);
  // the secret leaves the environment at once: nothing this process starts or prints can carry it
  delete process.env[TURN_TOOLS_TOKEN_ENV];
  if (!settings) { process.stderr.write('The Lattice Aspect tool bridge was started without its settings.\n'); process.exit(2); }
  void serveToolBridge(settings, { idleMs, parentPid: process.ppid }).catch(() => { process.stderr.write('The Lattice Aspect tool bridge could not start.\n'); process.exit(1); });
}
