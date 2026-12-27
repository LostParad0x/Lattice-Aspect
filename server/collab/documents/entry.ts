import type { CollabOp } from '../../../shared/collab/ipc.js';
import { bindingLinkOf, type BindingLink } from '../engine/binding-service.js';
import type { CollabEventInput, EngineRegistrar, EngineService, OpCall, OpHandler } from '../engine/host.js';
import type { DocServiceLimits } from './limits.js';

/**
 * How the engine registers the shared documents service (package 4C): its ops are claimed at boot, and the service itself
 * (service.ts, with the document layer and the disk bridge behind it) is loaded when the engine's services start.
 *
 * Why it is loaded late: run from the checkout, the engine is started with Node's type stripping alone (package 1B's
 * launch), which refuses TypeScript parameter properties. The document layer once used them; since package T2 every file
 * the service loads is erasable, and the source-launch test (binding/__tests__/source-launch.test.ts) walks this
 * service's graph as a root of its own and checks the service starts in an engine run from source. Should something
 * refuse again, an engine run from source keeps running without the service, says so in its service list (`documents`,
 * failed, with the reason) and answers every document op with a coded refusal instead of dying at load.
 */

/** Every op the documents service answers. */
export const DOCUMENT_OPS = [
  'doc.list', 'doc.create', 'doc.rename', 'doc.delete', 'doc.restore', 'doc.scope', 'doc.edit', 'doc.text', 'doc.open', 'doc.read', 'doc.push', 'doc.pull',
  'doc.close', 'doc.state', 'doc.checkpoint', 'doc.comments', 'doc.comment', 'doc.comment.resolve', 'doc.suggest', 'doc.suggestion.decide', 'doc.drafts',
  'doc.draft.resolve', 'doc.bridge.attach', 'doc.bridge.detach', 'doc.bridge.status', 'doc.bridge.resume', 'doc.bridge.resolve',
  'doc.conflicts', 'doc.conflict', 'doc.conflict.resolve', 'doc.draft.text', // package 4E
] as const satisfies readonly CollabOp[];

export interface DocumentsServiceOptions {
  limits?: Partial<DocServiceLimits>;
  /** The disk bridge's timing (tests shorten it). */
  bridgeTiming?: Record<string, number>;
  log?: (line: string) => void;
  /** The binding to work with; otherwise the one registered with the same engine host. */
  link?: BindingLink;
}

/** What service.ts exports, as this entry uses it. */
export interface DocumentsModule {
  createDocumentsEngine(o: { registrar: EngineRegistrar; link: BindingLink; options: DocumentsServiceOptions }): {
    handlers: Map<CollabOp, OpHandler<CollabOp>>;
    start(): void;
    stop(signal: AbortSignal): Promise<void>;
    readonly engine: unknown;
  };
}
export type DocumentsLoader = () => Promise<DocumentsModule>;

// a value, not a literal: see the file's comment
const SERVICE_MODULE = './service.js';
const defaultLoad: DocumentsLoader = () => import(SERVICE_MODULE) as Promise<DocumentsModule>;

/**
 * Package 7B: a document op answered in this engine without the channel, for the lifecycle's export (the documents'
 * text). Keyed by the engine host the documents service registered with; a coded refusal while the service is not running.
 */
const CALLS = new WeakMap<object, (op: CollabOp, body: unknown, call: OpCall) => unknown>();
export const documentCall = (registrar: object): ((op: CollabOp, body: unknown, call: OpCall) => unknown) | null => CALLS.get(registrar) ?? null;

/** The documents service as an engine service, loaded when the engine's services start. Tests pass `load`. */
export function documentsService(o: DocumentsServiceOptions = {}, load: DocumentsLoader = defaultLoad): EngineService & { readonly engine: () => unknown } {
  let handlers = new Map<CollabOp, OpHandler<CollabOp>>();
  let real: ReturnType<DocumentsModule['createDocumentsEngine']> | null = null;
  let failure: string | null = null;
  let registrar: EngineRegistrar | null = null;
  const unavailable = () => ({ ok: false as const, code: 'failed' as const, message: `The shared documents service is not running in this engine${failure ? `: ${failure}` : '.'}`.slice(0, 500) });
  return {
    name: 'documents',
    engine: () => real?.engine ?? null,
    register(engine) {
      registrar = engine;
      for (const op of DOCUMENT_OPS) {
        const forward = (body: unknown, call: OpCall) => {
          const handler = handlers.get(op);
          return handler ? handler(body as never, call) : unavailable();
        };
        engine.handle(op, forward as unknown as OpHandler<typeof op>);
      }
      CALLS.set(engine, (op, body, call) => { const handler = handlers.get(op); return handler ? handler(body as never, call) : unavailable(); }); // package 7B
    },
    async start() {
      try {
        const link = o.link ?? (registrar ? bindingLinkOf(registrar) : null);
        if (!link) throw new Error('the engine has no binding to hold shared projects');
        const mod = await load();
        const emit = (event: CollabEventInput) => registrar?.emit(event);
        real = mod.createDocumentsEngine({ registrar: { handle: () => undefined, emit }, link, options: o });
        handlers = real.handlers;
        real.start();
      } catch (error) {
        handlers = new Map();
        failure = String((error as Error)?.message ?? error).slice(0, 200);
        throw new Error(`The shared documents service could not load (${failure}).`);
      }
    },
    async stop(_reason, signal) {
      const r = real;
      real = null;
      handlers = new Map();
      await r?.stop(signal);
    },
  };
}
