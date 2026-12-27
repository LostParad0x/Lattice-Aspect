/** An event method's refusal as a JSON-RPC error (server.ts answers it with its code and reason). Its own module so the
 * message events (event-service.ts) and the issue events (issue-events.ts) share it with no import between them. */
export class EventRpcError extends Error {
  constructor(readonly code: number, readonly reason: string) { super(reason); }
}
