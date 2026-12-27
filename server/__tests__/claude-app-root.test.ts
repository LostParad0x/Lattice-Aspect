import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { testApp, tmpDir } from './helpers.js';
import { appOrgDir, appRecord, cliId, localId, writeAppRecord } from './app-fixture.js';
import { AgentService } from '../agents/service.js';
import { defaultClaudeAppDirs } from '../agents/transcripts.js';

/**
 * The Claude desktop app moved its data to %LOCALAPPDATA%\Claude-Data\claude_<id> (found on 2026-11-03). An ended
 * desktop conversation whose index is only there must still read as the app's: no headless Continue, and a resume
 * command that forks (the 2026-10-02 rule), never a second writer to the app's conversation.
 */
it('an ended desktop conversation found through Claude-Data gets no Continue and a --fork-session command', async () => {
  const base = tmpDir('aos-claude-root-');
  const local = path.join(base, 'Local'), project = path.join(base, 'project'), projects = path.join(base, 'claude-projects');
  fs.mkdirSync(project, { recursive: true });
  const index = path.join(local, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code-sessions');
  writeAppRecord(appOrgDir(index), `${localId(7)}.json`, appRecord(7, { title: 'Desktop conversation' }));
  const sid = cliId(7), dir = path.join(projects, 'desktop-sessions');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'custom-title', customTitle: 'Transcript title' },
    { type: 'user', cwd: project, entrypoint: 'claude-desktop', timestamp: '2026-10-02T03:00:00Z', message: { role: 'user', content: 'Plan the release' } },
    { type: 'assistant', cwd: project, entrypoint: 'claude-desktop', timestamp: '2026-10-02T03:00:05Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Here is the plan.' }] } },
  ];
  fs.writeFileSync(path.join(dir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const { ctx } = testApp();
  const dirs = { claudeProjects: projects, codexSessions: path.join(base, 'codex'), claudeApp: defaultClaudeAppDirs('win32', { LOCALAPPDATA: local }), claudeSessions: path.join(base, 'claude-sessions') };
  expect(dirs.claudeApp?.[0]).toBe(index);
  const svc = new AgentService({ config: ctx.config, store: ctx.store, providers: ctx.providers }, dirs, async () => []);
  const agent = await svc.get('claude', sid);
  expect(agent.app).toMatchObject({ sessionId: localId(7), current: true });
  expect(agent.origin).toBe('claude-desktop');
  expect(agent.send.map((s) => s.mode)).not.toContain('continue');
  expect(agent.terminalCommand).toBe(`claude --resume ${sid} --fork-session`);
  expect(agent.canOpenTerminal).toBe(false);
});
