import crypto from 'node:crypto';
import type net from 'node:net';
import type { LatticeDbClient } from '../db/lattice-client.js';
import type { HostOperationProbeResult, ReconciliationReport } from '../db/outbox.js';
import type { ProviderToolPicture } from '../providers/v3/contract.js';
import { connectAndProvePipeClient } from './host-descriptor.js';
import {
  deleteToolReceipt,
  listToolReceipts,
  writeToolReceipt,
} from './tool-receipts.js';
import {
  RUNTIME_HOST_PROTOCOL_VERSION,
  type AcquireSessionInput,
  type CancelSessionTurnInput,
  type CancelSessionTurnResponse,
  type ClaimChallengeResponse,
  type ClaimControllerResponse,
  type ClearQuarantinedScopeInput,
  type ClearQuarantinedScopeResponse,
  type CloseSessionInput,
  type CloseSessionResponse,
  type DetachForRestartResponse,
  type DispatchSessionTurnInput,
  type FinalizeReattachedToolsResponse,
  type HelloResponse,
  type HostToolCallFrameData,
  type ClaudeWriterResponse,
  type ListSessionsResponse,
  type OpenSessionInput,
  type QueryOperationResponse,
  type RenameSessionInput,
  type RenameSessionResponse,
  type RespondControlInput,
  type RespondControlResponse,
  type RespondHostToolInput,
  type RespondHostToolResponse,
  type RespondSessionCallbackInput,
  type RespondSessionCallbackResponse,
  type RuntimeHostEventFrame,
  type RuntimeHostResponse,
  type RuntimeHostSessionCallbackFrame,
  type RuntimeHostStatusSnapshot,
  type RuntimeHostToolCallFrame,
  type RuntimeJournalEvent,
  type RuntimeOperationMeta,
  type SessionCallbackFrameData,
  type SessionRpcSnapshot,
  type StopTurnResponse,
  type SubmitTurnInput,
  type SubscribeResponse,
} from './protocol.js';
import { attachFramedSocket, connectLocalIpc, type FramedSocketWriter } from './transport.js';

export type HostToolCallbackHandler = (
  call: HostToolCallFrameData,
) => Promise<{ readonly success: boolean; readonly text: string; readonly pictures?: readonly ProviderToolPicture[] }>;

export type SessionCallbackHandler = (
  frame: SessionCallbackFrameData,
) => Promise<{ readonly ok: boolean; readonly value?: unknown; readonly error?: string }>;

export interface RuntimeHostClientOptions {
  readonly endpoint: string;
  readonly authToken: string;
  readonly clientId?: string;
  readonly requestTimeoutMs?: number;
  /** Only the ACP open handshake. Cancellation, pings and other providers keep the regular deadline. */
  readonly acpSetupTimeoutMs?: number;
  /** Optional owner-only directory where completed host-tool results are persisted until ACKed. */
  readonly toolReceiptDir?: string;
  readonly controllerIdentity?: {
    readonly pid: number;
    readonly createdAt?: string;
    readonly executable?: string;
  };
  readonly onDisconnect?: (info?: { readonly intentional: boolean }) => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Authenticated local-IPC client for `lattice-runtime-host`.
 * Supports clean disconnect/reconnect without disturbing running provider turns, typed session RPCs,
 * turn-scoped `host_tool_call` callbacks, and durable SQLite outbox reconciliation.
 */
export class RuntimeHostClient {
  private readonly options: RuntimeHostClientOptions;
  private readonly clientId: string;
  private socket: net.Socket | undefined;
  private writer: FramedSocketWriter | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly eventListeners = new Map<string, Set<(evt: RuntimeJournalEvent) => void>>();
  private readonly hostToolHandlers = new Map<string, HostToolCallbackHandler>();
  private readonly sessionCallbackHandlers = new Map<string, SessionCallbackHandler>();
  private readonly inFlightHostTools = new Set<Promise<void>>();
  private _hostPid: number | undefined;

