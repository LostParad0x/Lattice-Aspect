import type { MessageBoxOptions } from 'electron';

type Ask = (options: MessageBoxOptions) => Promise<{ response: number }>;
export interface RecoveryApi {
  listLatticeBackups(dataDir: string, unavailable?: (reason: string) => void, includeDamaged?: boolean): Array<{ damaged?: boolean; revision?: string; id: string; created: number; migration?: number; previous?: boolean; bytes: number }>;
  deleteUndoCopy?(dataDir: string, id: string, revision: string): Promise<void>;
  restoreLatticeBackup(dataDir: string, id: string, step: undefined, confirm: (review: { held: string[]; uncertain: number; canUndo: boolean }) => Promise<boolean>, damaged?: string): Promise<boolean>;
  recoverInterruptedRestore(dataDir: string): Promise<boolean>;
}

export async function requestBackupReview(api: RecoveryApi, dataDir: string, ask: Ask): Promise<boolean> {
  let warning = '';
  const copies = api.listLatticeBackups(dataDir, reason => { warning = reason; }, true);
  const newest = copies[0];
  const detail = 'Backups cover the app’s database, including agents and rooms. They don’t include project files, your notes folder or the history each AI tool keeps. The app keeps five regular copies, about six hours apart, and three copies from before database upgrades. It keeps the ten most recent undo copies.';
  if (!newest) {
    await ask({ type: 'info', message: warning ? 'No usable backups are available' : 'No backups are available yet', detail: warning || detail + ' The first copy is saved shortly after the app starts. If none appears, check disk space and folder permissions.' });
    return false;
  }
  const choice = await ask({ type: 'question', message: 'Review backups before the next start?',
    detail: `Newest copy saved ${new Date(newest.created).toLocaleString()}.${warning ? ' ' + warning : ''}\n\n${detail}\n\nFinish any work in progress first. Then quit and reopen the app to choose a copy before the database opens. You can cancel before anything is replaced.`,
    buttons: ['Cancel', 'Quit and review on next start'], defaultId: 0, cancelId: 0 });
  return choice.response === 1;
}

/** Never start the service on an unresolved swap. Only a damaged marker, not a lock
 * conflict or changed original, can open a replacement review. */
export async function reviewInterruptedRestore(api: RecoveryApi, dataDir: string, ask: Ask): Promise<'continue' | 'reviewed' | 'quit'> {
  try {
    if (await api.recoverInterruptedRestore(dataDir)) {
      await ask({ type: 'info', message: 'An interrupted restore was rolled back. Your previous database files are back in place.' });
    }
    return 'continue';
  } catch (error) {
    const { code, marker } = error as { code?: string; marker?: string };
    if (code !== 'DAMAGED_RESTORE' || !marker || !/^[0-9a-f]{64}$/.test(marker)) throw error;
    const choice = await ask({ type: 'warning', message: 'The interrupted restore record is damaged',
      detail: 'The app can’t tell which files belong together. Quit to leave everything as it is, or review a backup now. A restore keeps the damaged record and the existing files in a recovery folder. Cancelling quits without opening this database.',
      buttons: ['Quit', 'Review backups now'], defaultId: 0, cancelId: 0 });
    if (choice.response !== 1) return 'quit';
    return await reviewBackups(api, dataDir, ask, marker) ? 'reviewed' : 'quit';
  }
}

/** Only the native shell can call this, before starting the service. A launch flag or preference
 * can request the picker but cannot name or approve a restore. */
export async function reviewBackups(api: RecoveryApi, dataDir: string, ask: Ask, damaged?: string): Promise<boolean> {
  let warning = '';
  const copies = api.listLatticeBackups(dataDir, reason => { warning = reason; }, true);
  if (!copies.length) {
    await ask({ type: 'info', message: warning || 'No backups are available in this data folder.' });
    return false;
  }
  let i = 0;
  for (;;) {
    const copy = copies[i]!;
    const when = new Date(copy.created).toLocaleString();
    const buttons = copy.damaged ? ['Cancel'] : ['Cancel', 'Review this copy'];
    if (copy.previous && copy.revision && api.deleteUndoCopy && !damaged) buttons.push('Delete undo copy');
    if (i + 1 < copies.length) buttons.push('Older');
    if (i > 0) buttons.push('Newer');
    const choice = await ask({ type: 'question', message: `Backup ${i + 1} of ${copies.length} · ${when}`,
      detail: `${copy.previous ? 'Previous database · undo a restore' : copy.migration ? 'Before database upgrade ' + copy.migration : 'Regular backup'} · ${(copy.bytes / 1048576).toFixed(1)} MB\n${dataDir}\n\nThe ten most recent undo copies are kept. ${copy.damaged ? 'This undo copy is damaged and cannot be restored.' : 'The app checks this copy again before restoring it.'}${warning ? ' ' + warning : ''}`,
      buttons, defaultId: 0, cancelId: 0 });
    if (buttons[choice.response] === 'Older') { i++; continue; }
    if (buttons[choice.response] === 'Newer') { i--; continue; }
    if (buttons[choice.response] === 'Delete undo copy' && copy.revision && api.deleteUndoCopy) {
      const answer = await ask({ type: 'warning', message: `Delete the undo copy from ${when}?`,
        detail: 'This cannot be undone. Your current database and the other backups stay in place.',
        buttons: ['Cancel', 'Delete undo copy'], defaultId: 0, cancelId: 0 });
      if (answer.response !== 1) continue;
      try {
        await api.deleteUndoCopy(dataDir, copy.id, copy.revision);
        copies.splice(i, 1);
        if (!copies.length) return false;
        i = Math.min(i, copies.length - 1);
      } catch (error) {
        await ask({ type: 'error', message: 'Couldn’t delete this undo copy', detail: (error as Error).message });
      }
      continue;
    }
    if (buttons[choice.response] !== 'Review this copy') return false;
    try {
      const restored = await api.restoreLatticeBackup(dataDir, copy.id, undefined, async ({ held, uncertain, canUndo }) => {
        const detail = [
          'This replaces local agents, rooms and other database records. Project files and notes stay as they are. In conversations you keep, later messages stay visible and are marked as outside the restored database. The agent still remembers them, because its AI tool keeps the conversation too.',
          held.length ? `Programs that haven’t finished keep these folders locked. Check them in Unfinished programs.\n${held.slice(0, 5).join('\n')}${held.length > 5 ? '\nAnd ' + (held.length - 5) + ' more.' : ''}` : '',
          uncertain ? `The backup lists ${uncertain} program(s) that may still be running. The app checks them when it starts. Any it can’t confirm have stopped stay locked until you check them in Unfinished programs.` : '',
          damaged ? 'This replaces a restore that was interrupted. The damaged record and the original files are kept separately. You can’t undo this automatically for these files.'
            : canUndo ? 'To undo, return here and select Previous database. The original files stay in a recovery folder.'
            : 'Your current database can’t be read, so this can’t be undone. Any original files are kept in a recovery folder.',
        ].filter(Boolean).join('\n\n');
        const answer = await ask({ type: 'warning', message: `Restore the database from ${when}?`, detail,
          buttons: ['Cancel', 'Restore database'], defaultId: 0, cancelId: 0 });
        return answer.response === 1;
      }, ...(damaged ? [damaged] : []));
      if (!restored) return false;
    }
    catch (error) {
      await ask({ type: 'error', message: 'The database couldn’t be restored', detail: (error as Error).message });
      continue;
    }
    await ask({ type: 'info', message: 'Database restored', detail: `The app will open the copy from ${when}.` });
    return true;
  }
}
