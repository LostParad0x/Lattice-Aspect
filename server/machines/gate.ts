import net from 'node:net';

/**
 * The port on this PC that agents use for one model server on another computer (2026-12-22, after a review). SSH carries
 * a port, not a server: when two services there use the same port, whatever listens now would answer in the other's name.
 * So every new conversation is let through only once that computer says the port is this service's own. One already open
 * belongs to the program that took it, and ends with it.
 */
export class Gate {
  private constructor(private readonly server: net.Server, private readonly open: Set<net.Socket>, readonly port: number) {}

  static async to(carried: number, itsOwn: () => Promise<boolean>, refusal: string): Promise<Gate> {
    const open = new Set<net.Socket>(), body = JSON.stringify({ error: { message: refusal, type: 'unavailable' } });
    const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true, noDelay: true }, (client) => {
      const there = net.connect({ port: carried, host: '127.0.0.1', allowHalfOpen: true, noDelay: true });
      for (const s of [client, there]) { open.add(s); s.once('close', () => open.delete(s)); }
      let through = false;
      client.on('error', () => there.destroy()); client.once('close', () => there.destroy());
      there.on('error', () => { if (through) client.destroy(); });
      const opened = new Promise<boolean>((r) => { there.once('connect', () => r(true)); there.once('close', () => r(false)); });
      // asked only once the port is open, so a server that takes it in between is not mistaken for this one
      void opened.then((yes) => yes && itsOwn()).catch(() => false).then((yes) => {
        if (client.destroyed) return;
        if (yes && !there.destroyed) { through = true; client.pipe(there); there.pipe(client); return; }
        there.destroy(); client.resume();
        client.end(`HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        setTimeout(() => client.destroy(), 1_000).unref();
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    server.on('error', () => undefined);
    return new Gate(server, open, (server.address() as net.AddressInfo).port);
  }
  close(): void { this.server.close(); for (const s of this.open) s.destroy(); }
}
