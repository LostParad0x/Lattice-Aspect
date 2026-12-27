import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { COMMAND_UNCONFINED, NO_COMMAND_RESTRICTED, NO_COMMAND_REVIEW, strataStandardOptions } from '@shared/strata-tools';
import { useApp } from '../../store';
import { StrataCommands, configFrom, draftOf, draftUnchanged, newDraft, settledNotes, strataAccessNote, strataStandard } from '../permissions';
import { permForModel } from '../runtime-limit';

/** Local · Strata's command tool in the permissions editor (2026-11-11, the owner: "Yes"): Standard Local is a Strata mode of its
 * own, never taken for Hermes; the sentences say why there is no command tool where there is none, and what cannot be held
 * where there is one; the ceiling is Agentic OS's own default until the owner sets another. */
const withDefaults = (agentDefaults: unknown) => useApp.setState({ ws: { preferences: { reducedMotion: 'system', ...(agentDefaults ? { agentDefaults } : {}) } } as never });
afterEach(() => { useApp.setState({ ws: undefined as never }); });
const esc = (s: string) => s.replace(/'/g, '&#x27;');
const base = { model: 'strata:m' };

describe('a Strata draft in Standard Local', () => {
  it('is said to be Strata, writes no localRuntime, and round-trips unchanged; Hermes stays Hermes', () => {
    const stored = { model: 'strata:m', policy: 'workspace' as const, access: 'standard' as const, network: 'on' as const, approvals: 'trusted' as const, commandMinutes: 10, trustRuntime: true as const };
    const d = draftOf('local', stored, true);
    expect(d).toMatchObject({ access: 'standard', localRuntime: 'strata', commandMinutes: 10, network: 'on', approvals: 'trusted' });
    expect(strataStandard('local', d)).toBe(true);
    const c = configFrom('local', base, d);
    expect(c).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted', commandMinutes: 10 });
    expect(c).not.toHaveProperty('localRuntime');
    expect(draftUnchanged('local', stored, d)).toBe(true);
    // an existing Project Restricted Strata draft is exactly as before: no new keys
    const old = draftOf('local', { model: 'strata:m', policy: 'workspace', access: 'restricted', trustRuntime: true }, true);
    expect(old).not.toHaveProperty('localRuntime');
    expect(old).not.toHaveProperty('commandMinutes');
    // Hermes: its Standard Local writes localRuntime hermes as before
    const hermes = draftOf('local', { model: 'hermes:default', policy: 'workspace', access: 'standard', localRuntime: 'hermes', network: 'on', trustRuntime: true }, true);
    expect(hermes).not.toHaveProperty('localRuntime');
    expect(configFrom('local', { model: 'hermes:default' }, hermes).localRuntime).toBe('hermes');
  });

  it('a new user\'s Strata agent starts in Project Restricted; the owner\'s starting point starts it in Standard Local, Trusted, said to be Strata', () => {
    withDefaults(undefined);
    expect(newDraft('local')).toMatchObject({ access: 'restricted', network: 'off', approvals: 'ask' });
    expect(newDraft('local')).not.toHaveProperty('localRuntime');
    withDefaults({ access: 'standard', network: 'on', approvals: 'trusted' });
    const d = newDraft('local');
    expect(d).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted', localRuntime: 'strata' });
    expect(configFrom('local', base, d)).not.toHaveProperty('localRuntime');
    // a Hermes model's draft is Hermes's
    expect(newDraft('local', { localRuntime: 'hermes', network: 'on' })).not.toHaveProperty('localRuntime');
  });

  it('keeps its model server when its permissions change (list 3 real use, 2026-11-23: Add it to my team, then Edit and Standard Local dropped it)', () => {
    // the configuration Add it to my team gave a real Qwen3.5-4B agent on the trial copy, as stored
    const stored = { model: 'strata:qwen3.5-4b', policy: 'review' as const, trustRuntime: true as const, access: 'restricted' as const, localEndpoint: 'profile-c7133e77', accessContract: 2 };
    const d = draftOf('local', stored, true);
    expect(draftUnchanged('local', stored, d)).toBe(true);
    const wider = configFrom('local', stored, { ...d, role: 'edit', access: 'standard', localRuntime: 'strata' });
    expect(wider).toMatchObject({ policy: 'workspace', access: 'standard', localEndpoint: 'profile-c7133e77' });
    expect(configFrom('local', stored, { ...d, role: 'edit' }).localEndpoint).toBe('profile-c7133e77');
    // never carried to a Hermes agent, nor to another runtime, nor invented where there was none
    expect(configFrom('local', { model: 'hermes:default', localEndpoint: 'profile-c7133e77' }, draftOf('local', { model: 'hermes:default', policy: 'workspace', access: 'standard', localRuntime: 'hermes', trustRuntime: true }, true))).not.toHaveProperty('localEndpoint');
    expect(configFrom('claude', { model: 'sonnet', localEndpoint: 'profile-c7133e77' }, draftOf('claude', { model: 'sonnet', policy: 'review', access: 'restricted', trustRuntime: true }, true))).not.toHaveProperty('localEndpoint');
    expect(configFrom('local', base, d)).not.toHaveProperty('localEndpoint');
  });

  it('Standard Local moving the network from Off to On is said in the panel, with why, before Apply (list 3 real use, F6)', () => {
    // the cause: Standard Local offers a Strata agent no Off (its commands run as you, unconfined), so the editor settles
    // the draft onto On; until now nothing in the panel said it had moved
    const options = strataStandardOptions();
    expect(options.network.find((c) => c.value === 'off')?.available).toBe(false);
    expect(settledNotes({ network: 'off', approvals: 'ask' }, { network: 'on' }, options)).toEqual(['Network is now On, not Off: Its commands run as you with no sandbox, so the app can\'t keep a Standard Local Strata agent offline. Choose Project Restricted for an offline one.']);
    // nothing moved, nothing said
    expect(settledNotes({ network: 'on', approvals: 'ask' }, {}, options)).toEqual([]);
  });

  it('a team form keeps a Strata Standard Local draft for a Strata model, and resets it for a Hermes one', () => {
    withDefaults({ access: 'standard', network: 'on', approvals: 'trusted' });
    const d = newDraft('local');
    expect(permForModel('local', 'strata:m', d)).toBe(d);
    expect(permForModel('local', 'hermes:default', d)).not.toHaveProperty('localRuntime');
  });
});

describe('the sentences of each mode and role', () => {
  it('Project Restricted and Review say why there is no command tool; a role that writes in Standard Local says what cannot be held', () => {
    expect(strataAccessNote({ access: 'restricted', role: 'edit', approvals: 'scoped' })).toContain(NO_COMMAND_RESTRICTED);
    // below Trusted a reviewer has no command tool; set to Trusted it has every tool of its Edit role (2026-11-12)
    expect(strataAccessNote({ access: 'standard', role: 'review', approvals: 'scoped', localRuntime: 'strata' })).toContain(NO_COMMAND_REVIEW);
    expect(strataAccessNote({ access: 'standard', role: 'review', approvals: 'trusted', localRuntime: 'strata' })).toContain('without asking (Trusted, which gives it every tool of the Edit role in the Review role too)');
    const edit = strataAccessNote({ access: 'standard', role: 'edit', approvals: 'ask', localRuntime: 'strata' });
    expect(edit).toContain('each after your approval');
    expect(edit).toContain(COMMAND_UNCONFINED);
    expect(edit).toContain('each after your approval, shown in full exactly as it will run');
    // what the job does not hold is said where the turn's end is (review M3)
    expect(edit).toMatch(/When a reply is stopped or fails, the app ends everything its commands started\. When a reply ends normally, programs a command left running keep going, and you can stop them in Unfinished programs\. Anything a command hands to another program keeps running after the reply: a program started through the Task Scheduler, a service, WMI or COM/);
    expect(edit).not.toMatch(/outlives|every process/);
    expect(strataAccessNote({ access: 'standard', role: 'test', approvals: 'trusted', localRuntime: 'strata' })).toContain('without asking (Trusted)');
  });

  it('Commands: the ceiling with its default and where it is set; no section where there is no command tool (the why is in Filesystem access)', () => {
    const d = draftOf('local', { model: 'strata:m', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true }, true);
    const html = renderToStaticMarkup(createElement(StrataCommands, { value: d, onChange: () => undefined }));
    expect(html).toContain('Commands');
    expect(html).toContain(esc('never runs longer than the limit here. 0 means no limit.'));
    expect(html).toMatch(/type="number"[^>]*value="30"/);
    expect(renderToStaticMarkup(createElement(StrataCommands, { value: { ...d, commandMinutes: 0 }, onChange: () => undefined }))).toContain('(no ceiling)');
    expect(renderToStaticMarkup(createElement(StrataCommands, { value: { ...d, role: 'review' }, onChange: () => undefined }))).toBe('');
    // a Trusted reviewer has run_command (every tool in every role, 2026-11-12), so its ceiling is shown
    expect(renderToStaticMarkup(createElement(StrataCommands, { value: { ...d, role: 'review', approvals: 'trusted' }, onChange: () => undefined }))).toContain('Commands');
    expect(renderToStaticMarkup(createElement(StrataCommands, { value: { ...d, access: 'restricted', localRuntime: undefined }, onChange: () => undefined }))).toBe('');
  });
});
