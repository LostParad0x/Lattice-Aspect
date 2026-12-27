import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomSummary } from '@shared/rooms';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  approvalToken: vi.fn(async () => 'approval-tok-test'),
}));

vi.mock('../../api', () => ({
  ApiError: class ApiError extends Error {
    constructor(message: string, public status = 500, public payload?: Record<string, unknown>) {
      super(message);
    }
  },
  request: mocks.request,
  approvalToken: mocks.approvalToken,
}));

vi.mock('../../queries/live', () => ({
  pushedInterval: () => 5000,
  pushedQuery: <T,>(q: T) => q,
  subscribeRoom: () => () => undefined,
  subscribeTeam: () => () => undefined,
}));

import { roomsApi, type RoomsExportResult, type RoomsStorageStatus } from '../../rooms/rooms-api';
import {
  canOfferRoomsSqliteExport,
  formatRoomsExportSummary,
  performRoomsSqliteExport,
  RoomsReadOnlyAlert,
} from '../../rooms/RoomsReadOnlyAlert';

const here = path.dirname(fileURLToPath(import.meta.url));
const clientSrc = (rel: string) => readFileSync(path.join(here, '..', '..', rel), 'utf8');

type Host = { type: string; props: Record<string, unknown> };
function hosts(node: ReactNode, out: Host[] = []): Host[] {
  if (Array.isArray(node)) {
    for (const child of node) hosts(child as ReactNode, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'function') return hosts((el.type as (p: unknown) => ReactNode)(el.props), out);
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  if (typeof el.type !== 'object') hosts(el.props.children, out);
  return out;
}
const textOf = (node: unknown): string => (
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join('')
      : isValidElement(node)
        ? textOf((node.props as { children?: unknown }).children)
        : ''
);

const REFUSED_REASON = 'Shared rooms were committed authoritatively to SQLite (LATTICE_NATIVE_ROOMS_SQLITE=on). Switching back to JSON without exporting would serve stale or missing rooms.json, so rooms are read-only.';

const LEGACY_STATUS: RoomsStorageStatus = {
  backend: 'json',
  authoritativeStore: 'legacy-json',
  readOnly: false,
  readOnlyReason: null,
  canExport: false,
  canExportSqlite: false,
  hasCutoverSnapshot: false,
};

const REFUSED_ROLLBACK_STATUS: RoomsStorageStatus = {
  backend: 'json',
  authoritativeStore: 'refused-rollback',
  readOnly: true,
  readOnlyReason: REFUSED_REASON,
  canExport: true,
  canExportSqlite: true,
  hasCutoverSnapshot: true,
};

const ACTIVE_SQLITE_STATUS: RoomsStorageStatus = {
  backend: 'sqlite',
  authoritativeStore: 'sqlite',
  readOnly: false,
  readOnlyReason: null,
  canExport: false,
  canExportSqlite: false,
  hasCutoverSnapshot: true,
};

const SAMPLE_ROOM: RoomSummary = {
  id: 'a'.repeat(32),
  title: 'Recovered Room',
  cwd: 'C:/Temp/project',
  participants: [],
  busy: false,
  updatedAt: '2026-12-07T15:00:00.000Z',
};

const SAMPLE_EXPORT_RESULT: RoomsExportResult = {
  ok: true,
  reloaded: true,
  export: {
    exportedAt: '2026-12-07T15:05:00.000Z',
    roomsJsonPath: 'C:/Temp/data/rooms/rooms.json',
    sha256: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
    roomsCount: 2,
    messagesCount: 5,
    deliveriesCount: 4,
    teamsCount: 1,
    tasksCount: 3,
    verifiedEquivalent: true,
  },
  readOnly: null,
  storage: {
    ...LEGACY_STATUS,
    lastExportAt: '2026-12-07T15:05:00.000Z',
  },
};

/**
 * Mirrors RoomPicker's read-only recovery state and Create button gating without requiring a DOM test renderer
 * (the repository runs client tests in Node, matching client/src/agents/__tests__/request-card-drive.test.ts).
 */
function driveRoomPickerRecovery(initial: {
  rooms: RoomSummary[];
  readOnly: string | null;
  storage?: RoomsStorageStatus;
}) {
  let state = {
    rooms: initial.rooms,
    readOnly: initial.readOnly,
    storage: initial.storage,
    exporting: false,
    exportError: '',
    exportSummary: '',
  };

  const handleExport = async () => {
    state = { ...state, exporting: true, exportError: '', exportSummary: '' };
    try {
      const outcome = await performRoomsSqliteExport(() => roomsApi.exportSqlite());
      if (!outcome.ok) {
        state = { ...state, exportError: outcome.error };
        return;
      }
      const refreshed = await roomsApi.list();
      state = {
        ...state,
        rooms: refreshed.rooms,
        readOnly: refreshed.readOnly,
        storage: refreshed.storage ?? outcome.result.storage,
        exportSummary: outcome.summary,
        exportError: '',
      };
    } finally {
      state = { ...state, exporting: false };
    }
  };

  const renderTree = () => createElement(
    'div',
    { className: 'managed-form' },
    createElement(RoomsReadOnlyAlert, {
      readOnly: state.readOnly,
      storage: state.storage,
      exporting: state.exporting,
      exportError: state.exportError,
      exportSummary: state.exportSummary,
      onExport: () => { void handleExport(); },
    }),
    createElement(
      'button',
      {
        type: 'button',
        className: 'btn primary sm',
        disabled: state.exporting || Boolean(state.readOnly),
      },
      'Create shared conversation',
    ),
  );

  return {
    get state() { return state; },
    html: () => renderToStaticMarkup(renderTree()),
    hosts: () => hosts(renderTree()),
    findButton: (label: string) => hosts(renderTree()).find((h) => h.type === 'button' && textOf(h.props.children) === label),
    clickExport: async () => {
      const btn = hosts(renderTree()).find((h) => h.type === 'button' && textOf(h.props.children) === 'Export from SQLite to JSON');
      if (!btn) throw new Error('Export from SQLite to JSON button is not rendered');
      expect(btn.props.disabled).toBe(false);
      await handleExport();
    },
  };
}

beforeEach(() => {
  mocks.request.mockReset();
  mocks.approvalToken.mockClear();
});

describe('Stage 4 A3 rooms SQLite-to-JSON UI recovery affordance', () => {
  it('wires roomsApi.list, roomsApi.storageStatus, and approval-guarded roomsApi.exportSqlite', async () => {
    mocks.request
      .mockResolvedValueOnce({ rooms: [SAMPLE_ROOM], readOnly: null, storage: LEGACY_STATUS })
      .mockResolvedValueOnce({ readOnly: REFUSED_REASON, storage: REFUSED_ROLLBACK_STATUS })
      .mockResolvedValueOnce(SAMPLE_EXPORT_RESULT);

    const listed = await roomsApi.list();
    expect(listed.storage?.authoritativeStore).toBe('legacy-json');
    expect(mocks.request).toHaveBeenNthCalledWith(1, 'GET', '/api/rooms');

    const status = await roomsApi.storageStatus();
    expect(status.storage.authoritativeStore).toBe('refused-rollback');
    expect(status.storage.canExport).toBe(true);
    expect(mocks.request).toHaveBeenNthCalledWith(2, 'GET', '/api/rooms/storage-status');

    const exported = await roomsApi.exportSqlite();
    expect(exported.ok).toBe(true);
    expect(exported.reloaded).toBe(true);
    expect(mocks.approvalToken).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenNthCalledWith(
      3,
      'POST',
      '/api/rooms/export-sqlite',
      {},
      { 'x-agentic-os-approval': 'approval-tok-test' },
    );
  });

  it('(a) normal legacy-json mode renders zero export button and keeps Create enabled', () => {
    const ui = driveRoomPickerRecovery({ rooms: [SAMPLE_ROOM], readOnly: null, storage: LEGACY_STATUS });
    const html = ui.html();

    expect(canOfferRoomsSqliteExport(LEGACY_STATUS)).toBe(false);
    expect(html).not.toContain('Export from SQLite to JSON');
    expect(html).not.toContain('sw-warn-note');
    expect(ui.findButton('Export from SQLite to JSON')).toBeUndefined();
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(false);
  });

  it('(b) refused-rollback renders Export button inside sw-warn-note & keeps Create disabled; active sqlite mode offers zero export button', () => {
    const ui = driveRoomPickerRecovery({ rooms: [], readOnly: REFUSED_REASON, storage: REFUSED_ROLLBACK_STATUS });
    const html = ui.html();

    expect(canOfferRoomsSqliteExport(REFUSED_ROLLBACK_STATUS)).toBe(true);
    expect(html).toContain('class="sw-warn-note"');
    expect(html).toContain('role="alert"');
    expect(html).toContain(REFUSED_REASON);
    expect(html).toContain('Export from SQLite to JSON');
    expect(ui.findButton('Export from SQLite to JSON')?.props.disabled).toBe(false);
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(true);

    // Active sqlite mode has canExport: false and must NOT render an export button
    expect(canOfferRoomsSqliteExport(ACTIVE_SQLITE_STATUS)).toBe(false);
    const activeHtml = renderToStaticMarkup(createElement(RoomsReadOnlyAlert, {
      readOnly: 'Some unrelated read-only warning',
      storage: ACTIVE_SQLITE_STATUS,
      exporting: false,
      exportError: '',
      exportSummary: '',
      onExport: () => undefined,
    }));
    expect(activeHtml).not.toContain('Export from SQLite to JSON');
  });

  it('(c) failed or refused export displays the exact error message and preserves read-only state & disabled Create button', async () => {
    const refusalMsg = 'Shared rooms are actively running with SQLite authority enabled.';
    mocks.request.mockRejectedValueOnce(new Error(refusalMsg));

    const ui = driveRoomPickerRecovery({ rooms: [], readOnly: REFUSED_REASON, storage: REFUSED_ROLLBACK_STATUS });
    await ui.clickExport();

    expect(ui.state.readOnly).toBe(REFUSED_REASON);
    expect(ui.state.storage?.authoritativeStore).toBe('refused-rollback');
    expect(ui.state.exportError).toBe(refusalMsg);
    expect(ui.state.exportSummary).toBe('');
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(true);
    expect(ui.findButton('Export from SQLite to JSON')?.props.disabled).toBe(false);
    expect(ui.html()).toContain(refusalMsg);
    // roomsApi.list() must NOT have been called after a failed export
    expect(mocks.request).toHaveBeenCalledTimes(1);

    // Also verify a response with reloaded: false preserves read-only state
    mocks.request.mockResolvedValueOnce({ ...SAMPLE_EXPORT_RESULT, reloaded: false });
    await ui.clickExport();
    expect(ui.state.readOnly).toBe(REFUSED_REASON);
    expect(ui.state.exportError).toMatch(/couldn’t be reloaded/i);
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(true);
  });

  it('(d) verified successful export clears read-only, reloads rooms, renders concise summary with short SHA-256, and re-enables Create', async () => {
    mocks.request
      .mockResolvedValueOnce(SAMPLE_EXPORT_RESULT)
      .mockResolvedValueOnce({ rooms: [SAMPLE_ROOM], readOnly: null, storage: SAMPLE_EXPORT_RESULT.storage });

    const ui = driveRoomPickerRecovery({ rooms: [], readOnly: REFUSED_REASON, storage: REFUSED_ROLLBACK_STATUS });
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(true);

    await ui.clickExport();

    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request).toHaveBeenNthCalledWith(
      1,
      'POST',
      '/api/rooms/export-sqlite',
      {},
      { 'x-agentic-os-approval': 'approval-tok-test' },
    );
    expect(mocks.request).toHaveBeenNthCalledWith(2, 'GET', '/api/rooms');

    expect(ui.state.readOnly).toBeNull();
    expect(ui.state.storage?.authoritativeStore).toBe('legacy-json');
    expect(ui.state.rooms).toEqual([SAMPLE_ROOM]);
    expect(ui.state.exportError).toBe('');
    expect(ui.state.exportSummary).toBe(formatRoomsExportSummary(SAMPLE_EXPORT_RESULT.export));
    expect(ui.state.exportSummary).toContain('2 rooms');
    expect(ui.state.exportSummary).toContain('5 messages');
    expect(ui.state.exportSummary).toContain('4 deliveries');
    expect(ui.state.exportSummary).toContain('1234567890ab');

    const html = ui.html();
    expect(html).not.toContain('sw-warn-note');
    expect(html).not.toContain('Export from SQLite to JSON');
    expect(html).toContain('1234567890ab');
    expect(ui.findButton('Create shared conversation')?.props.disabled).toBe(false);
  });

  it('keeps SharedConversationPanel and TeamManager wired to RoomsReadOnlyAlert with zero literal CSS colors added', () => {
    const sharedPanel = clientSrc('panels/SharedConversationPanel.tsx');
    const teamManager = clientSrc('teams/TeamManager.tsx');
    const alertComp = clientSrc('rooms/RoomsReadOnlyAlert.tsx');

    expect(sharedPanel).toContain('RoomsReadOnlyAlert');
    expect(sharedPanel).toContain('roomsApi.exportSqlite()');
    expect(sharedPanel).toContain('setStorage(r.storage)');

    expect(teamManager).toContain('RoomsReadOnlyAlert');
    expect(teamManager).toContain('roomsApi.exportSqlite()');

    // No literal CSS colors in the new recovery component
    expect(alertComp).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(/);
  });
});
