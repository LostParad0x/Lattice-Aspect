import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { testApp, tmpDir } from './helpers.js';
import { AgentService } from '../agents/service.js';
import { claudeNeverSetUp } from '../agents/transcripts.js';

/**
 * Review finding F1 (2026-11-26): Claude Code missing is said as absent (no alarm) only where it looks never set up: the
 * default binary name and no session on disk. A binary that was named, or one that left sessions, has gone missing and
 * is still the alarm it was.
 */
const store = (withSession: boolean) => {
  const root = tmpDir('aos-claude-store-');
  if (withSession) { fs.mkdirSync(path.join(root, 'C--x')); fs.writeFileSync(path.join(root, 'C--x', '11111111-1111-4111-8111-111111111111.jsonl'), '{}\n'); }
  return root;
};

describe('Claude Code not found', () => {
  it('is absent only with the default binary and no session on disk', () => {
    expect(claudeNeverSetUp('claude', { claudeProjects: store(false) })).toBe(true);
    expect(claudeNeverSetUp('claude', { claudeProjects: path.join(tmpDir('aos-claude-none-'), 'missing') })).toBe(true);
    // sessions on disk: it was used here and has gone missing
    expect(claudeNeverSetUp('claude', { claudeProjects: store(true) })).toBe(false);
    // a binary someone named (data/config.json or AGENTIC_OS_CLAUDE_BIN) that is gone
    expect(claudeNeverSetUp('D:\\Tools\\claude.exe', { claudeProjects: store(false) })).toBe(false);
  });

  it('a named binary that is gone still shows as a fault in the list, not as absent', async () => {
    const { ctx, config } = testApp();
    const dirs = { claudeProjects: store(false), codexSessions: tmpDir('aos-codex-'), claudeApp: tmpDir('aos-capp-'), claudeSessions: tmpDir('aos-cses-') };
    const missing = path.join(tmpDir('aos-claude-bin-'), 'claude-gone.exe');
    const agents = new AgentService({ config: { ...config, providers: { ...config.providers, claudeBinary: missing } }, store: ctx.store, providers: ctx.providers }, dirs);
    const live = (await agents.list()).claudeLive;
    expect(live.ok).toBe(false);
    expect(live.absent).toBeUndefined();
    expect(live.error).toBe('Claude CLI not found');
    await ctx.voice?.stop(); await ctx.activity?.stop();
  });
});
