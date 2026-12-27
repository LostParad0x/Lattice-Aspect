import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod/v3';
import { call } from '../../../__tests__/helpers.js';
import { COLLAB_BINDING_CODES, COLLAB_BINDING_CODES_2, COLLAB_BINDING_CODES_3, COLLAB_OPS, collabEventSchema } from '../../../../shared/collab/ipc.js';
import { SYNC_STATES } from '../../../../shared/collab/sync.js';
import {
  COLLAB_API_CODES, COLLAB_DURABILITY_LABEL, COLLAB_ENGINE_ERROR_CODES, COLLAB_NET_REASONS, COLLAB_PROJECT_STATES, COLLAB_PROJECT_STATE_LABEL,
} from '../../../../shared/collab/api.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { COLLAB_REFUSAL } from '../../service.js';
import { SIDE_TABLE_FILE } from '../store.js';
import { ENGINE_ERROR_TEXT, NET_REASON_TEXT, durabilityLabel, stateLabel } from '../view.js';
import { fixture, invitationFor, rk, until } from './standin.js';

/**
 * The follow-on to the engine binding's and the session layer's second fix passes (docs/collab/progress/2E.md,
 * "Follow-on"): every code, state and option those passes added, as the service now answers it. One case per item of the
 * brief, against the stand-in engine (the supervisor's test seam), and one that reads the engine's schemas so a code or
 * state added there later fails here instead of falling through to a generic answer.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only; every service stopped
 * after each test (standin.ts); each test has its own time limit.
 */

const T = 20_000;
const pid = (c: string) => `sp_${c.repeat(32)}`;
const device = () => createDeviceKey(cryptoRandom).deviceId;

/** The enum values a zod schema's tree holds under `key`, wherever it sits (unions, objects, arrays, extensions). */
function enumsAt(schema: ZodTypeAny, key: string, out = new Set<string>(), seen = new Set<unknown>()): Set<string> {
  if (!schema || seen.has(schema)) return out;
  seen.add(schema);
  const def = (schema as { _def: Record<string, unknown> })._def;
  const name = def.typeName as string;
  if (name === 'ZodObject') {
    const shape = (schema as unknown as { shape: Record<string, ZodTypeAny> }).shape;
    for (const [k, v] of Object.entries(shape)) {
      const inner = (v as { _def: { typeName: string; innerType?: ZodTypeAny } })._def;
      const base = inner.typeName === 'ZodNullable' || inner.typeName === 'ZodOptional' || inner.typeName === 'ZodDefault' ? inner.innerType! : v;
      if (k === key && (base as { _def: { typeName: string } })._def.typeName === 'ZodEnum') for (const o of (base as unknown as { options: string[] }).options) out.add(o);
      enumsAt(v, key, out, seen);
    }
  } else if (name === 'ZodDiscriminatedUnion' || name === 'ZodUnion') {
    const options = (def.options instanceof Map ? [...(def.options as Map<unknown, ZodTypeAny>).values()] : def.options) as ZodTypeAny[];
    for (const o of options) enumsAt(o, key, out, seen);
  } else if (name === 'ZodArray') enumsAt(def.type as ZodTypeAny, key, out, seen);
  else if (name === 'ZodNullable' || name === 'ZodOptional' || name === 'ZodDefault') enumsAt(def.innerType as ZodTypeAny, key, out, seen);
  return out;
}

