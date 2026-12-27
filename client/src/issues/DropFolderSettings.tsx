import { useEffect, useState } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import { describeDropPass, type DropFolderStatus } from '@shared/issues-drop-folder';
import { useApp } from '../store';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';
import { issueDropFolderApi } from './api';

/**
 * Settings › Issues and Releases: the issues drop folder (2026-11-20; server/issues/drop-folder.ts). Its switch (on by
 * default; the owner chose the channel knowing any program on this PC could then file issues without a key), where the folder is
 * with Copy, and the last pass in plain words with Read now. Shown, and loaded, only while the issues module is on.
 */
export function DropFolderSettings() {
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<DropFolderStatus>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    issueDropFolderApi.status().then((s) => live && setStatus(s)).catch((e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, []);
  const act = async (work: () => Promise<DropFolderStatus>, done?: (s: DropFolderStatus) => string) => {
    setBusy(true);
    try { const s = await work(); setStatus(s); if (done) toast(done(s), 'ok'); }
    catch (e) { toast((e as Error).message, 'danger'); }
    finally { setBusy(false); }
  };
  const copy = (folder: string) => {
    if (!navigator.clipboard) { toast('Copying isn’t available here. The path is shown in the row.', 'warn'); return; }
    void navigator.clipboard.writeText(folder).then(() => toast('Path copied', 'ok'), () => toast('The path could not be copied.', 'warn'));
  };
  return (
    <DropFolderView
      status={status} error={error} busy={busy}
      onSet={(on) => void act(() => issueDropFolderApi.setOn(on), (s) => (s.on ? 'The drop folder is on: it is read every minute.' : 'The drop folder is off: nothing is read.'))}
      onRead={() => void act(async () => (await issueDropFolderApi.read()).status, (s) => describeDropPass(s.lastPass))}
      onCopy={copy}
    />
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The section as drawn: no state, calls nothing by itself (exported for the tests). */
export function DropFolderView({ status, error, busy, onSet, onRead, onCopy }: { status?: DropFolderStatus; error?: string; busy?: boolean; onSet: (on: boolean) => void; onRead: () => void; onCopy: (folder: string) => void }) {
  if (!status) {
    return (
      <>
        <SetLabel setting="issues-drop-folder">Issues drop folder</SetLabel>
        <SetGroup><SetNote tone={error ? 'err' : undefined}>{error ?? 'Reading the drop folder’s settings…'}</SetNote></SetGroup>
      </>
    );
  }
  const l = status.limits;
  const about = `Any program on this PC can then file issues without a key. They are only ever new issues, never fixes, builds or installs, and each is marked as filed through the drop folder, with its file and the author the file names. A session writes a file in the issue import format (*.aos-issues.json) here, or runs node scripts/file-issues.mjs, and finds the result beside the file in done or refused. A likely duplicate is not filed: import the file by hand to accept it. At most ${l.filesPerPass} files a pass and ${l.issuesPerDay.toLocaleString('en')} issues a day; past that, files wait in the folder.`;
  const today = `${plural(status.today.created, 'issue')} filed through it today, of ${status.today.limit.toLocaleString('en')}.`;
  const taken = status.lastTaken && status.lastTaken.id !== status.lastPass?.id ? ` The last file it took: ${new Date(status.lastTaken.endedAt).toLocaleString()} (${describeDropPass(status.lastTaken).replace(/\.$/, '')}).` : '';
  return (
    <>
      <SetLabel>Issues drop folder</SetLabel>
      {status.on && status.why ? <SetNote tone="warn">{status.why}</SetNote> : null}
      <SetGroup label="The issues drop folder">
        <SetRow
          id="issues-drop-folder"
          name="Issues drop folder"
          hint={status.on ? 'Agents running outside Lattice Aspect on this PC can file new issues by leaving a file here.' : 'Off: nothing is read, and the folder is left as it is.'}
          detail={about}
        >
          <Toggle label="Issues drop folder" checked={status.on} disabled={busy} onChange={onSet} />
        </SetRow>
        <SetRow id="issues-drop-folder-path" name="Where it is" hint={<span className="mono" title={status.folder}>{status.folder}</span>} detail={`Results go to ${status.done} and ${status.refused}; the newest ${l.keepResults} of each are kept.${status.from === 'environment' ? ' Named by AOS_ISSUES_INBOX on this PC.' : ''}`}>
          <button className="btn sm" onClick={() => onCopy(status.folder)}>
            <Copy size={12} /> Copy path
          </button>
        </SetRow>
        <SetRow id="issues-drop-folder-last" name="Last read" hint={status.reads ? describeDropPass(status.lastPass) : 'Not read while it is off.'} detail={`${today}${taken}${status.everyMs ? ` Read every ${Math.round(status.everyMs / 1000)} seconds while Lattice Aspect runs.` : ''}`}>
          <button className="btn sm" disabled={busy || !status.reads} onClick={onRead}>
            <RefreshCw size={12} /> Read now
          </button>
        </SetRow>
      </SetGroup>
    </>
  );
}
