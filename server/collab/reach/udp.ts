import dgram from 'node:dgram';
import net from 'node:net';

/**
 * One UDP request and its answer, for PCP and NAT-PMP (Shared projects package Z2). A socket of its own, bound to an
 * ephemeral port, connected to the router (so only the router's answers are read, as RFC 6886 and 6887 require), the
 * request sent again after a growing wait, and the socket closed whatever happens. Bounded: at most `tries` sends, at most
 * `timeoutMs` in all, one answer of at most 1100 bytes (PCP's own ceiling).
 */

export interface UdpTarget { host: string; port: number }

export async function udpExchange(target: UdpTarget, request: Uint8Array, accept: (answer: Buffer) => boolean, o: { tries?: number; firstWaitMs?: number; timeoutMs?: number } = {}): Promise<Buffer | null> {
  const family = net.isIPv6(target.host) ? 'udp6' : 'udp4';
  const socket = dgram.createSocket({ type: family });
  const tries = Math.min(o.tries ?? 3, 6), timeoutMs = Math.min(o.timeoutMs ?? 3_000, 10_000);
  return await new Promise<Buffer | null>((resolve) => {
    let done = false, sent = 0, wait = o.firstWaitMs ?? 250;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      try { socket.close(); } catch { /* already closed */ }
      resolve(value);
    };
    const send = () => {
      if (done || sent >= tries) return;
      sent++;
      socket.send(request, (error) => { if (error) finish(null); });
      timers.push(setTimeout(send, wait));
      wait *= 2;
    };
    socket.on('error', () => finish(null));
    socket.on('message', (msg) => { if (msg.length <= 1100 && accept(msg)) finish(msg); });
    timers.push(setTimeout(() => finish(null), timeoutMs));
    socket.connect(target.port, target.host, () => send());
  });
}

/**
 * This PC's own address on the way to the router: a UDP socket connected to it (connecting sends nothing) says which local
 * address the system would send from. Null when there is no route.
 */
export async function localAddressToward(host: string): Promise<string | null> {
  const socket = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4' });
  try {
    return await new Promise<string | null>((resolve) => {
      socket.on('error', () => resolve(null));
      socket.connect(9, host, () => { try { resolve(socket.address().address); } catch { resolve(null); } });
    });
  } finally {
    try { socket.close(); } catch { /* closed */ }
  }
}