describe('item 4: every code and state the engine\'s schemas can produce has its own entry', () => {
  it('reads the refusal codes, durability values and network modes from shared/collab/ipc.ts and the states from shared/collab/sync.ts', () => {
    // the refusal codes, read from every op's answer schema: each has its own row in the service's table and an API code
    const codes = new Set<string>();
    for (const op of Object.values(COLLAB_OPS)) enumsAt(op.result as ZodTypeAny, 'code', codes);
    // later packages (documents, the room, and those after) answer with codes of their own, mapped by their own routes:
    // this table is the binding's, so every binding code must be one the schemas produce, and each has its row
    const binding = [...COLLAB_BINDING_CODES, ...COLLAB_BINDING_CODES_2, ...COLLAB_BINDING_CODES_3];
    expect(binding.filter((code) => !codes.has(code))).toEqual([]);
    for (const code of binding) {
      const row = (COLLAB_REFUSAL as Record<string, [string, number]>)[code];
      expect(row, `the service maps the engine's refusal "${code}"`).toBeDefined();
      expect([...COLLAB_API_CODES, 'BAD_REQUEST']).toContain(row![0]);
    }
    // the second fix pass's three have their own codes, not ENGINE_FAILED
    expect(COLLAB_REFUSAL['key-reused']).toEqual(['KEY_REUSED', 409]);
    expect(COLLAB_REFUSAL['in-doubt']).toEqual(['IN_DOUBT', 409]);
    expect(COLLAB_REFUSAL['devices-stranded']).toEqual(['DEVICES_STRANDED', 409]);
    // and the third fix pass's: a repeated invite is the service's own ALREADY_SHOWN, never ENGINE_FAILED
    expect(COLLAB_REFUSAL['already-shown']).toEqual(['ALREADY_SHOWN', 409]);

    // durability, from the commands answer and the command-state event: each has words, `reconcile` "may have been accepted"
    const durability = enumsAt(COLLAB_OPS['project.commands'].result as ZodTypeAny, 'durability');
    enumsAt(collabEventSchema as unknown as ZodTypeAny, 'durability', durability);
    expect(durability.has('reconcile')).toBe(true);
    for (const d of durability) {
      expect(COLLAB_DURABILITY_LABEL[d as keyof typeof COLLAB_DURABILITY_LABEL], `words for "${d}"`).toBeTruthy();
      expect(durabilityLabel(d)).not.toBe(d);
    }
    expect(durabilityLabel('reconcile')).toMatch(/^May have been accepted/);

    // states: every replica state in sync.ts and the host's own are in the page's wording table; too-large among them
    for (const s of [...SYNC_STATES, 'hosting', 'read-only', 'closed']) {
      expect(COLLAB_PROJECT_STATES).toContain(s);
      expect(COLLAB_PROJECT_STATE_LABEL[s as keyof typeof COLLAB_PROJECT_STATE_LABEL], `words for "${s}"`).toBeTruthy();
      expect(stateLabel(s)).not.toBe(s);
    }
    expect(stateLabel('too-large')).toBe('This project is larger than this device accepts');

    // network modes from net.status and net-state, and the reasons the engine names: each has a sentence
    const modes = enumsAt(COLLAB_OPS['net.status'].result as ZodTypeAny, 'mode');
    enumsAt(collabEventSchema as unknown as ZodTypeAny, 'mode', modes);
    expect([...modes].sort()).toEqual(['lan', 'off', 'relay-only']);
    for (const r of [...modes, ...COLLAB_NET_REASONS]) expect((NET_REASON_TEXT as Record<string, string>)[r], `a sentence for "${r}"`).toBeTruthy();
    expect(NET_REASON_TEXT['dial-only']).toMatch(/Connecting out/);

    // the engine's collab-error codes (a free code in the schema, so listed in api.ts): each has a sentence
    for (const c of ['engine-fault', 'restart-failed', 'end-unrecorded', 'forget-unfinished']) expect(COLLAB_ENGINE_ERROR_CODES).toContain(c);
    for (const c of COLLAB_ENGINE_ERROR_CODES) expect(ENGINE_ERROR_TEXT[c]).toMatch(/\.$/);
  });
});

