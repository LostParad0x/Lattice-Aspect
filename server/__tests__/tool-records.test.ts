import { describe, expect, it } from 'vitest';
import { agyInfo, agyToolEvent, AGY_OUTPUT, AGY_PARAM } from '../agents/managed/antigravity.js';
import { AcpUpdates, acpCallRecord, ACP_INPUT, ACP_OUTPUT, ACP_DIFFS } from '../agents/managed/acp-turn.js';
import { hostOutput, hostRecord } from '../agents/managed/codex.js';
import { boundText, boundValue } from '../agents/managed/record-text.js';
import type { RuntimeSink } from '../agents/managed/contract.js';

/**
 * What each adapter keeps of a tool call for the conversation's rows (2026-12-01, after a Gemini turn whose rows read
 * `Read` and `call_mcp_tool` with nothing to open): agy's tool_info, an ACP runtime's input, output and diffs, Codex's host
 * tools' arguments and answers, each bounded so the event stays inside the 16,000 characters the service keeps whole. The
 * shapes are the ones measured in the installed app's record of managed conversations (stand-in values).
 */
type Reported = Parameters<RuntimeSink['event']>[0];

describe('agy: tool_info kept, bounded', () => {
  it('keeps a read’s Path, lines and reported size, a command’s CommandLine and output, an MCP call’s server, tool, arguments and result', () => {
    const read = agyToolEvent({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'C:\\vault\\Home.md', StartLine: 1, EndLine: 40 }, output: '40 lines, 1200 bytes' } }, 'conv:a1')!;
    expect(read).toMatchObject({ kind: 'tool', itemId: 'step-1', detail: { phase: 'completed', tool: 'read_file', info: { name: 'read_file', parameters: { Path: 'C:\\vault\\Home.md', StartLine: 1, EndLine: 40 }, output: '40 lines, 1200 bytes' } } });
    expect((read.detail as Record<string, unknown>).outputCut).toBeUndefined();
    const mcp = agyToolEvent({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'agentic_os_tools', ToolName: 'vault_search', Arguments: { query: 'plans', limit: 5 } } } }, 'conv:a1')!;
    expect(mcp.detail).toMatchObject({ phase: 'started', info: { parameters: { ServerName: 'agentic_os_tools', ToolName: 'vault_search', Arguments: { query: 'plans', limit: 5 } } } });
    const write = agyToolEvent({ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'C:\\work\\a.md' } } }, 'conv:a1')!;
    expect(write.kind).toBe('change');
  });

  it('cuts a long output to the room its parameters leave and says so; cuts each parameter string; the detail stays under 16,000 characters', () => {
    const big = agyInfo({ name: 'run_command', parameters: { CommandLine: 'x'.repeat(5000) }, output: 'y'.repeat(50_000) });
    expect(((big.info.parameters as Record<string, string>).CommandLine)).toHaveLength(AGY_PARAM + 1);
    expect(big.outputCut).toBe(true);
    expect((big.info.output as string).length).toBeLessThanOrEqual(AGY_OUTPUT + 1);
    const crowded = agyInfo({ name: 'call_mcp_tool', parameters: { ServerName: 's', ToolName: 't', Arguments: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(2000)])) }, output: 'z'.repeat(20_000) });
    const event = agyToolEvent({ step_index: 4, state: 'DONE', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 's', ToolName: 't', Arguments: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(2000)])) }, output: 'z'.repeat(20_000) } }, 'c')!;
    expect(crowded.outputCut).toBe(true);
    expect(JSON.stringify(event.detail).length).toBeLessThan(16_000);
    expect((event.detail as Record<string, unknown>).outputCut).toBe(true);
    // a step without tool_info is as it was
    expect(agyToolEvent({ step_index: 5, state: 'DONE', tool_name: 'view_file' }, 'c')!.detail).toEqual({ phase: 'completed', tool: 'view_file', stepType: undefined });
  });
});

