import { describe, expect, it, vi } from 'vitest';
import { parseSettings } from './policy.js';
import { requestBackupReview, reviewBackups, reviewInterruptedRestore, type RecoveryApi } from './recovery.js';

function setup(...answers: number[]) {
  const api: RecoveryApi = {
    listLatticeBackups: () => ['latest', 'older'].map((id, i) => ({ id, bytes: 4096, created: Date.now() - i * 100000 })),
    restoreLatticeBackup: vi.fn<RecoveryApi['restoreLatticeBackup']>(async (_dir, _id, _step, confirm) => confirm({ held: [], uncertain: 0, canUndo: true })),
    recoverInterruptedRestore: vi.fn(async () => false),
  };
  const ask = vi.fn(async () => ({ response: answers.shift() ?? 0 }));
  return { api, ask };
}

describe('native database recovery', () => {
  it('allows only confirmed deletion of a damaged undo copy', async () => {
    const { api, ask } = setup(1, 0, 1, 1);
    api.listLatticeBackups = () => [{ id: 'previous', previous: true, damaged: true, revision: 'v', created: 1, bytes: 0 }];
    api.deleteUndoCopy = vi.fn(async () => undefined);
    expect(await reviewBackups(api, 'fixture', ask)).toBe(false);
    expect(api.deleteUndoCopy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ask.mock.calls)).toContain('cannot be undone');
    expect(api.restoreLatticeBackup).not.toHaveBeenCalled();
  });

  it('explains missing message files without offering an unusable backup', async () => {
    const { api, ask } = setup(1, 1);
    api.listLatticeBackups = (_dir, excluded) => { excluded?.('Missing message files'); return []; };
    expect(await requestBackupReview(api, 'fixture', ask)).toBe(false);
    expect(await reviewBackups(api, 'fixture', ask)).toBe(false);
    expect(JSON.stringify(ask.mock.calls[0])).toContain('Missing message files');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('Missing message files');
    expect(api.restoreLatticeBackup).not.toHaveBeenCalled();
  });

  it('a menu choice only requests a picker and the settings file cannot authorize a restore', async () => {
    const { api, ask } = setup(1, 1, 0);
    expect(await requestBackupReview(api, 'fixture', ask)).toBe(true);
    expect(parseSettings({ reviewBackups: 'latest' }).reviewBackups).toBeUndefined();
    expect(parseSettings({ reviewBackups: true }).reviewBackups).toBe(true);
    await reviewBackups(api, 'fixture', ask);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(await vi.mocked(api.restoreLatticeBackup).mock.results[0]!.value).toBe(false);
  });

  it('shows the selected date again and restores only the copy confirmed in the second dialog', async () => {
    const { api, ask } = setup(2, 1, 1);
    await reviewBackups(api, 'fixture', ask);
    expect(api.restoreLatticeBackup).toHaveBeenCalledExactlyOnceWith('fixture', 'older', undefined, expect.any(Function));
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('shows held folders and uncertain turns before confirmation and identifies an undo', async () => {
    const { api, ask } = setup(1, 0);
    api.listLatticeBackups = () => [{ id: 'prior', created: Date.now(), bytes: 1024, previous: true }];
    vi.mocked(api.restoreLatticeBackup).mockImplementationOnce(async (_dir, _id, _step, confirm) => confirm({ held: ['C:/fixture/work'], uncertain: 1, canUndo: true }));
    await reviewBackups(api, 'fixture', ask);
    expect(JSON.stringify(ask.mock.calls[0])).toContain('Previous database');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('C:/fixture/work');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('can’t confirm have stopped');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('later messages stay visible');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('outside the restored database');
    expect(JSON.stringify(ask.mock.calls[1])).toContain('its AI tool keeps the conversation too');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each([[0], [1, 0], [1, 1, 0], [1, 1, 1]])('handles a damaged record before startup (first response %s)', async (...answers) => {
    const { api, ask } = setup(...answers);
    const marker = 'a'.repeat(64);
    vi.mocked(api.recoverInterruptedRestore).mockRejectedValueOnce(Object.assign(new Error('damage'), { code: 'DAMAGED_RESTORE', marker }));
    const ok = answers.join() === '1,1,1';
    expect(await reviewInterruptedRestore(api, 'fixture', ask)).toBe(ok ? 'reviewed' : 'quit');
    expect(JSON.stringify(ask.mock.calls[0])).toContain('Review backups now');
    if (answers.length === 3) {
      expect(api.restoreLatticeBackup).toHaveBeenCalledExactlyOnceWith('fixture', 'latest', undefined, expect.any(Function), marker);
      expect(JSON.stringify(ask.mock.calls[2])).toContain('can’t undo this automatically');
    } else expect(api.restoreLatticeBackup).not.toHaveBeenCalled();
    expect(JSON.stringify(ask.mock.calls).includes('Database restored')).toBe(ok);
  });

  it('never offers to overwrite a conflicting original', async () => {
    const { api, ask } = setup(1);
    vi.mocked(api.recoverInterruptedRestore).mockRejectedValueOnce(new Error('conflict'));
    await expect(reviewInterruptedRestore(api, 'fixture', ask)).rejects.toThrow('conflict');
    expect(ask).not.toHaveBeenCalled();
    expect(api.restoreLatticeBackup).not.toHaveBeenCalled();
  });

  it('never claims success on a failed verification, and lets the user choose again', async () => {
    const { api, ask } = setup(1, 1, 0, 0);
    vi.mocked(api.restoreLatticeBackup).mockRejectedValueOnce(new Error('Damaged'));
    await reviewBackups(api, 'fixture', ask);
    expect(JSON.stringify(ask.mock.calls)).toContain('Damaged');
    expect(JSON.stringify(ask.mock.calls)).not.toContain('Database restored');
  });
});
