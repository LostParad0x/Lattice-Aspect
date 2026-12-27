import { coded } from '../../lib/http.js';

/** The installed app-server's public protocol. Both the managed adapter and the pooled driver use this path.
 * An attachment stays resumable by id but is excluded from ordinary Codex thread lists. Give each conversation
 * a fresh, empty source so it never inherits a different agent's turns, tools or project permissions. */
interface ThreadRpc {
  request(method: string, params: unknown): Promise<any>;
}

const unsupported = () => coded('This Codex could not keep a new Lattice Aspect conversation separate from the Codex sidebar. Update the selected Codex CLI and try again. Nothing was sent.', 'UNSUPPORTED');

export async function startAttachedCodexThread(rpc: ThreadRpc, params: Record<string, unknown>, dynamicTools: readonly unknown[]) {
  const source = 'lattice_aspect';
  const opened = await rpc.request('thread/start', {
    ...params, historyMode: 'paginated', threadSource: 'lattice_aspect_source', ...(dynamicTools.length ? { dynamicTools } : {}),
  });
  const root = opened?.thread, id = root?.id;
  if (typeof id !== 'string' || !id.trim()) throw unsupported();
  try {
    if (root.historyMode !== 'paginated' || root.ephemeral !== false || root.parentThreadId || root.forkedFromId || root.attachedToThreadId || root.turns?.length) throw unsupported();
    // Naming persists the empty source without sending a message or running a model. Never put the user's title here.
    await rpc.request('thread/name/set', { threadId: id, name: 'Lattice Aspect' });
  } finally {
    await rpc.request('thread/unsubscribe', { threadId: id });
  }

  // Codex inherits the source's dynamic tools. Pass the full confinement policy again and let the caller
  // verify the effective policy on the attached thread before submitting anything, just as on resume.
  const result = await rpc.request('thread/fork', {
    ...params, threadId: id, attachToSource: true, excludeTurns: true, threadSource: source,
  });
  const child = result?.thread;
  if (typeof child?.id !== 'string' || !child.id.trim() || child.id === id || child.attachedToThreadId !== id ||
      child.forkedFromId !== id || child.parentThreadId || child.ephemeral !== false || child.historyMode !== 'paginated') throw unsupported();
  return result;
}
