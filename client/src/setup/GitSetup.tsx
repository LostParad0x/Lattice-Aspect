import { BrowsePath } from './BrowsePath';
import { approved, setupApi } from './api';
import { useEffect, useState } from 'react';
import installer from '@shared/git-installer.json';
import { desktop } from '../workspaces/desktop';

export function GitSetup({ onFound, problem }: { onFound?: () => void; problem?: string } = {}) {
  const files = desktop.bridge?.files;
  const [included, setIncluded] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [picked, setPicked] = useState<string>();
  const [found, setFound] = useState(false);
  const [canChoose, setCanChoose] = useState(false);
  useEffect(() => {
    let live = true;
    void files?.gitIncluded?.().then(ok => { if (live) setIncluded(ok); }).catch(() => undefined);
    void files?.canChooseGit?.().then(ok => { if (live) setCanChoose(ok); }).catch(() => undefined);
    return () => { live = false; };
  }, [files]);
  async function open() {
    setBusy(true);
    try {
      const result = await files?.installGit?.();
      setMessage(result?.ok ? 'Windows opened Git Setup. When it finishes, click Check again for Git.' : result?.reason ?? 'The installer could not open.');
    } catch { setMessage('The installer could not open.'); }
    finally { setBusy(false); }
  }
  async function check() {
    setBusy(true);
    try {
      const result = await setupApi.checkGit();
      setFound(result.gitAvailable);
      if (result.gitAvailable) onFound?.();
      else setMessage(result.gitProblem ?? ('Git wasn’t found in the usual Windows folders. ' + (canChoose ? 'Choose Browse for Git to find your installed git.exe.' : 'If Windows Setup changed PATH, reopen Lattice Aspect and check again.')));
    } catch { setMessage('Git could not be checked. Try again.'); }
    finally { setBusy(false); }
  }
  if (found) return <p role="status">Git found</p>;
  return <section className="sh-card hm-glass su-git-card" aria-label="Set up Git for Windows"><b>Set up Git for Windows</b>
    <p>Lattice Aspect uses Git to make work folders.</p>
    {included ? <><p>Git for Windows {installer.version} · {(installer.bytes / 1048576).toFixed(1)} MiB included · signed by {installer.publisher}. You’ll run {installer.file}. Windows Setup lets you choose the folder and options. You can remove Git in Windows Settings. <a href={installer.source} target="_blank" rel="noreferrer">View the official release</a></p>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void open()}>Open Git installer</button></>
      : <><p>Install Git for Windows, then click Check again for Git.</p><a href="https://gitforwindows.org/" target="_blank" rel="noreferrer">Open Git for Windows install page</a></>}
    {canChoose ? <button type="button" className="btn" disabled={busy} onClick={async () => {
      setBusy(true);
      try {
        const result = await files?.chooseGit?.();
        if (result && 'ok' in result) {
          if (result.ok) await check();
          else setMessage(result.reason ?? 'Git could not be selected.');
        }
      } catch { setMessage('The file picker could not open. Try again.'); }
      finally { setBusy(false); }
    }}>Browse for Git…</button> : <BrowsePath kind="git" label="Browse for Git…" disabled={busy} onPick={setPicked} />}
    {picked && <div><p>Use {picked} for Git? Lattice Aspect will run this program for Git commands on this PC.</p>
      <button type="button" className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await approved('/api/setup/picked-git', { path: picked }); setPicked(undefined); await check(); }
        catch (e) { setMessage((e as Error).message); } finally { setBusy(false); }
      }}>Use this program for Git</button> <button type="button" className="btn ghost" disabled={busy} onClick={() => setPicked(undefined)}>Cancel</button></div>}
    <button type="button" className="btn ghost" disabled={busy} onClick={() => void check()}>Check again for Git</button>
    <span role="status">{busy ? 'Checking your Git selection…' : message || problem}</span></section>;
}
