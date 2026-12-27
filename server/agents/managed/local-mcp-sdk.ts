// Load the client and its validators only for turns that need an MCP connection.
import type { ChildProcess } from 'node:child_process';
export { Client } from '@modelcontextprotocol/sdk/client/index.js';
export { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
export { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** A stdio transport on a launcher Lattice Aspect already put in a job (the SDK's own spawns the server itself, outside one).
 * A server that sends more than MAX_LINE_BYTES without a line break is closed (review note 8): the SDK's buffer would
 * otherwise grow with it for as long as the turn runs. */
export class JobStdioTransport implements Transport {
  onclose?: () => void; onerror?: (error: Error) => void; onmessage?: (message: JSONRPCMessage) => void;
  problem?: string;
  // start() keeps the limit above. The SDK's own smaller one (10 MB in 1.32) throws inside the data event, where nothing
  // catches it: the whole service would end with the turn.
  private readonly buffer = new ReadBuffer({ maxBufferSize: Infinity });
  private pending = 0;
  private closed = false;
  constructor(private readonly child: ChildProcess, private readonly kill: () => void) {}
  async start(): Promise<void> {
    this.child.stdout!.on('data', (chunk: Buffer) => {
      if (this.problem) return;
      const nl = chunk.lastIndexOf(10);
      this.pending = nl < 0 ? this.pending + chunk.length : chunk.length - nl - 1;
      if (this.pending > MAX_LINE_BYTES) {
        this.problem = `It sent more than ${MAX_LINE_BYTES / 1024 / 1024} MB without a line break (Lattice Aspect's own limit for one message), so Lattice Aspect closed it.`;
        this.buffer.clear();
        try { this.child.stdout!.destroy(); } catch { /* closed */ }
        this.kill();
        this.onerror?.(new Error(this.problem));
        this.ended();
        return;
      }
      this.buffer.append(chunk);
      for (;;) {
        let m: JSONRPCMessage | null;
        try { m = this.buffer.readMessage(); } catch (error) { this.onerror?.(error as Error); continue; }
        if (!m) break;
        this.onmessage?.(m);
      }
    });
    this.child.once('close', () => { this.buffer.clear(); this.ended(); });
    this.child.stdin!.on('error', (error) => this.onerror?.(error));
  }
  private ended() { if (this.closed) return; this.closed = true; this.onclose?.(); }
  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.problem || !this.child.stdin || this.child.stdin.destroyed) { reject(new Error(this.problem ?? 'The server is not running.')); return; }
      this.child.stdin.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
    });
  }
  async close(): Promise<void> { try { this.child.stdin?.end(); } catch { /* already closed */ } }
}
