import { JsonRpcProcess, type RpcOwnership } from './json-rpc.js';
import { pinRuntimeBinary, type RuntimePin } from './binary-identity.js';
import type { ResolvedBinary } from '../../providers/common.js';
import type { OwnedProcessIdentity, RuntimeTree } from '../../../shared/unified.js';
import type { RuntimeStart } from './contract.js';
import { coded } from '../../lib/http.js';

/** One existing transport, deferred until the selected executable chain has been inspected.
 * Cancellation before that inspection completes cannot create a process later. */
export class PinnedRpc {
  onMessage?: (message: any) => void;
  onClose?: (error: Error) => void;
  readonly exited: Promise<void>;
  private readonly ready: Promise<JsonRpcProcess>;
  private rpc?: JsonRpcProcess;
  private pin?: RuntimePin;
  private closing = false;
  constructor(binary: ResolvedBinary, cwd: string, env: NodeJS.ProcessEnv, readonly generation: string, actionId?: string, private readonly launch?: { args?: string[]; prepare?(): Promise<string[]>; beforeStart(): void; expectedSha256?: string }, ownership?: RpcOwnership) {
    this.ready = pinRuntimeBinary(binary, launch?.expectedSha256).then(async pin => {
      this.pin = pin;
      // A profile may need a read-only discovery before it knows its launch overrides; nothing is spawned for this action until then.
      const args = launch?.prepare ? await launch.prepare() : launch?.args;
      if (this.closing) throw coded('Cancelled before the runtime process was started.', 'NOT_SUBMITTED');
      pin();
      launch?.beforeStart();
      const rpc = this.rpc = new JsonRpcProcess(binary, cwd, args, env, generation, actionId, ownership);
      rpc.onMessage = message => this.onMessage?.(message); rpc.onClose = error => this.onClose?.(error);
      // Before any request: this generation's own job, so every helper it starts can be named exactly later.
      await rpc.own();
      return rpc;
    });
    this.exited = this.ready.then(rpc => rpc.exited, () => undefined);
    void this.ready.catch(error => this.onClose?.(error));
  }
  async verify() { await this.ready; await this.pin!.verify(); this.launch?.beforeStart(); if (this.closing) throw coded('Runtime is closing; no input was submitted.', 'NOT_SUBMITTED'); }
  async identify(record?: (identity: OwnedProcessIdentity, start?: RuntimeStart) => void) { return (await this.ready).identify((identity, start) => { if (!this.closing) record?.(identity, start); }); }
  async request(method: string, params: unknown, timeoutMs?: number, beforeWrite?: () => void, accept?: (value: any) => void) {
    return (await this.ready).request(method, params, timeoutMs, () => { if (this.closing) throw coded('Runtime is closing; no request was sent.', 'NOT_SUBMITTED'); this.pin!(); beforeWrite?.(); }, accept);
  }
  async write(message: object, beforeWrite?: () => void) { return (await this.ready).write(message, () => { if (this.closing) throw coded('Runtime is closing; no response was sent.', 'NOT_SUBMITTED'); this.pin!(); beforeWrite?.(); }); }
  async close() { this.closing = true; const rpc = await this.ready.catch(() => undefined); await rpc?.close(); }
  async endOwned() { this.closing = true; return (await this.ready).endOwned(); }
  cleanupCause() { return this.rpc?.cleanupCause() ?? 'cooperative' as const; }
  tree(): RuntimeTree | undefined { return this.rpc?.tree(); }
  async endMember(member: { pid: number; createdAt: string; executable: string }, helperOnly: boolean) { return (await this.ready).endMember(member, helperOnly); }
}