describe('item 1: the binding\'s three new refusals', () => {
  it('key-reused: the engine\'s refusal and the service\'s own key check are a 409 KEY_REUSED, nothing done', async () => {
    const f = await fixture();
    await f.identity();
    const one = await f.local('One'), two = await f.local('Two');
    // the engine refuses the key (another body under it, as after a service restart)
    f.world.overrides.set('project.create', () => ({ ok: false, code: 'key-reused', message: 'That request key was already used for another request; nothing was done.' }));
    const refused = await f.act('POST', '/api/collab/projects', { localProjectId: one.id, requestKey: rk() });
    expect([refused.status, refused.json.code]).toEqual([409, 'KEY_REUSED']);
    expect(fs.existsSync(path.join(f.config.dataDir, SIDE_TABLE_FILE))).toBe(false);
    f.world.overrides.delete('project.create');
    // the service's own: the same key with a different body is refused before the engine is asked
    const key = rk();
    expect((await f.act('POST', '/api/collab/projects', { localProjectId: one.id, requestKey: key })).status).toBe(200);
    const creates = f.world.opsOf('project.create').length;
    const again = await f.act('POST', '/api/collab/projects', { localProjectId: two.id, requestKey: key });
    expect([again.status, again.json.code]).toEqual([409, 'KEY_REUSED']);
    expect(f.world.opsOf('project.create').length).toBe(creates);
  }, T);

  it('in-doubt on a share: settled by reading the list; found is the share\'s answer, absent says not made, unreadable says it could not tell; never asked again', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local('Orchard');
    f.world.overrides.set('project.create', () => ({ ok: false, code: 'in-doubt', message: 'The first request with this key began and was never recorded as finished.' }));
    // not made: nothing with that name exists
    const notMade = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect([notMade.status, notMade.json.code, notMade.json.inDoubt]).toEqual([409, 'IN_DOUBT', { request: 'share', outcome: 'not-made', projectId: null }]);
    expect(notMade.json.error).toMatch(/nothing was made/);
    expect(f.world.opsOf('project.create')).toHaveLength(1);
    // could not tell: the list cannot be read
    f.world.overrides.set('project.list', () => ({ ok: false, code: 'failed', message: 'The engine could not do that.' }));
    const unknown = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect([unknown.status, unknown.json.inDoubt?.outcome]).toEqual([409, 'unknown']);
    expect(unknown.json.error).toMatch(/could not tell/);
    f.world.overrides.delete('project.list');
    // made: the engine's start finished the creation; the hosted project with that name nobody claims is this one
    const made = pid('a');
    f.world.projects.set(made, { projectId: made, role: 'host', label: 'Orchard', active: true, open: true, state: 'hosting', members: 1, peers: [], pending: 0, ended: null });
    const key = rk();
    const found = await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: key });
    expect(found.status).toBe(200);
    expect(found.json).toMatchObject({ projectId: made, localProjectId: local.id, role: 'host', recovered: true });
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records).toEqual([expect.objectContaining({ sharedProjectId: made, localProjectId: local.id, requestKey: key })]);
    // three requests, three asks: none was sent to the engine a second time
    expect(f.world.opsOf('project.create')).toHaveLength(3);
  }, T);

  it('in-doubt on an invitation and a join: the invitation is never usable; a join the engine lists is finished, one it does not is not made', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    f.world.overrides.set('project.invite', () => ({ ok: false, code: 'in-doubt', message: 'The invitation made with this key was made before the engine restarted, and its text was not kept.' }));
    const inv = await f.act('POST', `/api/collab/projects/${shared.projectId}/invitations`, { role: 'viewer', route: { kind: 'lan', addresses: ['192.168.1.20'] }, requestKey: rk() });
    expect([inv.status, inv.json.code, inv.json.inDoubt]).toEqual([409, 'IN_DOUBT', { request: 'invite', outcome: 'not-made', projectId: shared.projectId }]);
    expect(inv.json.error).toMatch(/Make a new invitation/);
    expect(f.world.opsOf('project.invite')).toHaveLength(1);
    expect((await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}/invitations`)).json.invitations).toEqual([]);

    f.world.overrides.set('project.join', () => ({ ok: false, code: 'in-doubt', message: 'The first request with this key began and was never recorded as finished.' }));
    const lost = invitationFor({ label: 'Lost' });
    const notMade = await f.act('POST', '/api/collab/join', { text: lost.text, destination: { kind: 'new', name: 'Lost', folder: path.join(f.root, 'lost') }, requestKey: rk() });
    expect([notMade.status, notMade.json.inDoubt]).toEqual([409, { request: 'join', outcome: 'not-made', projectId: lost.payload.projectId }]);
    expect(f.ctx.store.state.projects.some((p) => p.name === 'Lost')).toBe(false);
    // the engine's list holds the project the invitation names: the join was made, and its local side is made now
    const kept = invitationFor({ label: 'Kept' });
    f.world.projects.set(kept.payload.projectId, { projectId: kept.payload.projectId, role: 'replica', label: 'Kept', active: true, open: true, state: 'connecting', members: 0, peers: [], pending: 0, ended: null });
    const folder = path.join(f.root, 'kept');
    const made = await f.act('POST', '/api/collab/join', { text: kept.text, destination: { kind: 'new', name: 'Kept', folder }, requestKey: rk() });
    expect(made.status).toBe(200);
    expect(made.json).toMatchObject({ projectId: kept.payload.projectId, state: 'connecting', recovered: true });
    expect(f.ctx.store.state.projects.find((p) => p.id === made.json.localProjectId)).toMatchObject({ name: 'Kept' });
    expect(f.world.opsOf('project.join')).toHaveLength(2);
  }, T);

  it('devices-stranded: the devices go to the page; the forget goes through only with `strand` naming them all', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const [d1, d2] = [device(), device()];
    f.world.projects.get(shared.projectId)!.strandable = [d1, d2];
    const first = await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId });
    expect([first.status, first.json.code, first.json.devices]).toEqual([409, 'DEVICES_STRANDED', [d1, d2]]);
    const partly = await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId, strand: [d1] });
    expect(partly.json.code).toBe('DEVICES_STRANDED');
    expect((await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).status).toBe(200);
    // a strand entry that is not a device id is refused by the body's schema
    expect((await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId, strand: ['not-a-device'] })).status).toBe(400);
    const done = await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId, strand: [d1, d2] });
    expect(done.json).toEqual({ projectId: shared.projectId, forgotten: true, localProjectId: local.id, deferred: false, note: null });
    expect(f.world.opsOf('project.forget').map((o) => o.body.strand ?? null)).toEqual([null, [d1], [d1, d2]]);
  }, T);
});

describe('item 2: a forget whose removal waits for the next start', () => {
  it('says so, leaves the list at once, keeps the record marked until the engine confirms after a start', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    f.world.held.add(shared.projectId);
    const r = await f.act('POST', `/api/collab/projects/${shared.projectId}/forget`, { confirm: shared.projectId });
    expect(r.json).toMatchObject({ projectId: shared.projectId, forgotten: false, deferred: true, localProjectId: local.id });
    expect(r.json.note).toMatch(/still in use/);
    const records = () => JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records as Array<{ sharedProjectId: string; forgetting?: boolean }>;
    expect(records()).toEqual([expect.objectContaining({ sharedProjectId: shared.projectId, forgetting: true })]);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.projects).toEqual([]);
    expect((await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).status).toBe(404);
    // a start while the folder is still held: the engine says it could not finish; the record stays, still unlisted
    let run = f.world.run;
    f.world.crash();
    await until(() => f.world.run === run + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    await until(() => f.world.opsOf('project.forget').some((o) => o.run === run + 1), 3000, 'the forget asked again after the start');
    expect(records()).toEqual([expect.objectContaining({ forgetting: true })]);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.projects).toEqual([]);
    // the folder let go: the next start finishes it, and the record goes once the engine confirms
    f.world.held.delete(shared.projectId);
    run = f.world.run;
    f.world.crash();
    await until(() => f.world.run === run + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    await until(() => records().length === 0, 3000, 'the record removed after the engine confirmed');
    expect(f.world.projects.has(shared.projectId)).toBe(false);
    expect(f.ctx.store.state.projects.some((p) => p.id === local.id)).toBe(true);
  }, T);
});

describe('items 3 and 5: an ended project', () => {
  it('stays listed as ended with its reason and Forget; opening it answers that state, not a failure; its commands stay readable', async () => {
    const f = await fixture();
    await f.identity();
    const removed = pid('b');
    const reconcile = { seq: 1, commandKey: 'ck-1', type: 'note.add', durability: 'reconcile', code: 'too-old', createdAt: 1, attempts: 2 };
    f.world.projects.set(removed, { projectId: removed, role: 'replica', label: 'Gone', active: false, open: false, state: 'access-removed', members: 0, peers: [], pending: 0, ended: { state: 'access-removed', code: 'access-removed', at: 5 }, commands: [reconcile] });
    // the engine says so; the status it is read with refuses (not open) and the list carries the end
    f.world.emit({ event: 'sync-state', projectId: removed, role: 'replica', state: 'access-removed', joined: true, code: 'access-removed' } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.projects.some((p: { ended: unknown }) => p.ended), 3000, 'the end in the list');
    const listed = (await call(f.app, 'GET', '/api/collab/projects')).json.projects.find((p: { projectId: string }) => p.projectId === removed);
    expect(listed).toMatchObject({ state: 'access-removed', ended: { state: 'access-removed' }, endedAction: 'forget' });
    expect(listed.endedReason).toMatch(/access to this project was removed/);
    const opened = await f.act('POST', `/api/collab/projects/${removed}/open`, {});
    expect(opened.status).toBe(200);
    expect(opened.json).toMatchObject({ projectId: removed, opened: false, state: 'access-removed', endedAction: 'forget', ended: { state: 'access-removed' } });
    // known ended in the view: the engine is not asked to open it
    expect(f.world.opsOf('project.open')).toHaveLength(0);
    // item 5: its commands are answered from the engine's store, `reconcile` with its words
    const commands = await call(f.app, 'GET', `/api/collab/projects/${removed}/commands`);
    expect(commands.status).toBe(200);
    expect(commands.json.commands).toEqual([{ ...reconcile, label: 'May have been accepted: check the project before doing it again' }]);

    // a project the view still thinks open, ended in the engine since: the refusal is read as the ended state
    const late = pid('c');
    f.world.projects.set(late, { projectId: late, role: 'replica', label: 'Late', active: true, open: true, state: 'connecting', members: 0, peers: [], pending: 0, ended: null });
    f.world.emit({ event: 'sync-state', projectId: late, role: 'replica', state: 'connecting', joined: false, code: null } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${late}`)).json.open === true, 3000, 'the project in the view');
    Object.assign(f.world.projects.get(late)!, { open: false, active: false, ended: { state: 'invitation-expired', code: null, at: 9 } });
    const lateOpen = await f.act('POST', `/api/collab/projects/${late}/open`, {});
    expect(lateOpen.status).toBe(200);
    expect(lateOpen.json).toMatchObject({ opened: false, state: 'invitation-expired', stateLabel: 'Invitation expired', endedAction: 'forget' });
    expect(lateOpen.json.endedReason).toMatch(/join with a new invitation, or forget it/);
    // a left (closed) project's commands are answered too
    expect((await call(f.app, 'GET', `/api/collab/projects/${late}/commands`)).status).toBe(200);
  }, T);
});

