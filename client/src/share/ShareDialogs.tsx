import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileUp, TriangleAlert } from 'lucide-react';
import { SHARE_KIND_LABEL, SHARE_LIMITS, permissionWords, type ShareFile, type ShownText } from '@shared/share';
import { RUNTIME_SHORT, runtimeChoices, type StarterResult } from '@shared/starters';
import type { ConnectionRow } from '@shared/connections';
import { Modal } from '../components/ui';
import { useApp } from '../store';
import { useRuntimeDetection } from '../agents/runtimes';
import { agentsQuery } from '../queries/shared';
import { panelType } from '../panels/registry';
import { wsApi } from '../workspaces/api';
import { useWorkspaces } from '../workspaces/store';
import { dock } from '../workspaces/dock';
import { StarterDialog, startersApi } from '../workspaces/StarterProject';
import { landOnTeam } from '../workspaces/StartHere';
import { fmtBytes } from '../panels/util';
import { shareApi, type ExportTarget, type ShareCheck, type ShareExport } from './api';
import { CONNECTIONS_CHANGED, useShare, type Exporting } from './store';
import '../panels/platform.css';

/**
 * Share a setup (upgrade plan, addition D): one Export dialog, opened where the thing is (a team's actions, a workspace's
 * menu, Connections' skills), and one Import place (Settings › Shared setups). Export shows what the file will hold, what
 * was left out and what importing it makes, then saves it. Import reads a file the person chooses, has the service check
 * it (strictly; nothing runs) and says what it will make before anything is made: a team goes on to the starter dialog
 * itself (the same form, acknowledgement and creation code), a workspace is added as a new arrangement, skills are added to
 * Connections off. Nothing is sent, started or granted by either.
 */

export function ShareHost() {
  const exporting = useShare((s) => s.exporting), importing = useShare((s) => s.importing);
  return (
    <>
      {exporting ? <ExportDialog key={JSON.stringify(exporting)} target={exporting} onClose={() => useShare.setState({ exporting: undefined })} /> : null}
      {importing ? <ImportDialog onClose={() => useShare.setState({ importing: false })} /> : null}
    </>
  );
}

const panelName = (type: string): string => panelType(type)?.title ?? `${type} (this version doesn’t have this panel, so it shows as unavailable)`;

/** What a file holds, in the words the rest of the app uses: each role with what it may do, each panel, each skill's files. */
export function ShareContents({ file }: { file: ShareFile }) {
  if (file.kind === 'team') {
    return (
      <ul className="pf-crew" aria-label="The team">
        {file.team.roles.map((r) => (
          <li key={r.key} className="small">
            <b>{r.title}</b> <span className="faint">@{r.handle}</span>
            {r.prefer?.runtime ? <span className="faint"> · on {RUNTIME_SHORT[r.prefer.runtime]}{r.prefer.model ? ` (${r.prefer.model})` : ''}</span> : null}
            <br />
            <span className="faint tiny">At most: {permissionWords(r)}</span>
          </li>
        ))}
      </ul>
    );
  }
  if (file.kind === 'workspace') return <ul className="pf-crew" aria-label="Panels">{file.workspace.panels.map((p) => <li key={p.key} className="small">{panelName(p.type)}</li>)}</ul>;
  return (
    <ul className="pf-crew" aria-label="Skills">
      {file.skills.map((s) => (
        <li key={s.name} className="small">
          <b>{s.name}</b>{s.description ? <span className="faint">: {s.description}</span> : null}
          <br />
          <span className="faint tiny">{s.files.map((f) => f.path).join(', ')}</span>
        </li>
      ))}
    </ul>
  );
}

function Said({ label, lines, mono }: { label: string; lines: string[]; mono?: boolean }) {
  if (!lines.length) return null;
  return (
    <section className="sh-says" aria-label={label}>
      <span className="sh-says-label">{label}</span>
      <ul className="sy-may">{lines.map((l) => <li key={l} className={mono ? 'small mono' : 'small'}>{l}</li>)}</ul>
    </section>
  );
}

/**
 * Every text a file carries that someone wrote, word for word (shared/share.ts shareShown): short ones beside what they
 * are, long ones (an objective, a first message) in full, and each skill file's text under its path, to open and read.
 */
