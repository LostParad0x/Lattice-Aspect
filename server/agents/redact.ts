/**
 * Transcripts can contain credentials that a tool printed (environment dumps, config files, curl headers).
 * Everything the Agents view sends to the browser passes through this filter first. It is a safety net, not a
 * guarantee: patterns cover common key formats and `name=value` pairs with secret-sounding names.
 */
const RULES: Array<[RegExp, string]> = [
  [/((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^\s/@:]*:)[^\s/@]+(@)/gi, '$1[redacted]$2'],
  [/([?&#](?:client_secret|access_token|refresh_token|id_token|api_key|password)=)[^\s&#"']+/gi, '$1[redacted]'],
  [/(--(?:password|passwd|token|api-key)(?:=|\s+))(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s;]+)/gi, '$1[redacted]'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/g, '[redacted api key]'],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}/g, '[redacted api key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, '[redacted token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, '[redacted token]'],
  [/\bhf_[A-Za-z0-9]{20,}/g, '[redacted token]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[redacted token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted access key]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[redacted api key]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/gi, '$1 [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted token]'],
];

// Uppercase environment names are a separate case-sensitive contract, not every camelCase *Key.
const namedCredential = /^(?:token|password|passwd|pwd|secret|api[_-]?key|x-api-key|access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)$/i;
const environmentCredential = (name: string) => /^[A-Z][A-Z0-9_]*$/.test(name) && (/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD)(?:_|$)/.test(name) || /(?:^|_)API_KEY$/.test(name) || /^(?:PGPASSWORD|AWS_ACCESS_KEY_ID)$/.test(name));
const quotedAssignment = /(\b([A-Za-z_][A-Za-z0-9_-]*)["']?\s*[:=](?!=)\s*)(["'])([^"'\r\n]*)\3/g;
// A value may end at a closing quote or bracket, or a sentence's full stop; it may hold ':' and '!'.
const bareAssignment = /(\b([A-Za-z_][A-Za-z0-9_-]*)["']?\s*([:=])(?!=)\s*)([A-Za-z0-9_+/=:!-]+)(?=[\s,;}\])"']|\.(?:\s|$)|$)/g;
const expressionWord = /^(?:undefined|null|true|false|return|function|await|process|import|string|number|boolean)$/i;

function redactNetrc(text: string): string {
  const parts = text.split(/(\r?\n|\\n)/);
  const value = '(?:"[^"\\r\\n]*"|\'[^\'\\r\\n]*\'|[^\\s"\'\\\\]+)';
  const header = new RegExp(`^(machine\\s+(${value})|default)((?:\\s+(?:login|password|account)\\s+${value})*)$`, 'i');
  const continuation = new RegExp(`^(?:login|password|account)\\s+${value}(?:\\s+(?:login|password|account)\\s+${value})*$`, 'i');
  let record: { indices: number[]; login: boolean; password: boolean; qualifiedHost: boolean } | undefined;
  const finish = () => {
    // Bare prose headings ("default", "machine learning") alone confer no credential context.
    if (record?.password && (record.login || record.qualifiedHost)) for (const index of record.indices) parts[index] = parts[index]!.replace(/(\b(?:password|account)\s+)(\\"(?:[^"\\]|\\(?!"))*\\"|"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'\\]+)/gi, '$1[redacted]');
    record = undefined;
  };
  for (let i = 0; i < parts.length; i += 2) {
    let line = parts[i]!.replace(/^\s*(?:[+>]\s*)?/, '');
    const jsonValue = /^(?:[{,]\s*)?"[^"\r\n]{1,80}"\s*:\s*"/.test(line);
    if (jsonValue) line = line.replace(/^(?:[{,]\s*)?"[^"\r\n]{1,80}"\s*:\s*"/, '').replace(/"\s*[}\],]*\s*$/, '');
    else if (/^["'](?:machine|default)\b/i.test(line)) line = line.slice(1).replace(/["']\s*$/, '');
    line = line.replace(/"\s*[}\],]+\s*$/, '').replace(/\\"/g, '"').trim();
    const first = header.exec(line);
    if (first) { finish(); record = { indices: [i], login: /\blogin\s/i.test(first[3] ?? ''), password: /\bpassword\s/i.test(first[3] ?? ''), qualifiedHost: !!first[2] && /[.:]/.test(first[2]) }; }
    else if (record && continuation.test(line)) { record.indices.push(i); record.login ||= /\blogin\s/i.test(line); record.password ||= /\bpassword\s/i.test(line); }
    else if (line && !/^#/.test(line)) finish();
  }
  finish(); return parts.join('');
}

// Nested credentials sit within a few labels; the cap keeps a long `a=a=a=…` from exhausting the stack.
const maxNesting = 4;

function redactBareAssignments(text: string, depth = 0): string {
  return text.replace(bareAssignment, (match, prefix: string, name: string, operator: string, value: string) => {
    // A non-credential name can still front one ("error: API_KEY=…"): its value is checked again on its own.
    if (!namedCredential.test(name) && !environmentCredential(name)) return /[:=]/.test(value) && depth < maxNesting ? prefix + redactBareAssignments(value, depth + 1) : match;
    if (expressionWord.test(value)) return match;
    // Bare identifiers in expressions/types are references, not credential literals. YAML values still redact.
    if (!environmentCredential(name) && (/^[A-Z][a-z][A-Za-z0-9]*$/.test(value) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(value) || operator === '=' && /^[A-Za-z_][A-Za-z_]*$/.test(value) || /^(?:[a-z]+[A-Z]|[a-z]+_)/.test(value))) return match;
    return `${prefix}[redacted]`;
  });
}

export function redactSecrets(text: string): string {
  // One linear marker scan. A truncated/malformed private key stays redacted through the end.
  const marker = /-----((?:BEGIN|END)) [A-Z0-9 ]{0,80}PRIVATE KEY-----/g;
  const pieces: string[] = []; let cursor = 0, start = -1;
  for (const m of text.matchAll(marker)) {
    if (m[1] === 'BEGIN' && start < 0) { pieces.push(text.slice(cursor, m.index)); start = m.index!; }
    if (m[1] === 'END' && start >= 0) { pieces.push('[redacted private key]'); cursor = m.index! + m[0].length; start = -1; }
  }
  pieces.push(start >= 0 ? '[redacted private key]' : text.slice(cursor));
  let out = pieces.join('');
  out = redactNetrc(out);
  out = out.replace(quotedAssignment, (match, prefix: string, name: string, quote: string, value: string) => {
    if (value && (namedCredential.test(name) || environmentCredential(name))) return `${prefix}${quote}[redacted]${quote}`;
    // A quoted message can hold a bare credential: {"error":"API_KEY=…"}.
    return /[:=]/.test(value) ? `${prefix}${quote}${redactBareAssignments(value, 1)}${quote}` : match;
  });
  out = redactBareAssignments(out);
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  return out;
}
