import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package P3's Administration tab, with the routes stood in at the request boundary: the seven lifecycle actions told
 * apart in words, the confirmation every destructive one goes through, removing a copy with stranded devices, the backup
 * passphrase (sent once, kept nowhere), retention and the read-only views.
 */
const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }>, answers: [] as Array<(c: { method: string; url: string; body: unknown }) => unknown> }));
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import { ApiError } from '../../../api';
import { DEFAULT_RETENTION, type AdminView } from '@shared/collab/lifecycle';
import { adminApi, adminRead, auditRead, ownershipRead, retentionRead } from '../api';
import { backupPassphraseProblems, deleteProblems, isOwner, lastOwner, meIn, removeCopy, retentionProblems } from '../flows';
import { ACTION_WORDS } from '../words';
import { AccessResult, ActionRow, AuditList, GrantsList, MembersList, ProjectSummary, RetentionForm, StorageFacts, auditWords } from '../AdminViews';
import { standbyWords } from '../../hosting/words';
import { DangerBody } from '../../tabkit/ui';
import { durabilityWords, refusalNext } from '../../tabkit/words';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const ME = 'pid1_' + 'M'.repeat(43), ADA = 'pid1_' + 'A'.repeat(43);
const MY_DEV = '12D3KooW' + 'D'.repeat(44), ADA_DEV = '12D3KooW' + 'E'.repeat(44);
const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const people = new Map();

const admin = (over: Partial<AdminView> = {}): AdminView => ({
  project: { projectId: PROJECT, name: 'Orbit', lifecycle: 'active', role: 'host', hostDeviceId: MY_DEV, epoch: 1, headSeq: 120, hosting: 'available', hostingNote: '' },
  members: [
    { personId: ME, label: 'Robin', role: 'owner', status: 'active', capabilities: ['read', 'edit', 'members.manage'], capabilitiesFrom: 'host', devices: [{ deviceId: MY_DEV, connection: 'connected', thisDevice: true }] },
    { personId: ADA, label: 'Ada', role: 'contributor', status: 'active', capabilities: ['read', 'edit'], capabilitiesFrom: 'host', devices: [{ deviceId: ADA_DEV, connection: 'away', thisDevice: false }] },
  ],
  owners: [ME], transfer: null, agents: [],
  grants: [{ grantId: 'g1', deviceId: ADA_DEV, grantedBy: ADA, grantee: { kind: 'members' }, agents: 'all', actions: ['agent.run'], scopes: [], duration: 'membership', expiresAt: null }],
  grantsMore: false, connection: { state: 'hosting', peers: 1, direct: 1, relayed: 0 },
  storage: { events: 120, lastSeq: 120, blobs: 4, blobBytes: 4096, pendingOutbox: 0, readOnly: false, dedupFloorSeq: 10 },
  retention: { policy: DEFAULT_RETENTION, from: 'defaults' },
  activeRuns: { available: false, count: 0, note: 'Not counted here yet.' }, standby: { available: false, note: 'No standby copies yet.' }, backups: [],
  ...over,
});

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('the lifecycle actions are distinct', () => {
  it('each has its own name and effect, and the limits that matter are said', () => {
    const labels = Object.values(ACTION_WORDS).map((w) => w.label);
    expect(new Set(labels).size).toBe(labels.length);
    expect(ACTION_WORDS['leave-session'].effects.join(' ')).toMatch(/membership.*stay/i);
    expect(ACTION_WORDS.leave.limits.join(' ')).toMatch(/copy on this PC stays/);
    expect(ACTION_WORDS['stop-hosting'].effects.join(' ')).toMatch(/told .* before/);
    expect(ACTION_WORDS.transfer.effects.join(' ')).toMatch(/until they accept/);
    expect(ACTION_WORDS.transfer.limits.join(' ')).toMatch(/Hosting.*grants do not change/);
    expect(ACTION_WORDS.archive.effects.join(' ')).toMatch(/read-only.*no new tasks.*runs, terminals or previews/);
    expect(ACTION_WORDS.delete.limits.join(' ')).toMatch(/other members’ devices are not reached/);
    expect(ACTION_WORDS['remove-copy'].limits.join(' ')).toMatch(/does not delete the project/);
  });

  it('a destructive confirmation names what happens and what not, and a delete needs the name typed', () => {
    const m = html(createElement(DangerBody, { title: 'Delete', effects: ACTION_WORDS.delete.effects, limits: ACTION_WORDS.delete.limits, confirmLabel: 'Delete', typeToConfirm: 'Orbit', typed: '', onTyped: noop }));
    expect(m).toContain('What happens');
    expect(m).toContain('What it does not do');
    expect(m).toContain('Type the project’s name, <b>Orbit</b>, to confirm');
    expect(deleteProblems('Orbit', 'orbit', 30)).toContain('Type the project’s name exactly as shown.');
    expect(deleteProblems('Orbit', 'Orbit', 30)).toEqual([]);
    expect(deleteProblems('Orbit', 'Orbit', -1)).toHaveLength(1);
  });

  it('an action not offered says why, and never shows a button', () => {
    const m = html(createElement(ActionRow, { action: 'delete', offered: false, why: 'Only an owner can delete it.', onAct: noop }));
    expect(m).toContain('Only an owner can delete it.');
    expect(m).not.toContain('<button');
  });

  it('owners, the last owner and this PC\'s person come from the view', () => {
    const a = admin();
    expect(meIn(a)).toBe(ME);
    expect(isOwner(a, ME)).toBe(true);
    expect(lastOwner(a, ME)).toBe(true);
    expect(lastOwner(admin({ owners: [ME, ADA] }), ME)).toBe(false);
    expect(isOwner(a, ADA)).toBe(false);
  });
});

