/** Explain only a direct sign-in refusal from a failed model list. Never echo command output or
 * infer anything about the account from an empty list, a timeout, a plan limit or a network error. */
export function modelListFailure(provider: 'antigravity' | 'grok', result: { status: number | null; stderr?: string | null; stdout?: string | null }): string {
  const gemini = provider === 'antigravity';
  const fallback = gemini ? 'agy could not list its models.' : 'The Grok CLI could not list its models.';
  if (result.status === null || result.status === 0) return fallback;
  for (const stream of [result.stderr, result.stdout]) {
    for (const line of (stream ?? '').slice(0, 8192).split(/\r?\n/)) {
      const message = line.trim().replace(/^(?:error|fatal):\s*/i, '');
      if (/\b(?:proxy|gateway|vpn|firewall)\b/i.test(message)) continue;
      const expired = /^(?:your )?(?:session|sign[- ]in|login|authentication|access token) (?:has )?expired(?:[.!:\s]|$)/i.test(message);
      if (!expired && !/^(?:(?:you are )?not (?:signed|logged) in|(?:sign[- ]in|log ?in|authentication) required|please (?:sign|log) in)(?:[.!:\s]|$)/i.test(message)) continue;
      const command = gemini ? 'agy acp --login' : 'grok login';
      const label = gemini ? 'Gemini' : 'Grok';
      const diagnosis = expired ? 'says your sign-in has expired.' : 'requires sign-in to list models.';
      return `${label} ${diagnosis} Run ${command} in a terminal, then refresh models.`;
    }
  }
  return fallback;
}