describe('item 4: too-large and reconcile reach the view as named values', () => {
  it('a replica stopped as too large shows its words; a command that may have been accepted says so', async () => {
    const f = await fixture();
    await f.identity();
    const big = pid('d');
    f.world.projects.set(big, { projectId: big, role: 'replica', label: 'Big', active: true, open: true, state: 'too-large', members: 2, peers: [], pending: 1, ended: null });
    f.world.emit({ event: 'sync-state', projectId: big, role: 'replica', state: 'too-large', joined: true, code: 'copy-too-large' } as never);
    f.world.emit({ event: 'command-state', projectId: big, commandKey: 'ck-9', durability: 'reconcile', code: 'too-old' } as never);
    await until(async () => (await call(f.app, 'GET', `/api/collab/projects/${big}`)).json.state === 'too-large', 3000, 'the state in the view');
    const detail = (await call(f.app, 'GET', `/api/collab/projects/${big}`)).json;
    expect(detail).toMatchObject({ state: 'too-large', stateLabel: 'This project is larger than this device accepts', ended: null });
    expect(detail.durability).toEqual([expect.objectContaining({ commandKey: 'ck-9', durability: 'reconcile', label: 'May have been accepted: check the project before doing it again' })]);
  }, T);
});

describe('item 6: new engine events, reasons and refusals', () => {
  it('each collab-error code becomes a last error with a sentence; an unknown one keeps the engine\'s words; none breaks the handler', async () => {
    const f = await fixture();
    await f.identity();
    const local = await f.local();
    const shared = (await f.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() })).json;
    const lastErrorOf = async () => (await call(f.app, 'GET', `/api/collab/projects/${shared.projectId}`)).json.lastError;
    f.world.emit({ event: 'collab-error', code: 'restart-failed', message: 'The project could not be opened again with the new delegation, so it was closed (Error).', projectId: shared.projectId } as never);
    await until(async () => (await lastErrorOf())?.code === 'restart-failed', 3000, 'restart-failed in the view');
    expect((await lastErrorOf()).message).toBe(ENGINE_ERROR_TEXT['restart-failed']);
    f.world.emit({ event: 'collab-error', code: 'end-unrecorded', message: 'That the project ended could not be recorded.', projectId: shared.projectId } as never);
    await until(async () => (await lastErrorOf())?.code === 'end-unrecorded', 3000, 'end-unrecorded in the view');
    // the engine's own fault report, about no project: the engine's last error, then the engine restarts
    f.world.emit({ event: 'collab-error', code: 'engine-fault', message: 'The engine stopped: an error nothing handled (unhandled-rejection, TypeError).', projectId: null } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.lastError?.code === 'engine-fault', 3000, 'engine-fault in the view');
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.lastError.message).toBe(ENGINE_ERROR_TEXT['engine-fault']);
    const run = f.world.run;
    f.world.crash();
    await until(() => f.world.run === run + 1 && f.service.status().state === 'ready', 5000, 'the engine started again');
    // a code this build does not know is shown with the engine's words, not dropped
    f.world.emit({ event: 'collab-error', code: 'something-new', message: 'A thing the engine says.', projectId: null } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.lastError?.code === 'something-new', 3000, 'the unknown code in the view');
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.lastError.message).toBe('A thing the engine says.');
    // forget-unfinished at a start for a project the service has: kept out of the list, its record marked
    f.world.emit({ event: 'collab-error', code: 'forget-unfinished', message: 'A forgotten project\'s folder could not be removed yet.', projectId: shared.projectId } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/projects')).json.projects.length === 0, 3000, 'the project out of the list');
    expect(JSON.parse(fs.readFileSync(path.join(f.config.dataDir, SIDE_TABLE_FILE), 'utf8')).records).toEqual([expect.objectContaining({ forgetting: true })]);
    // a peer the network layer shut out arrives as a disconnection: shown, nothing thrown
    f.world.emit({ event: 'peer-state', projectId: pid('e'), deviceId: device(), personId: null, connection: 'disconnected', route: null } as never);
    expect((await call(f.app, 'GET', '/api/collab/projects')).status).toBe(200);
  }, T);

  it('dial-only has a sentence; diagnostics say a peer was shut out as misbehaving; nearby waits while this PC only dials and says a refusal', async () => {
    const f = await fixture();
    await f.identity();
    const saved = await f.act('POST', '/api/collab/connection', { lan: { enabled: true, addresses: ['192.168.1.20'], port: 0 }, nearby: true, relayOnly: false, relays: [], rendezvous: null });
    expect(saved.status).toBe(200);
    // the engine only connects out: LAN mode, reason dial-only, a loopback listener; nearby is not asked, it waits
    f.world.emit({ event: 'net-state', mode: 'lan', reason: 'dial-only', listen: ['/ip4/127.0.0.1/tcp/50123'] } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/connection')).json.network?.reason === 'dial-only', 3000, 'dial-only in the view');
    const dialling = (await call(f.app, 'GET', '/api/collab/connection')).json;
    expect(dialling.network.reasonLabel).toBe(NET_REASON_TEXT['dial-only']);
    expect(dialling.nearbyState).toEqual({ state: 'waiting', note: expect.stringMatching(/hosted|host/) });
    expect(f.world.opsOf('net.nearby')).toHaveLength(0);
    expect((await call(f.app, 'GET', '/api/collab/projects')).json.network).toMatchObject({ reason: 'dial-only', reasonLabel: NET_REASON_TEXT['dial-only'] });
    // listening for a hosted project: the engine refuses (no host open yet): still waiting; then another refusal is said
    f.world.overrides.set('net.nearby', () => ({ ok: false, code: 'wrong-mode', message: 'Nearby discovery runs only while this device listens on the local network.' }));
    f.world.emit({ event: 'net-state', mode: 'lan', reason: 'lan', listen: ['/ip4/192.168.1.20/tcp/50124'] } as never);
    await until(() => f.world.opsOf('net.nearby').length === 1, 3000, 'nearby asked');
    await until(async () => (await call(f.app, 'GET', '/api/collab/connection')).json.network?.reason === 'lan', 3000, 'lan in the view');
    expect((await call(f.app, 'GET', '/api/collab/connection')).json.nearbyState.state).toBe('waiting');
    f.world.overrides.set('net.nearby', () => ({ ok: false, code: 'network', message: 'Nearby discovery could not change (Error).' }));
    f.world.emit({ event: 'net-state', mode: 'off', reason: 'idle', listen: [] } as never);
    f.world.emit({ event: 'net-state', mode: 'lan', reason: 'lan', listen: ['/ip4/192.168.1.20/tcp/50125'] } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/connection')).json.nearbyState.state === 'refused', 3000, 'the refusal said');
    expect((await call(f.app, 'GET', '/api/collab/connection')).json.nearbyState.note).toMatch(/Nearby discovery could not change/);
    f.world.overrides.delete('net.nearby');
    f.world.emit({ event: 'net-state', mode: 'off', reason: 'idle', listen: [] } as never);
    f.world.emit({ event: 'net-state', mode: 'lan', reason: 'lan', listen: ['/ip4/192.168.1.20/tcp/50126'] } as never);
    await until(async () => (await call(f.app, 'GET', '/api/collab/connection')).json.nearbyState.state === 'on', 3000, 'nearby on');
    // diagnostics: a ban (a peer closed as misbehaving) in a sentence beside the figures
    f.world.overrides.set('net.status', () => ({
      ok: true, mode: 'lan', reason: 'dial-only', identity: true, peerId: null, listen: [], relays: [], peers: [], nearby: false,
      counters: { strikes: 3, dropped: 0, bans: 1, eventsDropped: 0 }, configured: { lan: true, relayOnly: false, relays: 0, rendezvous: false, grant: false },
    }));
    const diag = (await call(f.app, 'GET', '/api/collab/diagnostics')).json;
    expect(diag.notes).toEqual(expect.arrayContaining([NET_REASON_TEXT['dial-only'], expect.stringMatching(/One device was shut out .* misbehaving/), expect.stringMatching(/^3 protocol violations/)]));
  }, T);
});
