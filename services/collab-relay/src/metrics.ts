import http from 'node:http';

/**
 * Counts and gauges in Prometheus' text format, served on a port of their own that listens on loopback unless the
 * operator says otherwise. Labels are fixed words (a route, a refusal reason, a result), never a peer id, a grant id,
 * a handle or an address, so the metrics say how the service is doing without saying who uses it.
 */
type Labels = Record<string, string>;

export class Metrics {
  private readonly counters = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly gauges = new Map<string, { help: string; read: () => number }>();

  /** A counter by name; asking again for the same name returns the same counter (the relay and the API share some). */
  counter(name: string, help: string): (labels?: Labels, by?: number) => void {
    const c = this.counters.get(name) ?? { help, values: new Map<string, number>() };
    this.counters.set(name, c);
    return (labels = {}, by = 1) => {
      const key = labelText(labels);
      c.values.set(key, (c.values.get(key) ?? 0) + by);
    };
  }

  gauge(name: string, help: string, read: () => number): void { this.gauges.set(name, { help, read }); }

  /** One counter's value, for tests. */
  value(name: string, labels: Labels = {}): number { return this.counters.get(name)?.values.get(labelText(labels)) ?? 0; }

  render(): string {
    const out: string[] = [];
    for (const [name, c] of this.counters) {
      out.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
      if (!c.values.size) out.push(`${name} 0`);
      for (const [k, v] of c.values) out.push(`${name}${k} ${v}`);
    }
    for (const [name, g] of this.gauges) {
      let v = 0;
      try { v = g.read(); } catch { v = Number.NaN; }
      out.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`, `${name} ${v}`);
    }
    return `${out.join('\n')}\n`;
  }
}

const labelText = (labels: Labels) => {
  const keys = Object.keys(labels).sort();
  if (!keys.length) return '';
  return `{${keys.map((k) => `${k}="${String(labels[k]).replace(/[\\"\n]/g, '_')}"`).join(',')}}`;
};

/** Serves GET /metrics and nothing else. */
export function createMetricsServer(metrics: Metrics): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/metrics' || req.url?.startsWith('/metrics?'))) {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      res.end(metrics.render());
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  return server;
}