describe('ACP (Grok, Hermes): input, output, exit code and diffs kept, bounded', () => {
  const recorder = () => { const events: Reported[] = []; return { events, sink: { event: (e: Reported) => events.push(e) } as unknown as RuntimeSink }; };

  it('keeps the first report’s input for the call’s later reports, and the output and exit code its completion carries', () => {
    const r = recorder(), u = new AcpUpdates(r.sink, () => 'turn', 'Grok');
    u.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'run_terminal_command', status: 'pending', rawInput: { command: 'npm test', timeout: 60 } });
    u.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '34 passed' } }], rawOutput: { exitCode: 0 } });
    expect(r.events.map((e) => e.detail)).toEqual([
      { phase: 'started', tool: 'run_terminal_command', rawInput: { command: 'npm test', timeout: 60 } },
      { phase: 'completed', tool: 'run_terminal_command', rawInput: { command: 'npm test', timeout: 60 }, output: '34 passed', exitCode: 0 },
    ]);
  });

  it('keeps an edit’s diffs from its content, and a string rawOutput when the content has no text', () => {
    const r = recorder(), u = new AcpUpdates(r.sink, () => 'turn', 'Hermes');
    u.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit README.md', kind: 'edit', status: 'completed', locations: [{ path: 'C:\\work\\README.md' }], content: [{ type: 'diff', path: 'C:\\work\\README.md', oldText: 'a\nb', newText: 'a\nc' }] });
    expect(r.events[0]).toMatchObject({ kind: 'change', detail: { toolKind: 'edit', paths: ['C:\\work\\README.md'], diffs: [{ path: 'C:\\work\\README.md', old: 'a\nb', new: 'a\nc' }] } });
    expect(acpCallRecord({ rawOutput: 'done' })).toEqual({ output: 'done' });
    expect(acpCallRecord({ rawOutput: { stdout: 'out', exit_code: 2 } })).toEqual({ output: 'out', exitCode: 2 });
  });

  it('bounds every part: input strings, the output, the diffs’ texts in all', () => {
    const rec = acpCallRecord({ rawInput: { command: 'c'.repeat(5000) }, rawOutput: 'o'.repeat(10_000), content: [{ type: 'diff', path: 'a', oldText: 'x'.repeat(5000), newText: 'y'.repeat(5000) }, { type: 'diff', path: 'b', newText: 'z'.repeat(5000) }] });
    expect((rec.rawInput!.command as string)).toHaveLength(ACP_INPUT + 1);
    expect(rec.output).toHaveLength(ACP_OUTPUT + 1);
    expect(rec.outputCut).toBe(true);
    const kept = rec.diffs!.reduce((n, d) => n + (d.old?.length ?? 0) + (d.new?.length ?? 0), 0);
    expect(kept).toBeLessThanOrEqual(ACP_DIFFS + 4);
    expect(rec.diffs!.map((d) => [d.path, d.cut])).toEqual([['a', true], ['b', true]]);
  });
});

describe('Codex: the app’s own host tools keep their arguments and answer', () => {
  it('bounds the arguments to 400 characters a string and the answer to 2,000', () => {
    expect(hostRecord({ folder: '03 - Projects' })).toEqual({ arguments: { folder: '03 - Projects' } });
    expect(hostRecord(undefined)).toEqual({});
    expect(hostRecord({ text: 't'.repeat(1000) }).arguments!.text).toHaveLength(401);
    expect(hostOutput('3 notes')).toEqual({ output: '3 notes' });
    expect(hostOutput('n'.repeat(3000))).toEqual({ output: `${'n'.repeat(2000)}…`, outputCut: true });
    expect(hostOutput('  ')).toEqual({});
  });

  it('boundText and boundValue keep JSON data only, nested and long values bounded', () => {
    expect(boundText('abc', 2)).toEqual({ text: 'ab…', cut: true });
    expect(boundValue({ a: 'x'.repeat(10), b: [1, 2, { c: 'y' }], f: () => 1, d: { e: { f: { g: 1 } } } }, 4, 24, 3)).toEqual({ a: 'xxxx…', b: [1, 2, { c: 'y' }], d: { e: {} } });
  });
});
