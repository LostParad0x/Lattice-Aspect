import { z } from 'zod';
import type { HostTools, ToolPicture } from './contract.js';
import type { NetworkGrants, TurnScope } from './network-grants.js';
import type { ManagedSession } from '../../../shared/unified.js';
import { effectiveNetwork } from '../../../shared/access.js';

/**
 * Agentic OS's own tools (2026-10-11): answered by the service during a turn, never by the runtime. Each tool's input is
 * validated against its schema and decided for the calling session only (the session is bound when the turn starts; no
 * argument can name another caller). A refusal is an ordinary failed result the agent can read.
 */
export interface HostTool<T extends z.ZodObject = z.ZodObject> {
  name: string; description: string; input: T;
  /** Its words, or (2026-11-23, tool-pictures.ts) its words with the pictures it returns. */
  run(args: z.infer<T>, ctx: { callId: string; nativeTurnId?: string }): Promise<string | { text: string; pictures?: ToolPicture[] }> | string | { text: string; pictures?: ToolPicture[] };
}
export function hostTools(tools: HostTool[]): HostTools {
  return {
    specs: tools.map(t => ({ name: t.name, description: t.description, input: t.input })),
    async call(name, input, ctx) {
      const t = tools.find(x => x.name === name);
      if (!t) return { text: `Unknown Lattice Aspect tool ${name}.`, success: false };
      const parsed = t.input.safeParse(input ?? {});
      if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, success: false };
      try {
        const out = await t.run(parsed.data, ctx);
        if (typeof out === 'string') return { text: out, success: true };
        return { text: out.text, success: true, ...(out.pictures?.length ? { pictures: out.pictures } : {}) };
      } catch (error) { return { text: (error as Error).message.slice(0, 2000), success: false }; }
    },
  };
}

/**
 * The network request (network "Ask when needed"): the agent says why it needs the network; the request waits for the
 * user, who may allow it for this task, this Team Run or the agent. Codex's network is settled when its turn starts, so
 * a grant applies from its next turn; the agent is told so and should continue without it meanwhile.
 */
const networkInput = z.object({ reason: z.string().trim().min(8).max(600).describe('What you need the network for, and why'), host: z.string().trim().max(253).optional().describe('The site or service, e.g. registry.npmjs.org') });
export function networkRequestTool(grants: NetworkGrants, session: ManagedSession, scope: TurnScope): HostTool {
  const tool: HostTool<typeof networkInput> = {
    name: 'request_network_access',
    description: 'Ask the user for network access (your network is set to "Ask when needed"). Say exactly why and which site or service you need. The user may allow it for this task, this Team Run or for you; it applies from your next turn. Do not try to reach the network before it is granted.',
    input: networkInput,
    run: (args) => {
      if (effectiveNetwork(session.config) !== 'ask') return effectiveNetwork(session.config) === 'on' ? 'Your network is already on.' : 'Your network is off and cannot be requested from here; tell the user in your reply if the task needs it.';
      const covering = grants.covering(session.id, scope);
      if (covering) return `You already have network for ${covering.scope === 'agent' ? 'yourself' : `this ${covering.scope === 'run' ? 'Team Run' : 'task'}`}. If this turn started before it was granted, it applies from your next turn.`;
      const r = grants.request({ sessionId: session.id, provider: session.provider, reason: args.reason, ...(args.host ? { host: args.host } : {}), ...scope, via: 'tool' });
      return `Request ${r.id} is waiting for the user. If they allow it, network is available from your next turn. Continue with what you can do without the network now, and say in your reply what you will fetch once it is granted.`;
    },
  };
  return tool as unknown as HostTool;
}