describe('changes, with the routes stood in', () => {
  it('removing the copy names the stranded devices in a second confirm, and declining sends nothing more', async () => {
    const stranded = () => { throw new ApiError('Your other devices hold it through this PC.', 409, 'DEVICES_STRANDED', undefined, { devices: [ADA_DEV] }); };
    h.answers.push(stranded, reply({ removed: true, keptDrafts: { keptId: null, commands: 0, documents: 0 }, notes: [] }));
    const seen: string[][] = [];
    const r = await removeCopy(adminApi, PROJECT, true, async (d) => { seen.push(d); return true; });
    expect(r?.removed).toBe(true);
    expect(seen).toEqual([[ADA_DEV]]);
    expect(h.calls[0]!.body).toEqual({ projectId: PROJECT, keepDrafts: true });
    expect(h.calls[1]!.body).toEqual({ projectId: PROJECT, keepDrafts: true, strand: [ADA_DEV] });
    h.calls.length = 0;
    h.answers.push(stranded);
    expect(await removeCopy(adminApi, PROJECT, false, async () => false)).toBeNull();
    expect(h.calls).toHaveLength(1);
    h.answers.push(() => { throw new ApiError('Others hold it.', 409, 'HAS_MEMBERS'); });
    await expect(removeCopy(adminApi, PROJECT, true, async () => true)).rejects.toMatchObject({ code: 'HAS_MEMBERS' });
  });

  it('the seven actions call their own routes with the token; delete repeats the name; leaving as last owner sends the outcome', async () => {
    for (let i = 0; i < 8; i++) h.answers.push(reply({ commandKey: 'k', durability: 'accepted', code: null, notes: [], left: true, stillHosting: false, keptDrafts: { keptId: null, commands: 0, documents: 0 }, exportId: null, devicesWithCopies: 1, mode: 'unavailable', stopped: true, peersConnected: 0, otherMembers: 1, presence: 'away', membershipKept: true, hosting: 'another-device', ownedRuns: 0 }));
    await adminApi.leaveSession(PROJECT);
    await adminApi.leave(PROJECT, { keepDrafts: true, outcome: 'archive' }, 'leave-key-1');
    await adminApi.stopHosting(PROJECT, 'unavailable', 'stop-key-12');
    await adminApi.offerOwnership(PROJECT, ADA, 'offer-key-1');
    await adminApi.archive(PROJECT, 'archive-key');
    await adminApi.restore(PROJECT, 'restore-key');
    await adminApi.delete(PROJECT, { confirmName: 'Orbit', retainDays: 30, export: true }, 'delete-key-');
    await adminApi.setRetention(PROJECT, DEFAULT_RETENTION, 'ret-key-123');
    const base = `/api/collab/projects/${PROJECT}/lifecycle`;
    expect(h.calls.map((c) => c.url.replace(base, ''))).toEqual(['/leave-session', '/leave', '/stop-hosting', '/ownership/offer', '/archive', '/restore', '/delete', '/retention']);
    expect(h.calls.every((c) => c.method === 'POST' && c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
    expect(h.calls[1]!.body).toEqual({ keepDrafts: true, outcome: 'archive', requestKey: 'leave-key-1' });
    expect(h.calls[6]!.body).toEqual({ confirmName: 'Orbit', retainDays: 30, export: true, requestKey: 'delete-key-' });
  });

  it('a backup\'s passphrase goes once in the body and stays in no read; a restore sends it in its header only', async () => {
    const pass = 'correct horse battery staple';
    expect(backupPassphraseProblems('short', 'short')[0]).toMatch(/At least 12/);
    expect(backupPassphraseProblems(pass, 'other')).toContain('The two passphrases differ.');
    expect(backupPassphraseProblems(pass, pass)).toEqual([]);
    h.answers.push(reply({ backupId: 'bk_' + 'e'.repeat(32), projectId: PROJECT, createdAt: 1, bytes: 10, headSeq: 120, headHash: null, events: 120, blobs: 0, documents: 0, madeBy: MY_DEV }));
    await adminApi.backup(PROJECT, pass);
    expect(h.calls[0]!.body).toEqual({ passphrase: pass });
    const fetched: Array<{ url: string; init: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => { fetched.push({ url, init }); return new Response(JSON.stringify({ restored: { projectId: PROJECT, headSeq: 120, headHash: null, events: 120, blobs: 0, documents: 0 }, notes: [] }), { status: 200 }); }) as typeof fetch;
    try {
      await adminApi.restoreBackup(PROJECT, new Blob([new Uint8Array([1, 2, 3])]), pass);
    } finally { globalThis.fetch = realFetch; }
    expect(fetched[0]!.url).toBe(`/api/collab/projects/${PROJECT}/lifecycle/restore-backup`);
    const headers = fetched[0]!.init.headers as Record<string, string>;
    expect(headers['x-lattice-passphrase']).toBe(pass);
    expect(headers['x-agentic-os-approval']).toBe('tok-1');
    expect(fetched[0]!.url).not.toContain(encodeURIComponent(pass));
    const held = JSON.stringify([adminRead.held(), ownershipRead.held(), retentionRead.held(), auditRead.held()]);
    expect(held).not.toContain(pass);
  });

  it('retention takes whole numbers in each field\'s range', () => {
    expect(retentionProblems(DEFAULT_RETENTION)).toEqual([]);
    expect(retentionProblems({ ...DEFAULT_RETENTION, snapshotsKept: 0, incompleteTransferHours: 1.5 })).toHaveLength(2);
  });
});

describe('the read views', () => {
  it('summary, members, grants, retention, audit and access say their facts in words', () => {
    const a = admin({ project: { ...admin().project, lifecycle: 'archived', hosting: 'unavailable', hostingNote: '<b>back soon</b>' } });
    const s = html(createElement(ProjectSummary, { admin: a }));
    expect(s).toContain('Archived');
    expect(s).toContain('Hosting stopped');
    expect(s).toContain('&lt;b&gt;back soon&lt;/b&gt;');
    const m = html(createElement(MembersList, { admin: a, people, me: ME }));
    expect(m).toContain('Robin');
    expect(m).toContain('Away');
    expect(m).toContain('Owner');
    expect(html(createElement(GrantsList, { admin: a, people, me: ME }))).toContain('every member');
    const r = html(createElement(RetentionForm, { policy: DEFAULT_RETENTION, editable: false, onPolicy: noop }));
    expect(r).toContain('Earlier versions of artifacts');
    expect(r).toContain('This build removes nothing for it yet');
    expect(r).toContain('disabled');
    expect(auditWords('project.archive')).toBe('archived the project');
    expect(html(createElement(AuditList, { entries: [{ seq: 7, type: 'ownership.offer', actor: { personId: ME, deviceId: MY_DEV, agent: null }, target: { type: 'project', id: PROJECT }, issuedAt: Date.now(), redacted: true }], people, admin: a, me: ME }))).toContain('details withheld');
    const access = html(createElement(AccessResult, { access: { scope: { scopeId: 'sc_' + 'f'.repeat(32), label: 'Design', restricted: true }, resource: null, people: [{ personId: ADA, label: 'Ada', role: 'contributor', why: 'listed', capabilities: ['read'] }], devices: [], basis: 'host' }, people, me: ME }));
    expect(access).toContain('restricted: only the people listed');
    expect(access).toContain('listed on it by name');
  });

  it('refusals say what to do next, and a change is pending until the host accepts it', () => {
    for (const c of ['LAST_OWNER', 'PROJECT_CLOSED', 'WRONG_ROLE', 'MOVE_HOSTING', 'HAS_MEMBERS', 'NOT_ALLOWED', 'UNREACHABLE', 'BACKUP_DAMAGED', 'WRONG_PASSPHRASE']) expect(refusalNext(c), c).toBeTruthy();
    expect(durabilityWords('accepted')).toEqual({ label: 'Accepted by the host', pending: false });
    expect(durabilityWords('sent').pending).toBe(true);
    expect(durabilityWords('queued').pending).toBe(true);
  });
});

// Package T2 (the live trial's findings): on a member's PC the storage line and the standby card said what is true on
// the host ("0 entries" of history; "Only this PC holds the whole project").
describe("a member's PC is told what is true on a member's PC", () => {
  it('the history line: kept by the host on a copy, counted on the host', () => {
    const copy = admin({ project: { ...admin().project, role: 'replica', headSeq: null }, storage: { ...admin().storage, events: 0, lastSeq: 0 } });
    const onCopy = html(createElement(StorageFacts, { admin: copy }));
    expect(onCopy).toContain('Kept by the host');
    expect(onCopy).not.toContain('0 entries');
    expect(html(createElement(StorageFacts, { admin: admin() }))).toContain('120 entries, up to 120');
  });
  it('no standby: this PC holds it on the host; the host holds it on a member’s PC', () => {
    const none = { state: 'none', deviceId: null, missing: null, lastSeenAt: null, reason: null } as unknown as Parameters<typeof standbyWords>[0];
    expect(standbyWords(none).about).toMatch(/^Only this PC holds/);
    expect(standbyWords(none, false).about).toMatch(/^Only the host has/);
    expect(standbyWords(none, false).about).not.toContain('this PC is lost');
  });
});