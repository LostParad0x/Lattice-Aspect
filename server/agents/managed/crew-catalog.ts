import type { RuntimeCatalog } from '../../../shared/unified.js';
import { runtimeLabel } from '../../../shared/identity.js';

/**
 * What the runtime inspector says each crew runtime can do (2026-11-04, WP10b): proven on stand-ins only, never claimed
 * live. Grok speaks ACP, so it asks for approvals and can be interrupted mid-turn; Cursor's headless form cannot do either.
 */
export function crewCatalog(provider: 'grok', capabilities: RuntimeCatalog['capabilities'], version: string, observedAt: string): void {
  const name = runtimeLabel(provider);
  const set = (key: string, state: 'fixture-tested' | 'unsupported' | 'documented', scope: string, detail: string) => { capabilities[key] = { state, version, observedAt, scope, detail }; };
  const standIn = 'A stand-in Grok CLI (qa/fake/grok.js) speaking ACP exercises the adapter; no real turn has run.';
  for (const key of ['create', 'continue', 'stream', 'tool-events', 'context']) set(key, 'fixture-tested', `Owned grok agent stdio process per turn; live acceptance pending`, standIn);
  set('approvals', 'fixture-tested', 'ACP session/request_permission', 'Every edit and command it asks for reaches the Requests panel; "always" options are never chosen.');
  set('questions', 'unsupported', 'ACP', 'ACP has no free-form question channel.');
  set('interrupt', 'fixture-tested', 'ACP session/cancel', 'Stop cancels the turn; its process is ended only if it does not stop within 10 seconds.');
  set('shell', 'documented', 'Ask mode', 'Each command waits for your approval; an approved command is not confined on Windows.');
  set('usage', 'unsupported', 'ACP', `${name} reports token use per session (grok usage), not plan limits.`);
}
