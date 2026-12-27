import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcpUpdates } from '../agents/managed/acp-turn.js';
import { ChatStreamParser } from '../agents/managed/local-client.js';
import type { RuntimeSink } from '../agents/managed/contract.js';

// Text really streams on every runtime (package A of the speed work, 2026-11-12): each runtime's own unit of reply text is
// handed to the service as a text event the moment the adapter reads it, never gathered first. The parsers that stand
// alone are driven here; the three whose mapping lives inside their turn (Claude, Codex, Gemini) are read from their source,
// beside their stand-in tests (managed-runtime-fixture.ts, nebula-runtime.test.ts). Cursor's whole run is in
// cursor-runtime.test.ts. Nothing here starts a runtime.

function recorder() {
  const out: Array<{ kind: string; text: string; itemId?: string; at: number }> = [], completed: string[] = [];
  let n = 0;
  const sink = { event: (e: { kind: string; text: string; itemId?: string }) => { out.push({ ...e, at: n++ }); }, messageCompleted: (id: string) => { completed.push(id); } } as unknown as RuntimeSink;
  return { sink, out, completed, texts: () => out.filter((e) => e.kind === 'text').map((e) => e.text) };
}

describe('every runtime streams its reply text (package A)', () => {
  it('Grok and Local Hermes (ACP): each agent_message_chunk is one text event at once, one item per run of them', () => {
    const r = recorder(), acp = new AcpUpdates(r.sink, () => 'turn', 'Grok');
    for (const text of ['Hel', 'lo ', 'there']) { acp.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); expect(r.texts().at(-1)).toBe(text); }
    acp.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' });
    acp.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
    expect(r.texts()).toEqual(['Hel', 'lo ', 'there', 'Done.']);
    expect(new Set(r.out.filter((e) => e.kind === 'text').map((e) => e.itemId))).toEqual(new Set(['msg-1', 'msg-2']));
    expect(r.completed).toEqual(['msg-1']);
  });

  it('Local Strata (an OpenAI-compatible server): each SSE content delta reaches the turn as it is read, across chunk boundaries', () => {
    const seen: string[] = [], parser = new ChatStreamParser((d) => seen.push(d));
    const line = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    parser.push(line('Thinking ') + line('it '));
    expect(seen).toEqual(['Thinking ', 'it ']);
    const third = line('over.');
    parser.push(third.slice(0, 20));
    expect(seen).toHaveLength(2);
    parser.push(third.slice(20) + 'data: [DONE]\n\n');
    expect(seen).toEqual(['Thinking ', 'it ', 'over.']);
    expect(parser.result().content).toBe('Thinking it over.');
  });


  it('Claude, Codex and Gemini hand each native delta to the service as it is read (their mapping, read from the source)', () => {
    const src = (file: string) => fs.readFileSync(path.join(__dirname, '..', 'agents', 'managed', file), 'utf8');
    const claude = src('claude.ts');
    // partial messages asked for, and each stream_event text_delta becomes a text event in the same loop step
    expect(claude).toMatch(/includePartialMessages: true/);
    expect(claude).toMatch(/m\.event\?\.delta\?\.type === 'text_delta'\) \{[\s\S]{0,200}?sink\.event\(\{ kind: 'text', text: m\.event\.delta\.text/);
    // the whole message is used only when nothing streamed (a build or a turn without partial messages)
    expect(claude).toMatch(/if \(!streamed\) \{/);
    expect(src('codex.ts')).toMatch(/message\.method === 'item\/agentMessage\/delta'\) \{[\s\S]{0,200}?sink\.event\(\{ kind: 'text', text: String\(p\.delta/);
    expect(src('antigravity.ts')).toMatch(/typeof s\.text_delta === 'string' && s\.text_delta\) sink\.event\(\{ kind: 'text', text: s\.text_delta/);
  });
});
