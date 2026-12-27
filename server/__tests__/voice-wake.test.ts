import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIONS, type ActionEnv, type Prepared } from '../voice/actions.js';
import { WAKE_FILE } from '../collab/wake/service.js';

/**
 * Room wake-ups by voice (list 2, 2026-11-23; docs/collab/WAKE.md, "By voice"): "who can wake agents in this project" is
 * answered by the Wake-ups tab's own service, and "pause wake-ups" is prepared, confirmed and then holds; resuming and the
 * agents' switches are not offered by voice. Both are talk-path actions of the collaboration module. The engine is a
 * stand-in answering the one read the service asks; no process, network or real data folder.
 */

const SP = `sp_${'7'.repeat(32)}`;
const PERSON = `pid1_${'A'.repeat(43)}`, DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';

function world(projects: Array<{ projectId: string; name: string }>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-wake-'));
  const collab = {
    projects: () => ({ projects: projects.map((p) => ({ ...p, localName: null, joined: true, ended: false })) }),
    supervisor: {
      request: async (op: string) => (op === 'agents.wake.rules'
        ? { ok: true, agents: [{ ref: { personId: PERSON, deviceId: DEVICE, localAgentId: 'scout-1' }, label: 'Scout', runtime: 'claude', termsSet: true, paused: false, discussion: true, scopes: ['project'], membersGrant: null, personGrants: 0 }] }
        : { ok: false, code: 'not-open', message: 'Not open.' }),
      on: () => () => undefined,
    },
    table: { get: () => undefined },
    feed: { change: () => undefined },
    onStop: () => undefined,
  };
  const ctx = {
    collab, config: { dataDir },
    agents: { managed: { get: (id: string) => { if (id !== 'scout-1') throw new Error('not found'); return { id, key: 'k', provider: 'claude', config: { model: 'm', policy: 'review', trustRuntime: false } }; } } },
    store: { appendEvent: () => undefined },
  };
  const env = { ctx, ui: {}, navigate: async () => ({ ok: true }), callUsage: () => ({}) } as unknown as ActionEnv;
  return { env, dataDir };
}
const action = (name: string) => ACTIONS.find((a) => a.name === name)!;

describe('room wake-ups by voice', () => {
  it('are two talk-path actions of Shared projects: reading who can wake, and pausing; nothing resumes or switches by voice', () => {
    for (const name of ['wake_rules', 'pause_wake_ups']) expect(action(name)).toMatchObject({ module: 'collaboration', talk: true });
    expect(action('wake_rules').risk).toBe('read');
    expect(action('pause_wake_ups').risk).toBe('standard');
    expect(ACTIONS.some((a) => /resume_wake|wake_members|wake_switch/.test(a.name))).toBe(false);
  });

  it('who can wake agents in this project, then pause wake-ups: prepared, confirmed, held, and said', async () => {
    const { env, dataDir } = world([{ projectId: SP, name: 'Field notes' }]);
    const read = await action('wake_rules').run(env, { project: 'field notes' } as never);
    expect(read).toMatchObject({ status: 'answer', data: { project: 'Field notes', paused: false, agents: [{ name: 'Scout', wakers: 'Woken by your messages that name it.', membersSwitch: false }] } });
    expect((read as { say: string }).say).toContain('Scout: Woken by your messages that name it.');
    const prepared = await action('pause_wake_ups').run(env, {} as never) as Prepared;
    expect(prepared).toMatchObject({ kind: 'prepared', summary: 'Pause wake-ups in Field notes', risk: 'standard' });
    // nothing changed until the owner confirms
    expect(fs.existsSync(path.join(dataDir, WAKE_FILE))).toBe(false);
    expect(await prepared.execute('confirm-1')).toMatchObject({ status: 'done', say: 'Wake-ups are paused in Field notes. Resume them on its Wake-ups tab.' });
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, WAKE_FILE), 'utf8')).projects[SP].paused).toBe(true);
    expect(await action('pause_wake_ups').run(env, {} as never)).toMatchObject({ status: 'refused', say: 'Wake-ups are already paused in Field notes.' });
    expect(await action('wake_rules').run(env, {} as never)).toMatchObject({ status: 'answer', say: 'Wake-ups are paused in Field notes: nothing wakes your agents there.' });
  });

  it('with no shared project, or two and no name, it says so or asks which', async () => {
    expect(await action('wake_rules').run(world([]).env, {} as never)).toMatchObject({ status: 'refused' });
    const two = world([{ projectId: SP, name: 'Field notes' }, { projectId: `sp_${'8'.repeat(32)}`, name: 'Harbour' }]);
    expect(await action('pause_wake_ups').run(two.env, {} as never)).toMatchObject({ status: 'clarify' });
  });
});
