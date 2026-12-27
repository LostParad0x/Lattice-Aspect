import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClaudeV3Driver, claudeHostToolDefinition, claudeHostToolSpecsDigest, claudeHostToolSpecsOf, codexHostToolSpecsOf, computeClaudeLaunchFingerprint, type ClaudeQueryLaunchOptions } from '../index.js';

// Host tools carry their real input schemas (2026-12-10). The service sends each tool's schema with the turn as JSON
// Schema (`metadata.hostToolSpecs`, server/agents/managed/service.ts); the v3 Claude driver used to register every host
// tool as `{ payload }`, so the SDK dropped the top-level arguments Claude sent and the tool refused the empty call.

// The shape of swarm_create_task's input (server/orchestration/v2/lead-tools.ts, createTaskInputSchema).
const createTaskInput = z.object({
  title: z.string().trim().min(1).max(240).describe('Short imperative task title (1..240 chars)'),
  description: z.string().max(16_000).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  dependsOnTaskIds: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
}).strict();

/** What service.ts puts in the turn metadata for one host tool. */
function specOf(name: string, description: string, input: z.ZodType) {
  const { $schema: _draft, ...parameters } = z.toJSONSchema(input) as Record<string, unknown>;
  return { name, description, parameters };
}

/** What the Agent SDK does with a tool's shape before its handler runs: an object of that shape, unknown keys dropped. */
const throughSdk = (shape: Record<string, z.ZodType>, args: unknown) => z.object(shape).parse(args);

describe('host tool schemas reach Claude', () => {
  const args = { title: 'Add a gamepad-friendly main menu', priority: 'high', acceptanceCriteria: ['Every item reachable with A and B'] };

  it('a swarm tool called with top-level arguments arrives intact and passes the tool\'s own validation', () => {
    const def = claudeHostToolDefinition('swarm_create_task', specOf('swarm_create_task', 'Create a task inside your active Swarm Run.', createTaskInput));
    expect(Object.keys(def.shape).sort()).toEqual(['acceptanceCriteria', 'dependsOnTaskIds', 'description', 'priority', 'title']);
    expect(def.description).toBe('Create a task inside your active Swarm Run.');
    const arrived = def.toInput(throughSdk(def.shape, args));
    expect(arrived).toEqual(args);
    expect(createTaskInput.safeParse(arrived).success).toBe(true);
    // the advertised schema names the real arguments and which are required
    const advertised = z.toJSONSchema(z.object(def.shape)) as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(advertised.properties)).toContain('title');
    expect(advertised.required).toEqual(['title']);
  });

  it('the old payload-only registration lost them (the fault this replaces)', () => {
    const old = { payload: z.unknown().optional() };
    expect(throughSdk(old, args)).toEqual({});
  });

  it('without a spec, arguments sent under payload are unwrapped before the host sees them', () => {
    const def = claudeHostToolDefinition('swarm_create_task');
    expect(Object.keys(def.shape)).toEqual(['payload']);
    expect(def.toInput(throughSdk(def.shape, { payload: args }))).toEqual(args);
    expect(def.toInput(throughSdk(def.shape, {}))).toEqual({});
  });

  it('reads well-formed specs from turn metadata and ignores malformed ones, for Claude and for Codex', () => {
    const good = specOf('swarm_run_status', 'Inspect your run.', z.object({}).strict());
    const metadata = { hostToolSpecs: [good, { name: 'bad' }, null, { name: 'x', description: 'y', parameters: [] }] };
    expect(claudeHostToolSpecsOf(metadata)).toEqual([good]);
    expect(claudeHostToolSpecsOf({})).toBeUndefined();
    const codex = codexHostToolSpecsOf({ hostToolSpecs: [specOf('swarm_create_task', 'Create a task.', createTaskInput)] });
    expect(codex).toHaveLength(1);
    expect(Object.keys((codex[0]!.inputSchema as { properties: Record<string, unknown> }).properties)).toContain('title');
    expect(codexHostToolSpecsOf(undefined)).toEqual([]);
  });

  it('the Claude driver hands the turn\'s specs to the launch', async () => {
    const cwd = process.cwd();
    const seen: Array<ClaudeQueryLaunchOptions['hostToolSpecs']> = [];
    const driver = new ClaudeV3Driver({
      route: { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' },
      env: { ANTHROPIC_API_KEY: 'stand-in' },
      installedBinary: { kind: 'installed', path: 'C:\\stand-in\\claude.exe' },
      queryFactory: async (_input, options) => { seen.push(options.hostToolSpecs); throw new Error('stand-in: stopped before input'); },
    });
    const session = await driver.openSession({
      sessionId: 'host-tool-specs', provider: 'claude', cwd, visibility: 'durable', confinementMode: 'project-restricted',
      metadata: { policyContext: { cwd, config: { model: 'claude-opus-5-5', policy: 'review', trustRuntime: true }, route: { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' } } },
    } as never);
    const spec = specOf('swarm_create_task', 'Create a task inside your active Swarm Run.', createTaskInput);
    await session.dispatchTurn({ operationId: 'op-specs', text: 'plan', metadata: { hostToolSpecs: [spec] } } as never, { emit: () => undefined });
    expect(seen).toEqual([[spec]]);
  });

  it('a changed schema or description changes the launch fingerprint, so a persistent session relaunches with it; order and key order do not (Nebula, 2026-12-10)', () => {
    const a = specOf('swarm_create_task', 'Create a task.', createTaskInput);
    const s = specOf('swarm_run_status', 'Inspect your run.', z.object({}).strict());
    const digest = claudeHostToolSpecsDigest([a, s]);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(claudeHostToolSpecsDigest([s, a])).toBe(digest);
    const reordered = { ...a, parameters: Object.fromEntries(Object.entries(a.parameters).reverse()) };
    expect(claudeHostToolSpecsDigest([reordered, s])).toBe(digest);
    const widened = specOf('swarm_create_task', 'Create a task.', createTaskInput.extend({ estimate: z.number().optional() }));
    expect(claudeHostToolSpecsDigest([widened, s])).not.toBe(digest);
    expect(claudeHostToolSpecsDigest([{ ...a, description: 'Create a task now.' }, s])).not.toBe(digest);
    expect(claudeHostToolSpecsDigest([])).toBe('');
    expect(claudeHostToolSpecsDigest(undefined)).toBe('');

    const ctx = { cwd: 'C:/p', config: { model: 'claude-opus-5-5', policy: 'review', trustRuntime: true } } as never;
    const tools = ['mcp__agentic_os__swarm_create_task', 'mcp__agentic_os__swarm_run_status'];
    const before = computeClaudeLaunchFingerprint(ctx, tools, [], {}, undefined, undefined, [a, s]);
    expect(computeClaudeLaunchFingerprint(ctx, tools, [], {}, undefined, undefined, [s, a])).toBe(before);
    expect(computeClaudeLaunchFingerprint(ctx, tools, [], {}, undefined, undefined, [widened, s])).not.toBe(before);
  });
});
