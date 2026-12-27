import { yamux } from '@libp2p/yamux';
import type { MultiaddrConnection, StreamMuxer, StreamMuxerFactory } from '@libp2p/interface';

/**
 * The relay's yamux, with limits a public relay needs and @libp2p/yamux 8.0.7 does not give by default (third fix pass,
 * 2026-11-22).
 *
 * Why. yamux's frame decoder keeps the bytes of a data frame until the whole frame has arrived, and checks the frame
 * against the stream's receive window only then. A header can announce up to 4 GiB, so one peer could make the relay
 * hold whatever it sends for as long as its connection lives. A data frame longer than the largest receive window the
 * relay ever offers is a protocol violation whatever it carries, so this module refuses one as soon as its 12-byte header
 * is read, and the connection is closed (yamux's own error path: the muxer and the connection are aborted). Alongside:
 *   - the receive window never grows past RELAY_YAMUX_MAX_WINDOW (1 MiB; yamux's default lets it grow to 16 MiB), so a
 *     legitimate data frame is never longer than that;
 *   - a connection may hold `maxInboundStreams` streams its peer opened (yamux's default is 1000; a peer of the relay
 *     needs identify, ping, two grant presentations and its hop streams);
 *   - a stream's read buffer, the bytes it holds while nothing reads it, is capped at 2 MiB (default 4 MiB).
 * The guard reads the decoder's internals (`decoder.buffer`, `decoder.readFrame`), so `checkYamuxGuard` runs at start on
 * a stand-in connection and the relay refuses to start if a later yamux has moved them.
 */
export const RELAY_YAMUX_MAX_WINDOW = 1024 * 1024;
const YAMUX_HEADER = 12;
const DATA_FRAME = 0;

interface DecoderShape { buffer: { byteLength: number; subarray(start: number, end: number): Uint8Array }; readFrame: () => unknown }

/** Refuses any data frame whose header announces more than `maxFrame` bytes, before its bytes are kept. */
export function guardMuxer<M extends StreamMuxer>(muxer: M, maxFrame: number): M {
  const decoder = (muxer as unknown as { decoder?: DecoderShape }).decoder;
  if (!decoder || typeof decoder.readFrame !== 'function' || typeof decoder.buffer?.subarray !== 'function') throw new Error('yamux internals changed: the frame guard cannot be installed');
  const read = decoder.readFrame.bind(decoder);
  decoder.readFrame = () => {
    if (decoder.buffer.byteLength >= YAMUX_HEADER) {
      const h = decoder.buffer.subarray(0, YAMUX_HEADER);
      const length = h[8]! * 2 ** 24 + (h[9]! << 16) + (h[10]! << 8) + h[11]!;
      if (h[1] === DATA_FRAME && length > maxFrame) throw new Error(`a yamux data frame announced ${length} bytes, more than the ${maxFrame} the relay's receive window allows`);
    }
    return read();
  };
  return muxer;
}

export interface RelayYamuxOptions { maxInboundStreams: number; maxFrame?: number }

export function relayYamux(opts: RelayYamuxOptions): (components: unknown) => StreamMuxerFactory {
  const maxFrame = opts.maxFrame ?? RELAY_YAMUX_MAX_WINDOW;
  const base = yamux({
    maxInboundStreams: opts.maxInboundStreams,
    streamOptions: { maxStreamWindowSize: RELAY_YAMUX_MAX_WINDOW, maxReadBufferLength: 2 * 1024 * 1024 },
  });
  return (components: unknown) => {
    const factory = (base as (c: unknown) => StreamMuxerFactory)(components);
    const create = factory.createStreamMuxer.bind(factory);
    factory.createStreamMuxer = (maConn: MultiaddrConnection) => guardMuxer(create(maConn), maxFrame);
    return factory;
  };
}

/**
 * Proves at start that the guard works with the installed yamux: a muxer on a stand-in connection (no socket, no timer)
 * is fed a header announcing a frame over the limit and must refuse it. Throws when it does not.
 */
export function checkYamuxGuard(): void {
  // a stand-in for libp2p's logger: callable, with the methods and the scope yamux asks for, all silent
  type StandInLog = (() => void) & { trace: () => void; error: () => void; enabled: boolean; newScope?: () => StandInLog };
  const noop = () => {};
  const log: StandInLog = Object.assign(() => {}, { trace: noop, error: noop, enabled: false });
  log.newScope = () => log;
  let aborted: Error | undefined;
  const conn = Object.assign(new EventTarget(), { log, direction: 'inbound', status: 'open', send: () => true, abort: (e: Error) => { aborted = e; }, close: async () => {} });
  guardMuxer(yamux({ enableKeepAlive: false })().createStreamMuxer(conn as unknown as MultiaddrConnection), 1024);
  const header = Uint8Array.from([0, DATA_FRAME, 0, 1, 0, 0, 0, 1, 0, 0, 0x10, 0x00]);
  const evt = new Event('message') as Event & { data: unknown };
  // the muxer reads a Uint8ArrayList-like chunk; a plain Uint8Array is what yamux's decoder appends
  evt.data = header;
  conn.dispatchEvent(evt);
  if (!aborted || !/announced 4096 bytes/.test(aborted.message)) throw new Error('The yamux frame guard could not be proved on this yamux version (libp2p internals changed); refusing to start.');
}