  constructor(options: RuntimeHostClientOptions) {
    this.options = options;
    this.clientId = options.clientId ?? `client-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  }

  get connected(): boolean {
    return !!this.socket && !this.socket.destroyed;
  }

  get hostPid(): number | undefined {
    return this._hostPid;
  }

  async connect(options?: { readonly deferControllerClaim?: boolean }): Promise<HelloResponse> {
    if (this.connected && this._hostPid !== undefined) {
      return { authenticated: true, hostPid: this._hostPid, protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION };
    }
    const socket = await connectLocalIpc(this.options.endpoint, this.options.requestTimeoutMs ?? 5000);
    this.socket = socket;
    this.writer = attachFramedSocket(socket, {
      onFrame: (raw) => {
        if (this.socket !== socket) return;
        this.handleIncomingFrame(raw);
      },
      onClose: () => this.onSocketClosed(socket, false, false),
    });
    const defer = Boolean(options?.deferControllerClaim);
    const res = await this.request<HelloResponse>('hello', {
      authToken: this.options.authToken,
      clientId: this.clientId,
      ...(defer ? { deferControllerClaim: true } : {}),
      ...(!defer && this.options.controllerIdentity?.pid ? { controllerPid: this.options.controllerIdentity.pid } : {}),
      ...(!defer && this.options.controllerIdentity?.createdAt ? { controllerCreatedAt: this.options.controllerIdentity.createdAt } : {}),
      ...(!defer && this.options.controllerIdentity?.executable ? { controllerExecutable: this.options.controllerIdentity.executable } : {}),
    });
    this._hostPid = typeof res?.hostPid === 'number' ? res.hostPid : undefined;
    return res;
  }

  claimChallenge(): Promise<ClaimChallengeResponse> {
    return this.request<ClaimChallengeResponse>('claimChallenge');
  }

  async claimController(
    identity?: { readonly pid?: number; readonly createdAt?: string; readonly executable?: string },
    options?: { readonly challengeNonce?: string; readonly skipChallenge?: boolean },
  ): Promise<ClaimControllerResponse> {
    const id = identity ?? this.options.controllerIdentity;
    let challengeNonce = options?.challengeNonce;
    if (!options?.skipChallenge && !challengeNonce) {
      const challenge = await this.claimChallenge();
      if (challenge.required && challenge.verifyPipe && challenge.challengeNonce) {
        await connectAndProvePipeClient(challenge.verifyPipe, challenge.challengeNonce, this.options.requestTimeoutMs ?? 4_000);
        challengeNonce = challenge.challengeNonce;
      }
    }
    return this.request<ClaimControllerResponse>('claimController', {
      ...(id?.pid ? { controllerPid: id.pid } : {}),
      ...(id?.createdAt ? { controllerCreatedAt: id.createdAt } : {}),
      ...(id?.executable ? { controllerExecutable: id.executable } : {}),
      ...(challengeNonce ? { challengeNonce } : {}),
    });
  }

  /** Waits up to `timeoutMs` for already-running host-tool handlers to send their `respondHostTool` reply before detaching. */
  async drainInFlightHostTools(timeoutMs = 2_000): Promise<void> {
    if (this.inFlightHostTools.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlightHostTools]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  disconnect(): void {
    const sock = this.socket;
    this.socket = undefined;
    this.writer = undefined;
    if (sock && !sock.destroyed) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    this.onSocketClosed(undefined, Boolean(sock), true);
  }

  async reconnect(): Promise<void> {
    this.disconnect();
    await this.connect();
  }

  /** Registers a turn-scoped handler for bidirectional `host_tool_call` callbacks from in-host drivers. */
  registerHostToolHandler(operationId: string, handler: HostToolCallbackHandler): () => void {
    this.hostToolHandlers.set(operationId, handler);
    return () => {
      if (this.hostToolHandlers.get(operationId) === handler) {
        this.hostToolHandlers.delete(operationId);
      }
    };
  }

  /** Registers a session-scoped handler for bidirectional `session_callback` callbacks from in-host drivers. */
  registerSessionCallbackHandler(sessionId: string, handler: SessionCallbackHandler): () => void {
    this.sessionCallbackHandlers.set(sessionId, handler);
    return () => {
      if (this.sessionCallbackHandlers.get(sessionId) === handler) {
        this.sessionCallbackHandlers.delete(sessionId);
      }
    };
  }

  private onSocketClosed(closedSocket?: net.Socket, forceHadSocket = false, intentional = false): void {
    // Ignore delayed 'close' events from a superseded socket after reconnect().
    if (closedSocket && this.socket !== closedSocket) return;
    const hadSocket = forceHadSocket || !!this.socket || !!this.writer;
    const err = Object.assign(new Error('Disconnected from lattice-runtime-host.'), { code: 'DISCONNECTED' });
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.socket = undefined;
    this.writer = undefined;
    if (hadSocket) {
      this.options.onDisconnect?.({ intentional });
    }
  }

  private handleIncomingFrame(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Record<string, unknown>;
    if (obj.event === 'operation_event' && obj.data) {
      const evt = (raw as RuntimeHostEventFrame).data;
      const listeners = this.eventListeners.get(evt.operationId);
      if (listeners) {
        for (const fn of [...listeners]) fn(evt);
      }
      return;
    }
    if (obj.event === 'host_tool_call' && obj.data) {
      const call = (raw as RuntimeHostToolCallFrame).data;
      const task = this.handleIncomingHostToolCall(call).finally(() => {
        this.inFlightHostTools.delete(task);
      });
      this.inFlightHostTools.add(task);
      return;
    }
    if (obj.event === 'session_callback' && obj.data) {
      const frame = (raw as RuntimeHostSessionCallbackFrame).data;
      void this.handleIncomingSessionCallback(frame);
      return;
    }
    if (typeof obj.id === 'number' && typeof obj.ok === 'boolean') {
      const resp = raw as RuntimeHostResponse;
      const pending = this.pending.get(resp.id);
      if (!pending) return;
      this.pending.delete(resp.id);
      clearTimeout(pending.timer);
      if (!resp.ok) {
        pending.reject(Object.assign(
          new Error(resp.error?.message ?? 'Runtime-host error'),
          {
            code: resp.error?.code ?? 'HOST_ERROR',
            ...(resp.error?.noRuntimeEffects !== undefined ? { noRuntimeEffects: resp.error.noRuntimeEffects } : {}),
          },
        ));
      } else {
        pending.resolve(resp.value);
      }
    }
  }

  private async handleIncomingHostToolCall(call: HostToolCallFrameData): Promise<void> {
    const handler = this.hostToolHandlers.get(call.operationId);
    let payload: RespondHostToolInput;
    if (!handler) {
      payload = {
        callId: call.callId,
        operationId: call.operationId,
        sessionId: call.sessionId,
        success: false,
        text: `No turn-scoped host tool handler registered for operation '${call.operationId}'.`,
      };
    } else {
      try {
        const res = await handler(call);
        payload = {
          callId: call.callId,
          operationId: call.operationId,
          sessionId: call.sessionId,
          success: res.success,
          text: res.text,
          ...(res.pictures ? { pictures: res.pictures } : {}),
        };
      } catch (err) {
        payload = {
          callId: call.callId,
          operationId: call.operationId,
          sessionId: call.sessionId,
          success: false,
          text: err instanceof Error ? err.message : String(err),
        };
      }
    }
    const receiptDir = this.options.toolReceiptDir;
    if (receiptDir) {
      try {
        writeToolReceipt(receiptDir, payload);
      } catch {
        // Best-effort persistence: still attempt live delivery.
      }
    }
    try {
      await this.respondHostTool(payload);
      if (receiptDir) {
        deleteToolReceipt(receiptDir, payload.operationId, payload.callId);
      }
    } catch {
      // Leave receipt on disk so a reattached controller replays it instead of reporting failure.
    }
  }

  private async handleIncomingSessionCallback(frame: SessionCallbackFrameData): Promise<void> {
    const handler = this.sessionCallbackHandlers.get(frame.sessionId);
    if (!handler) {
      await this.respondSessionCallback({
        callbackId: frame.callbackId,
        sessionId: frame.sessionId,
        ok: false,
        error: `No session callback handler registered for session '${frame.sessionId}'.`,
      }).catch(() => undefined);
      return;
    }
    try {
      const res = await handler(frame);
      await this.respondSessionCallback({
        callbackId: frame.callbackId,
        sessionId: frame.sessionId,
        ok: res.ok,
        ...(res.value !== undefined ? { value: res.value } : {}),
        ...(res.error ? { error: res.error } : {}),
      }).catch(() => undefined);
    } catch (err) {
      await this.respondSessionCallback({
        callbackId: frame.callbackId,
        sessionId: frame.sessionId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined);
    }
  }

  /**
   * Replays persisted completed host-tool receipts over IPC so tools that finished before a restart
   * (with a lost ACK) deliver their real result instead of failing on reattach.
   */
  async replayToolReceipts(operationId?: string): Promise<number> {
    const receiptDir = this.options.toolReceiptDir;
    if (!receiptDir) return 0;
    const receipts = listToolReceipts(receiptDir, operationId);
    let replayed = 0;
    for (const r of receipts) {
      try {
        await this.respondHostTool({
          callId: r.callId,
          operationId: r.operationId,
          sessionId: r.sessionId,
          success: r.success,
          text: r.text,
          ...(r.pictures ? { pictures: r.pictures } : {}),
        });
        deleteToolReceipt(receiptDir, r.operationId, r.callId);
        replayed += 1;
      } catch (err) {
        const code = (err as Error & { code?: string }).code;
        if (code === 'OPERATION_NOT_ACTIVE' || code === 'HOST_TOOL_CALL_NOT_FOUND') {
          // Turn or call already settled on host; safe to remove stale receipt.
          deleteToolReceipt(receiptDir, r.operationId, r.callId);
        }
      }
    }
    return replayed;
  }

  private request<T>(op: string, payload: Record<string, unknown> = {}, timeoutMs = this.options.requestTimeoutMs ?? 10_000): Promise<T> {
    if (!this.writer || this.writer.destroyed) {
      return Promise.reject(Object.assign(new Error('RuntimeHostClient is not connected.'), { code: 'NOT_CONNECTED' }));
    }
    const id = this.nextId;
    this.nextId = id >= 2_147_483_647 ? 1 : id + 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`Runtime-host request '${op}' timed out after ${timeoutMs}ms.`), { code: 'TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      const ok = this.writer!.writeFrame({
        protocolVersion: RUNTIME_HOST_PROTOCOL_VERSION,
        id,
        op,
        ...payload,
      });
      if (!ok) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(Object.assign(new Error(`Failed to write runtime-host request '${op}'.`), { code: 'WRITE_FAILED' }));
      }
    });
  }

  ping(): Promise<{ pong: true; hostPid: number; activeOperations: number; buildId?: string }> {
    return this.request('ping');
  }

  getStatus(): Promise<RuntimeHostStatusSnapshot> {
    return this.request('getStatus');
  }

  submitTurn(input: SubmitTurnInput): Promise<RuntimeOperationMeta> {
    return this.request('submitTurn', input as unknown as Record<string, unknown>);
  }

  sendInput(operationId: string, data: string, endStdin?: boolean): Promise<{ readonly written: boolean }> {
    return this.request('sendInput', {
      operationId,
      data,
      ...(endStdin !== undefined ? { endStdin } : {}),
    });
  }

  queryOperation(operationId: string, includeEventsAfterSeq?: number): Promise<QueryOperationResponse> {
    return this.request('queryOperation', {
      operationId,
      ...(includeEventsAfterSeq !== undefined ? { includeEventsAfterSeq } : {}),
    });
  }

  async subscribe(
    operationId: string,
    onEvent: (evt: RuntimeJournalEvent) => void,
    afterSeq = 0,
  ): Promise<SubscribeResponse & { unsubscribe: () => void }> {
    let set = this.eventListeners.get(operationId);
    if (!set) {
      set = new Set();
      this.eventListeners.set(operationId, set);
    }
    set.add(onEvent);
    const res = await this.request<SubscribeResponse>('subscribe', {
      operationId,
      afterSeq,
    });
    return {
      ...res,
      unsubscribe: () => {
        const s = this.eventListeners.get(operationId);
        s?.delete(onEvent);
        if (s && s.size === 0) this.eventListeners.delete(operationId);
      },
    };
  }

  stopTurn(operationId: string, reason?: string): Promise<StopTurnResponse> {
    return this.request('stopTurn', { operationId, ...(reason ? { reason } : {}) });
  }

  // --- Protocol-real v3 typed session RPCs ---

  acquireSession(input: AcquireSessionInput): Promise<SessionRpcSnapshot> {
    return this.request('acquireSession', input as unknown as Record<string, unknown>);
  }

  openSession(input: OpenSessionInput): Promise<SessionRpcSnapshot> {
    const acp = input.provider === 'grok' || input.provider === 'opencode' || input.provider === 'antigravity'
      || (input.provider === 'local' && input.localBackend === 'hermes');
    return this.request('openSession', input as unknown as Record<string, unknown>, acp ? this.options.acpSetupTimeoutMs : undefined);
  }

  dispatchSessionTurn(input: DispatchSessionTurnInput): Promise<RuntimeOperationMeta> {
    return this.request('dispatchSessionTurn', input as unknown as Record<string, unknown>);
  }

  respondControl(input: RespondControlInput): Promise<RespondControlResponse> {
    return this.request('respondControl', input as unknown as Record<string, unknown>);
  }

  cancelSessionTurn(input: CancelSessionTurnInput): Promise<CancelSessionTurnResponse> {
    return this.request('cancelSessionTurn', input as unknown as Record<string, unknown>);
  }

  renameSession(input: RenameSessionInput): Promise<RenameSessionResponse> {
    return this.request('renameSession', input as unknown as Record<string, unknown>);
  }

  closeSession(input: CloseSessionInput): Promise<CloseSessionResponse> {
    return this.request('closeSession', input as unknown as Record<string, unknown>);
  }

  respondHostTool(input: RespondHostToolInput): Promise<RespondHostToolResponse> {
    return this.request('respondHostTool', input as unknown as Record<string, unknown>);
  }

  finalizeReattachedTools(operationId: string): Promise<FinalizeReattachedToolsResponse> {
    return this.request('finalizeReattachedTools', { operationId });
  }

  respondSessionCallback(input: RespondSessionCallbackInput): Promise<RespondSessionCallbackResponse> {
    return this.request('respondSessionCallback', input as unknown as Record<string, unknown>);
  }

  clearQuarantinedScope(input: ClearQuarantinedScopeInput): Promise<ClearQuarantinedScopeResponse> {
    return this.request('clearQuarantinedScope', input as unknown as Record<string, unknown>);
  }

  detachForRestart(graceMs?: number): Promise<DetachForRestartResponse> {
    return this.request('detachForRestart', graceMs !== undefined ? { graceMs } : {});
  }

  claudeWriter(sessionId: string, nativeId: string): Promise<ClaudeWriterResponse> {
    return this.request('claudeWriter', { sessionId, nativeId });
  }

  listSessions(): Promise<ListSessionsResponse> {
    return this.request('listSessions');
  }

  async shutdownHost(): Promise<void> {
    if (!this.connected) return;
    await this.request('shutdown').catch(() => undefined);
    this.disconnect();
  }

  /**
   * Connects the out-of-process runtime host journal to `LatticeDbClient.reconcileOutboxOnStartup`
   * so replayed events persist into SQLite `execution_events` and completed turn results commit
   * atomically into SQLite `outbox_results` alongside `state = 'completed'`.
   */
  async reconcileOutboxWithDb(
    db: LatticeDbClient,
    options?: {
      readonly nowMs?: number;
      readonly maxAttempts?: number;
      readonly onlyExpiredSubmitting?: boolean;
      readonly stoppedScopes?: readonly string[];
      readonly paused?: boolean;
    },
  ): Promise<ReconciliationReport> {
    return db.reconcileOutboxOnStartup(async (operationId): Promise<HostOperationProbeResult> => {
      try {
        if (!this.connected) {
          await this.connect();
        }
        const res = await this.queryOperation(operationId, 0);
        if (res.status === 'not_received') {
          return { status: 'not_received' };
        }
        if (res.status === 'running' || res.status === 'starting') {
          return {
            status: 'running',
            replayEvents: res.events ?? [],
          };
        }
        if (res.status === 'completed') {
          if (res.meta?.resultPayload === undefined) {
            return {
              status: 'unknown',
              error: 'Host reported completed without persisted resultPayload; refusing synthetic result.',
              replayEvents: res.events ?? [],
            };
          }
          return {
            status: 'completed',
            replayEvents: res.events ?? [],
            resultPayload: res.meta.resultPayload,
          };
        }
        if (res.status === 'failed') {
          return {
            status: 'failed',
            error: res.error ?? res.meta?.error ?? 'Host operation failed',
            replayEvents: res.events ?? [],
          };
        }
        if (res.status === 'stopped') {
          return {
            status: 'stopped',
            error: res.error ?? res.meta?.error ?? 'Operation started on host and stopped partway',
            replayEvents: res.events ?? [],
          };
        }
        // Corrupt/unreadable evidence or host-restart 'unknown' escalates conservatively to 'uncertain'.
        return {
          status: 'unknown',
          error: res.error ?? res.meta?.error ?? `Host operation status is '${res.status}'`,
          replayEvents: res.events ?? [],
        };
      } catch (err) {
        return {
          status: 'unreachable',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }, options);
  }
}