export function ShownTexts({ shown }: { shown: ShownText[] }) {
  const files = shown.filter((s) => s.long && s.mono), rest = shown.filter((s) => !(s.long && s.mono));
  return (
    <section aria-label="Every text in the file">
      <span className="sh-says-label">Every text in the file, word for word</span>
      <dl className="sy-dl sh-shown-list">
        {rest.map((s, i) => (
          <div key={`${s.label}:${i}`} className="sh-shown-row">
            <dt>{s.label}</dt>
            <dd>{s.long ? <pre className="small sh-shown">{s.text}</pre> : <span className={s.mono ? 'mono small' : 'small'}>{s.text}</span>}</dd>
          </div>
        ))}
      </dl>
      {files.length ? (
        <div className="sh-shown-files">
          {files.map((s) => (
            <details key={s.label}>
              <summary className="small mono">{s.label} <span className="faint">{fmtBytes(new TextEncoder().encode(s.text).length)}</span></summary>
              <pre className="tiny sh-shown">{s.text}</pre>
            </details>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** Saves exactly the file that was shown: the page writes it, so nothing is built again between looking and saving. */
function saveFile(file: ShareFile, name: string): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function ExportDialog({ target, onClose }: { target: Exporting; onClose: () => void }) {
  const [chosen, setChosen] = useState<string[] | undefined>(target.kind === 'skills' ? target.ids : undefined);
  const [draft, setDraft] = useState(false);
  const ready: ExportTarget | undefined = target.kind === 'skills' ? (chosen?.length ? { kind: 'skills', ids: chosen } : undefined) : target.kind === 'team' ? { ...target, draft } : target;
  const [out, setOut] = useState<ShareExport>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!ready) return;
    let live = true;
    setOut(undefined); setError(undefined);
    void shareApi.preview(ready).then((r) => live && setOut(r), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [JSON.stringify(ready)]); // eslint-disable-line react-hooks/exhaustive-deps
  const what = target.kind === 'skills' ? 'skills' : target.kind === 'team' ? 'this team' : 'this workspace';
  return (
    <Modal
      title={`Export ${what} to share`}
      onClose={onClose}
      footer={<><span className="grow" /><button className="btn ghost" onClick={onClose}>{out ? 'Cancel' : 'Close'}</button>{out ? <button className="btn primary" data-autofocus onClick={() => { saveFile(out.file, out.fileName); onClose(); }}><Download size={13} /> Save the file</button> : null}</>}
    >
      <div className="sh-starter">
        <p className="sh-starter-what">One file someone else can import into their own Lattice Aspect. Everything it holds is shown below, word for word{target.kind === 'skills' ? ' (open each file to read it)' : ''}: read it before you save, since it goes wherever you post it. It never holds a conversation{target.kind === 'team' ? ' (the unsent message in the team conversation only if you tick it)' : ''}, a note, an account, a key or a usage figure, and none of your folders but what a skill's own text names, shown below.</p>
        {target.kind === 'skills' && !ready ? <SkillChooser onChoose={setChosen} /> : null}
        {error ? <p className="err" role="alert">{error}</p> : null}
        {ready && !out && !error ? <p className="faint small">Preparing the file…</p> : null}
        {out ? (
          <>
            <p className="small">“{out.file.name}”, {SHARE_KIND_LABEL[out.file.kind]}, saved as <span className="mono">{out.fileName}</span></p>
            {out.file.kind === 'team' ? <ShareContents file={out.file} /> : null}
            {out.draft?.available ? <label className="managed-check small"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Carry the unsent message in the team conversation as the first message (shown below once ticked)</label> : null}
            <ShownTexts shown={out.shown} />
            {out.paths?.length ? <Said label="Paths in the text, as they will travel" lines={out.paths} mono /> : null}
            <Said label="Importing it" lines={out.says} />
            <Said label="Left out" lines={out.left.map((l) => `${l.charAt(0).toUpperCase()}${l.slice(1)}.`)} />
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/** Which skills to share: those a tool of yours has (Claude Code's and Codex's, yours and your projects'), never a preinstalled one. */
function SkillChooser({ onChoose }: { onChoose: (ids: string[]) => void }) {
  const [rows, setRows] = useState<ConnectionRow[]>();
  const [error, setError] = useState<string>();
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => { void wsApi.connections().then((r) => setRows(r.rows.filter((x) => x.manifest.kind === 'skill' && x.skill && x.skill.level !== 'built-in')), (e: Error) => setError(e.message)); }, []);
  if (error) return <p className="err" role="alert">{error}</p>;
  if (!rows) return <p className="faint small">Reading your skills…</p>;
  if (!rows.length) return <p className="faint small">No skill of yours was found in the tools Lattice Aspect reads.</p>;
  return (
    <div className="sh-team" role="group" aria-label="Skills to share">
      {rows.map((r) => (
        <label key={r.id} className="managed-check small">
          <input type="checkbox" checked={picked.includes(r.id)} disabled={!picked.includes(r.id) && picked.length >= SHARE_LIMITS.skills} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, r.id] : p.filter((x) => x !== r.id)))} />
          <b>{r.manifest.name}</b> <span className="faint">{r.skill!.files.length + r.skill!.moreFiles} files{r.skill!.scan.scripts.length ? `, scripts: ${r.skill!.scan.scripts.join(', ')}` : ''}</span>
        </label>
      ))}
      <div className="tl-row"><button className="btn sm" disabled={!picked.length} onClick={() => onChoose(picked)}>Prepare the file</button></div>
    </div>
  );
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<unknown>();
  const [check, setCheck] = useState<ShareCheck>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useApp((s) => s.toast);
  const { detection } = useRuntimeDetection(true);
  const choices = useMemo(() => runtimeChoices(detection), [detection]);
  const [folderRoot, setFolderRoot] = useState('');
  useEffect(() => { void startersApi.info().then((i) => setFolderRoot(i.folderRoot), () => undefined); }, []);

  const read = async (f: File) => {
    setError(undefined); setCheck(undefined); setFile(undefined);
    if (f.size > SHARE_LIMITS.bytes) return setError(`That file is larger than ${SHARE_LIMITS.bytes / 1024 / 1024} MB, so it is not read.`);
    let raw: unknown;
    try { raw = JSON.parse(await f.text()); } catch { return setError('That isn’t a Lattice Aspect setup file.'); }
    setBusy(true);
    try { setCheck(await shareApi.check(raw)); setFile(raw); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const make = async () => {
    if (!check || !file) return;
    setBusy(true); setError(undefined);
    try {
      if (check.kind === 'workspace') {
        const r = await shareApi.workspace(file);
        const payload = await wsApi.load();
        useWorkspaces.setState({ workspaces: payload.state.order.map((id) => payload.state.workspaces.find((w) => w.id === id)!).filter(Boolean), order: payload.state.order });
        toast(r.message, 'ok');
        onClose();
        void dock.switchTo(r.workspace.id);
      } else if (check.kind === 'skills') {
        const r = await shareApi.skills(file);
        toast(r.message, 'ok');
        onClose();
        // an open Connections panel reads again, so the skills just added show there, off
        window.dispatchEvent(new Event(CONNECTIONS_CHANGED));
        dock.open('connections', {});
      } else setTeamOpen(true);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const madeTeam = (r: StarterResult) => {
    onClose();
    void useApp.getState().load();
    agentsQuery.refresh();
    toast(r.message, 'ok');
    void landOnTeam(r);
  };

  if (teamOpen && check?.file.kind === 'team') return <StarterDialog starter={check.file.team} folderRoot={folderRoot} choices={choices} shared={{ file, label: check.name }} onClose={() => setTeamOpen(false)} onMade={madeTeam} />;
  const verb = check?.kind === 'team' ? 'Continue' : check?.kind === 'workspace' ? 'Add the workspace' : 'Add to Connections, off';
  return (
    <Modal
      title={check ? `Import ${SHARE_KIND_LABEL[check.kind]}: ${check.name}` : 'Import a shared setup'}
      onClose={() => { if (!busy) onClose(); }}
      footer={<><span className="grow" /><button className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button>{check ? <button className="btn primary" data-autofocus disabled={busy} onClick={() => void make()}>{busy ? 'Adding…' : verb}</button> : null}</>}
    >
      <div className="sh-starter">
        <p className="sh-starter-what">A team, a workspace or a set of skills someone exported from Lattice Aspect. The file is checked first. Nothing in it runs, and nothing is made until you say so.</p>
        <div className="tl-row">
          <button className="btn sm" disabled={busy} onClick={() => input.current?.click()}><FileUp size={13} /> {check ? 'Choose another file…' : 'Choose a file…'}</button>
          <input ref={input} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void read(f); }} />
        </div>
        {error ? <p className="err" role="alert">{error}</p> : null}
        {busy && !check ? <p className="faint small">Checking the file…</p> : null}
        {check ? (
          <>
            {check.about ? <p className="small">{check.about}</p> : null}
            <Said label="What this will make" lines={check.says} />
            {check.team ? (
              <ul className="pf-crew" aria-label="Each agent">
                {check.team.roles.map((r) => (
                  <li key={r.key} className="small">
                    <b>{r.title}</b> <span className="faint tiny">at most: {r.may}</span>
                    {r.prefers ? <><br /><span className={r.found ? 'faint tiny' : 'sh-signal tiny'}>{r.found ? `Suggests ${r.prefers}, which this PC has.` : `Suggests ${r.prefers}, which is not on this PC: you choose a tool you have in the next step.`}</span></> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {check.workspace ? <ShareContents file={check.file} /> : null}
            {check.kind !== 'skills' ? <ShownTexts shown={check.shown} /> : null}
            {check.skills ? (
              <ul className="pf-crew" aria-label="Each skill">
                {check.skills.map((s) => (
                  <li key={s.name} className="pf-member">
                    <div className="pf-member-head"><b>{s.name}</b>{s.exists ? <span className="sh-signal tiny"> already shared with you: remove it in Connections first</span> : null}</div>
                    {s.description ? <p className="tiny">{s.description}</p> : null}
                    {s.scripts.length ? <p className="sh-signal tiny" role="status"><TriangleAlert size={11} aria-hidden /> Carries {s.scripts.length === 1 ? 'a script' : `${s.scripts.length} scripts`}: {s.scripts.join(', ')}. Nothing runs on import. Once installed for a tool, that tool may run it.</p> : <p className="faint tiny">No scripts.</p>}
                    {s.network.length ? <p className="tiny">Mentions the network: {s.network.slice(0, 3).join(' · ')}</p> : null}
                    {s.shell.length ? <p className="tiny">Mentions shell commands: {s.shell.slice(0, 3).join(' · ')}</p> : null}
                    <ul className="pf-crew">{s.files.map((f) => <li key={f.path} className="tiny">{f.path} <span className="faint">{fmtBytes(f.bytes)}{f.script ? ', script' : ''}</span></li>)}</ul>
                  </li>
                ))}
              </ul>
            ) : null}
            {check.kind === 'skills' ? <ShownTexts shown={check.shown} /> : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
