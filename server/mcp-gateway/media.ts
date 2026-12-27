/** RFC 9110 media types/parameters. No substring matching, wildcard substitution or permissive error recovery. */
export function parseMedia(value: string | undefined, list = false): Array<{ type: string; parameters: Map<string, string>; normalized: string }> | undefined {
  if (!value) return;
  let at = 0;
  const result: Array<{ type: string; parameters: Map<string, string>; normalized: string }> = [];
  const whitespace = () => { while (value[at] === ' ' || value[at] === '\t') at++; };
  const token = () => { const match = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/.exec(value.slice(at)); if (match) at += match[0].length; return match?.[0]; };
  whitespace();
  while (at < value.length) {
    if (list && value[at] === ',') { at++; whitespace(); continue; }
    const main = token();
    if (!main || value[at++] !== '/') return;
    const sub = token();
    if (!sub || (main === '*' && sub !== '*')) return;
    const type = `${main}/${sub}`.toLowerCase(), parameters = new Map<string, string>();
    let normalized = type;
    whitespace();
    while (value[at] === ';') {
      at++; whitespace();
      // RFC parameters permit empty segments, including a trailing semicolon.
      if (at === value.length || value[at] === ';' || (list && value[at] === ',')) continue;
      const name = token()?.toLowerCase();
      if (!name || parameters.has(name) || value[at++] !== '=') return;
      let parameter: string | undefined;
      if (value[at] === '"') {
        const start = at++; let closed = false;
        while (at < value.length) {
          let code = value.charCodeAt(at++);
          if (code === 34) { closed = true; break; }
          if (code === 92) {
            code = value.charCodeAt(at++);
            if (!(code === 9 || (code >= 32 && code <= 126) || (code >= 128 && code <= 255))) return;
          } else if (!(code === 9 || code === 32 || code === 33 || (code >= 35 && code <= 91) || (code >= 93 && code <= 126) || (code >= 128 && code <= 255))) return;
        }
        if (!closed) return;
        parameter = value.slice(start, at);
      } else parameter = token();
      if (parameter === undefined) return;
      parameters.set(name, parameter); normalized += `;${name}=${parameter}`;
      whitespace();
    }
    result.push({ type, parameters, normalized });
    if (at === value.length) break;
    if (!list || value[at++] !== ',') return;
    whitespace();
  }
  return result.length ? result : undefined;
}

export function acceptsMcp(value: string | undefined): string | undefined {
  const ranges = parseMedia(value, true);
  if (!ranges) return;
  for (const range of ranges) {
    const q = range.parameters.get('q');
    if (q !== undefined && !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q)) return;
  }
  if (!['application/json', 'text/event-stream'].every(type => ranges.some(r => r.type === type && Number(r.parameters.get('q') ?? 1) > 0))) return;
  return ranges.map(r => r.normalized).join(', ');
}

/** JSON-only negotiation for 2.0 event requests; legacy MCP keeps its stricter two-type requirement. */
export function acceptsEventJson(value: string | undefined): string | undefined {
  const ranges = parseMedia(value, true);
  if (!ranges) return;
  for (const range of ranges) {
    const q = range.parameters.get('q');
    if (q !== undefined && !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q)) return;
  }
  if (!ranges.some(r => r.type === 'application/json' && Number(r.parameters.get('q') ?? 1) > 0)) return;
  return ranges.map(r => r.normalized).join(', ');
}
