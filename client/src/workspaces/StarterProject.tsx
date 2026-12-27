import { useEffect, useMemo, useRef, useState } from 'react';
import { Users } from 'lucide-react';
import type { Backend } from '@shared/unified';
import { RUNTIME_KEYS, type RuntimeKey } from '@shared/runtimes';
import { ROLE_POLICY, describeAccess, permissionOptions } from '@shared/access';
import { localRuntimeOfModel } from '@shared/local-runtimes';
import { RUNTIME_SHORT, assignRuntimes, backendOf, starterSays, suggestedFolder, takesTestRole, type FolderState, type RuntimeChoice, type ShapeRole, type StarterCreateInput, type StarterResult, type StartersInfo, type TeamShape } from '@shared/starters';
import { allowedGrants, allowedGrantsNote, approvalNote, fitShared, networkNote, strataSharedNote, withinShared } from '@shared/share';
import { ApiError, request } from '../api';
import { approved } from '../setup/api';
import { Modal } from '../components/ui';
import { AgentOrb } from '../components/AgentOrb';
import { ModelControls } from '../agents/ModelControls';
import { managedApi } from '../agents/managed-api';
import { useLocalServers } from '../agents/LocalServer';
import { pickServer } from '../agents/local-server';
import { configFrom, newDraft, PermissionsChips, PermissionsEditor, stampedFrom, type PermissionDraft } from '../teams/permissions';
import { BrowsePath } from '../setup/BrowsePath';
import { shareApi } from '../share/api';

/**
 * A starter project's one dialog (upgrade plan C, with 5.4). Each teammate is set up as the New team form sets one up, with
 * its own pieces: the runtime (only tools detection found, signed in first), the model from that runtime's own list
 * (ModelControls; Local · Strata from its server, as New agent picks it), the permissions a new teammate starts with
 * (newDraft, the same seed as New team; the chips the agent cards use, and the editor under "Change permissions"), and
 * the same trust acknowledgement New team asks for. What happens is said in one sentence from what the folder is now
 * (GET /api/starters/folder), before anything is made. Create posts to /api/starters with the page key and this start's
 * approval token; nothing is sent and no agent starts.
 *
 * A shared team (addition D, shared/share.ts) uses this same dialog: its shape is a starter's shape, each role offered on
 * the runtime the file suggests when this PC has it (otherwise one it has, and the card says so), with the model it
 * suggests, and permissions fitted under the file's ceiling (fitShared); the card says plainly when a choice would get
 * more than the file allows (withinShared) and Create waits until it does not. Create posts the file again to
 * /api/share/team, which reads it afresh and makes the team by the starters' own path.
 */
export const startersApi = {
  info: () => request<StartersInfo>('GET', '/api/starters'),
  folder: (path: string, starter: string | undefined, kind: TeamShape['folder'] = 'new') => request<FolderState>('GET', `/api/starters/folder?${starter ? `starter=${encodeURIComponent(starter)}` : `folder=${kind}`}&path=${encodeURIComponent(path)}`),
  create: (input: StarterCreateInput) => approved<StarterResult>('/api/starters', input),
};

/** Each runtime keeps one hue on its orb wherever the first screen offers it (its place in the detection list). */
export const runtimeSlot = (key: RuntimeKey): number => RUNTIME_KEYS.indexOf(key);

const newKey = () => crypto.randomUUID().replace(/-/g, '');

/**
 * A new teammate's permissions for a role on a runtime, exactly as New team seeds them (TeamPanel row, runtime-limit). A
 * role that looks things up on the web (the Researcher) whose network would start off gets the runtime's "Ask when
 * needed" where the runtime offers it: off until the person grants it, offered when the agent asks. Never on by itself.
 */
export function draftFor(runtime: RuntimeKey, role: Pick<ShapeRole, 'role' | 'looksUp'> | 'edit' | 'review'): PermissionDraft {
  const { role: kind, looksUp } = typeof role === 'string' ? { role, looksUp: false } : role;
  const { backend, localRuntime } = backendOf(runtime);
  const draft = newDraft(backend, { policy: ROLE_POLICY[kind], ...(kind === 'test' ? { role: 'test' as const } : {}), ...(localRuntime === 'hermes' ? { localRuntime: 'hermes' as const, network: 'on' as const } : {}) });
  return looksUp && draft.network === 'off' && asksForNetwork(backend, draft.access) ? { ...draft, network: 'ask' } : draft;
}
/** A shared role's teammate on a runtime: New team's seed, fitted under the file's ceiling (never wider, never Trusted). */
export const sharedDraftFor = (runtime: RuntimeKey, role: ShapeRole): PermissionDraft => fitShared(backendOf(runtime).backend, draftFor(runtime, role), role);
/** Whether a runtime offers "Ask when needed" for its network in this filesystem mode (shared/access.ts permissionOptions). */
export const asksForNetwork = (backend: Backend, access: PermissionDraft['access']): boolean => !!permissionOptions(backend, access).network.find((n) => n.value === 'ask')?.available;

/** What a role that looks things up can do on the web with its network as it is now, in words for its card. */
export function lookUpNote(backend: Backend, d: PermissionDraft): string {
  if (d.network === 'on') return 'Its network is on, so it can look things up on the web.';
  if (d.network === 'ask') return 'It asks you before it looks anything up on the web. Say yes when it asks, or allow the network for the task.';
  return asksForNetwork(backend, d.access) ? 'Its network is off, so it can’t look anything up on the web. Under Change permissions, set Network to Ask when needed (it asks you first) or On.' : 'Its network is off, so it can’t look anything up on the web, and this AI tool can’t ask first. Turn its network on under Change permissions if it should search the web.';
}

/** An answer from the service that says nothing of the attempt is left: only then does a retry need a new key. */
export const NOTHING_LEFT = /(?:Nothing was made|nothing is left behind)\.$/;

export interface Row { runtime: RuntimeKey | ''; model: string; effort: string; perm?: PermissionDraft; endpoint?: string }

/** A shared file's team (addition D): the file itself, sent again on Create, and its name. */
export interface SharedTeam { file: unknown; label: string }

/**
 * The runtime each role starts on: the one a shared role suggests when this PC has it; otherwise, for a shared role, the tool
 * here that can be held to the file most closely (one its fitted draft keeps within the file, then one with an approvals
 * setting as narrow as the file's), as a starter would assign them among equals; a starter's roles as a starter assigns them.
 */
export function startingRuntimes(roles: readonly ShapeRole[], choices: readonly RuntimeChoice[], shared = false): Array<RuntimeKey | undefined> {
  const assigned = assignRuntimes(roles, choices);
  return roles.map((r, i) => {
    // a Test role goes only to a tool that can take one (Claude, Codex)
    const offered = roleChoices(r, choices);
    if (r.prefer?.runtime && offered.some((c) => c.key === r.prefer!.runtime)) return r.prefer.runtime;
    if (!offered.length) return undefined;
    if (!shared) return assigned[i] && offered.some((c) => c.key === assigned[i]) ? assigned[i] : offered[0]!.key;
    const usable = offered.filter((c) => c.signedIn !== 'no'), pool = (usable.length ? usable : offered).map((c) => c.key);
    const cost = (k: RuntimeKey) => { const { backend } = backendOf(k), d = sharedDraftFor(k, r); return (withinShared(backend, stampedFrom(backend, { model: 'model' }, d), r).length ? 2 : 0) + (approvalNote(backend, d.access, r, '') ? 1 : 0); };
    const best = Math.min(...pool.map(cost));
    return assigned[i] && pool.includes(assigned[i]!) && cost(assigned[i]!) === best ? assigned[i] : pool.find((k) => cost(k) === best);
  });
}

/** The tools a role may be given here: every tool found, except a Test role needs a runtime whose command tool can run it. */
export const roleChoices = (role: Pick<ShapeRole, 'role'>, choices: readonly RuntimeChoice[]): RuntimeChoice[] => (role.role === 'test' ? choices.filter((c) => takesTestRole(c.key)) : [...choices]);

/** The team a dialog sends at Create (a starter's or a shared file's form; the setup guide sends it to its step instead, B). */
export type TeamFormInput = Omit<StarterCreateInput, 'starter'> & { objective?: string; firstMessage?: string };

export function StarterDialog({ starter, folderRoot, choices, onClose, onMade, shared, initial, create: createWith }: { starter: TeamShape & { id?: string }; folderRoot: string; choices: readonly RuntimeChoice[]; onClose: () => void; onMade: (r: StarterResult) => void; shared?: SharedTeam; /** The name and folder a setup guide's step named (B). */ initial?: { name?: string; folder?: string }; /** Where Create goes instead of the starters' or shared setups' route (the setup guide's step, B). */ create?: (input: TeamFormInput) => Promise<StarterResult> }) {
  const [name, setName] = useState(initial?.name ?? starter.projectName);
  const [folder, setFolder] = useState(() => initial?.folder ?? suggestedFolder(folderRoot, starter));
  const [state, setState] = useState<FolderState>();
  const seed = (k: RuntimeKey, role: ShapeRole): Partial<Row> => ({ perm: shared ? sharedDraftFor(k, role) : draftFor(k, role), ...(shared && role.prefer?.runtime === k && role.prefer.effort ? { effort: role.prefer.effort } : {}) });
  const [rows, setRows] = useState<Row[]>(() => startingRuntimes(starter.roles, choices, !!shared).map((k, i) => ({ runtime: k ?? '', model: '', effort: '', ...(k ? seed(k, starter.roles[i]!) : {}) })));
  const [trust, setTrust] = useState(false);
  // a shared team's objective and first message, the file's words shown in full and editable before Create (addition D)
  const [objective, setObjective] = useState(starter.objective);
  const [firstMessage, setFirstMessage] = useState(starter.firstMessage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // one key per filled-in form: a changed form gets a new one. After a failure the key is kept unless the service answered
  // that nothing of the attempt is left: an answer that never came back may have been a Create that worked, and the same
  // key then finds what it made instead of making a second team
  const key = useRef(newKey());
  useEffect(() => { key.current = newKey(); }, [name, folder, rows, trust, objective, firstMessage]);
  // what the folder is now, read again once typing pauses (the service applies its folder rules before it looks at anything)
  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => { if (folder.trim()) void startersApi.folder(folder.trim(), starter.id, starter.folder).then((s) => live && setState(s), (e: Error) => live && setState({ path: folder.trim(), state: 'refused', reason: e.message })); else setState(undefined); }, 400);
    return () => { live = false; window.clearTimeout(t); };
  }, [folder, starter.id, starter.folder]);
  // the folder field shows the end of a long path (the folder's own name) whenever it is not being typed in
  const folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // after layout, and again once the dialog has its width (it rises into place): a scroll set before that is lost
    const end = () => { const el = folderInput.current; if (el && el.ownerDocument.activeElement !== el) el.scrollLeft = el.scrollWidth; };
    const frame = requestAnimationFrame(end), late = window.setTimeout(end, 450);
    return () => { cancelAnimationFrame(frame); window.clearTimeout(late); };
  }, [folder]);
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pick = (i: number, runtime: RuntimeKey | '') => set(i, { runtime, model: '', effort: '', endpoint: undefined, perm: undefined, ...(runtime ? seed(runtime, starter.roles[i]!) : {}) });
  const team = rows.map((r, i) => ({ r, role: starter.roles[i]! })).filter((x) => x.r.runtime);
  // a shared role: what its choice would get beyond the file's ceiling (the service refuses the same), in plain words
  const beyond = (r: Row, role: ShapeRole): string[] => { if (!shared || !r.runtime || !r.perm) return []; const { backend } = backendOf(r.runtime); return withinShared(backend, stampedFrom(backend, { model: r.model || 'model' }, r.perm), role); };
  const over = team.find((x) => beyond(x.r, x.role).length);
  const says = useMemo(() => starterSays(starter, state, starter.roles.map((role, i) => ({ title: role.title, label: rows[i]?.runtime ? RUNTIME_SHORT[rows[i]!.runtime as RuntimeKey] : undefined })), choices.length > 0), [starter, state, rows, choices.length]);
  const missing = !name.trim() ? 'Name it.' : !folder.trim() ? 'Choose its folder.' : !state ? 'Checking the folder…' : state.state === 'refused' ? 'Choose another folder.' : state.state === 'missing' && starter.folder === 'existing' ? 'Choose the folder your code is in.' : team.find((x) => !x.r.model) ? `Choose a model for ${team.find((x) => !x.r.model)!.role.title}.` : over ? `${over.role.title} would get more than this file allows.` : team.length && !trust ? 'Tick the trust line first.' : undefined;
  const create = async () => {
    if (missing || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const members = team.map(({ r, role }) => {
        const { backend, localRuntime } = backendOf(r.runtime as RuntimeKey);
        return { role: role.key, runtime: r.runtime as RuntimeKey, config: { ...configFrom(backend, { model: r.model, ...(r.effort ? { effort: r.effort } : {}) }, r.perm!), ...(localRuntime === 'strata' && r.endpoint ? { localEndpoint: r.endpoint } : {}) } };
      });
      const input = { key: key.current, name: name.trim(), folder: folder.trim(), trust, members };
      onMade(createWith ? await createWith(shared ? { ...input, objective, firstMessage } : input) : shared ? await shareApi.team({ ...input, file: shared.file, objective, firstMessage }) : await startersApi.create({ ...input, starter: starter.id as StarterCreateInput['starter'] }));
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && NOTHING_LEFT.test(e.message)) key.current = newKey();
      setBusy(false);
    }
  };
  return (
    <Modal
      title={shared ? `Import ${starter.name}` : starter.name}
      onClose={() => { if (!busy) onClose(); }}
      footer={<><span className="faint small sh-why" role="status">{missing ?? ''}</span><span className="grow" /><button className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button><button className="btn primary" data-autofocus disabled={!!missing || busy} onClick={() => void create()}>{busy ? 'Creating…' : 'Create'}</button></>}
    >
      <div className="sh-starter">
        <p className="sh-starter-what">{starter.what}{shared ? <span className="faint"> Shared as “{shared.label}”. Each agent gets at most what the file allows, and never Trusted. Change permissions can limit it further.</span> : null}</p>
        <div className="sh-fields">
          <label className="su-field">
            <span>Project name</span>
            <input className="input" value={name} maxLength={120} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="su-field sh-folder">
            <label htmlFor="starter-project-folder">{starter.folder === 'existing' ? 'The folder your code is in' : 'Folder'}</label>
            <div className="sh-folder-row">
              <input id="starter-project-folder" ref={folderInput} className="input mono" value={folder} title={folder} placeholder={starter.folder === 'existing' ? 'C:\\Users\\you\\Projects\\my-app' : ''} disabled={busy} onChange={(e) => setFolder(e.target.value)} onBlur={(e) => { e.currentTarget.scrollLeft = e.currentTarget.scrollWidth; }} />
              <BrowsePath disabled={busy} initialPath={folder} onPick={setFolder} />
            </div>
          </div>
        </div>
        {shared ? (
          <div className="sh-fields-wide">
            <label className="su-field">
              <span>Objective · every agent reads it. This text comes from the file. Change it as you like.</span>
              <textarea className="input" rows={3} maxLength={1000} value={objective} disabled={busy} onChange={(e) => setObjective(e.target.value)} />
            </label>
            {objective.trim() && objective.trim() === starter.objective.trim() ? <p className="faint small">While it stays as the file wrote it, the agents are told it came from a shared file and isn’t your words. Change it here, or save it in the Team panel.</p> : null}
            <label className="su-field">
              <span>First message · waits in the team conversation for you to send{starter.firstMessage ? '. This text comes from the file. Change it as you like' : ''}</span>
              <textarea className="input" rows={2} maxLength={4000} value={firstMessage} disabled={busy} onChange={(e) => setFirstMessage(e.target.value)} />
            </label>
          </div>
        ) : null}
        {state && state.state !== 'refused' && state.git && team.some((x) => x.role.role === 'edit') ? <p className="faint small">This folder is a Git repository. Here the editor works in the folder itself. New team in the Team panel can instead give each editor a separate copy (a worktree) to merge back.</p> : null}
        {choices.length ? <div className="sh-team" role="group" aria-label="The team">
          <div className="sh-team-head"><Users size={14} aria-hidden /> <b>The team</b> <span className="faint small">a new agent for each role, not started yet</span></div>
          {starter.roles.map((role, i) => {
            const r = rows[i]!, choice = choices.find((c) => c.key === r.runtime);
            const backend = r.runtime ? backendOf(r.runtime).backend : undefined;
            const summary = backend && r.perm ? describeAccess({ provider: backend, config: stampedFrom(backend, { model: r.model }, r.perm), cwd: 'its folder' }) : undefined;
            const wants = shared ? role.prefer?.runtime : undefined, away = wants && !choices.some((c) => c.key === wants), wider = beyond(r, role);
            const narrowest = shared && backend && r.perm ? approvalNote(backend, r.perm.access, role, r.runtime ? RUNTIME_SHORT[r.runtime] : backend) : undefined;
            return (
              <div key={role.key} className="sh-agent">
                {r.runtime ? <AgentOrb slot={i} tone="idle" size={34} /> : <span className="sh-orb-empty sm" aria-hidden />}
                <div className="sh-agent-body">
                  <div className="sh-agent-head">
                    <b>{role.title}</b>
                    <span className="faint small">@{role.handle}</span>
                    <select className="select sh-agent-runtime" aria-label={`Tool for ${role.title}`} value={r.runtime} disabled={busy} onChange={(e) => pick(i, e.target.value as RuntimeKey | '')}>
                      {roleChoices(role, choices).map((c) => <option key={c.key} value={c.key} title={c.label}>{RUNTIME_SHORT[c.key]}{c.signedIn === 'no' ? ' · not signed in' : ''}</option>)}
                      <option value="">No agent for this role</option>
                    </select>
                  </div>
                  {role.does ? <span className="sh-agent-does">{role.does}</span> : null}
                  {wants ? <span className="faint small">{away ? `This file suggests ${RUNTIME_SHORT[wants]}, which is not on this PC: ${r.runtime ? `${RUNTIME_SHORT[r.runtime]} is chosen instead` : 'choose a tool you have'}.` : `This file suggests ${RUNTIME_SHORT[wants]}${role.prefer?.model ? ` with ${role.prefer.model}` : ''}.`}</span> : null}
                  {r.runtime && backend ? (
                    <>
                      <div className="sh-agent-model">
                        <AgentModel runtime={r.runtime} backend={backend} row={r} onChange={(p) => set(i, p)} prefer={shared && role.prefer?.runtime === r.runtime ? role.prefer.model : undefined} />
                      </div>
                      {summary ? <span className="sh-agent-access"><PermissionsChips summary={summary} /><span className={`perm-tag r-${summary.reads}`}>{summary.reads === 'folder' ? 'reads its folder' : 'reads beyond its folder'}</span></span> : null}
                      {role.looksUp && r.perm ? <p className={`small sh-agent-web${r.perm.network === 'off' ? ' sh-signal' : ''}`}>{lookUpNote(backend, r.perm)}</p> : null}
                      {wider.length ? <p className="sh-signal small" role="status">More than this file allows: {wider.join('; ')}. Choose another AI tool, limit it under Change permissions, or choose No agent for this role.</p> : null}
                      {narrowest && !wider.length ? <p className="faint small">{narrowest}</p> : null}
                      {shared && r.perm ? (() => { const n = networkNote(backend, r.perm.access, role, r.perm.network, RUNTIME_SHORT[r.runtime as RuntimeKey]); return n ? <p className="faint small">{n}</p> : null; })() : null}
                      {shared && r.perm ? (() => { const g = allowedGrantsNote(allowedGrants(backend, r.perm.access, role, r.perm.grants)); return g ? <p className="faint small">{g}</p> : null; })() : null}
                      {shared && r.perm && !wider.length ? (() => { const s = strataSharedNote(backend, r.perm); return s ? <p className="faint small">{s}</p> : null; })() : null}
                      {role.role === 'test' && roleChoices(role, choices).length < choices.length ? <p className="faint small">A Test role is offered only for AI tools that can run commands for this teammate.</p> : null}
                      {choice?.signedIn === 'no' ? <p className="sh-signal small">{RUNTIME_SHORT[choice.key]} says it is not signed in{choice.signInCommand ? <>: run <code>{choice.signInCommand}</code> in a terminal before its first message</> : ''}.</p> : null}
                      <details className="sh-agent-perm">
                        <summary>Change permissions</summary>
                        <PermissionsEditor key={`${role.key}:${r.runtime}`} provider={backend} value={r.perm!} onChange={(perm) => set(i, { perm })} compact />
                      </details>
                    </>
                  ) : <span className="faint small">No agent for this role.</span>}
                </div>
              </div>
            );
          })}
        </div> : null}
        {team.length ? <label className="managed-check sh-trust"><input type="checkbox" checked={trust} disabled={busy} onChange={(e) => setTrust(e.target.checked)} /> I trust these AI tools and the chosen folder. Apply each teammate’s limits to its work.</label> : null}
        <p className="sh-says" role="status"><span className="sh-says-label">What happens</span>{says}</p>
        {error ? <p className="err" role="alert">{error}</p> : null}
      </div>
    </Modal>
  );
}

/** The model for one teammate, from its runtime's own list: ModelControls (New team's), or Local's own sub-runtime. */
export function AgentModel({ runtime, backend, row, onChange, prefer, onReadFailure }: { runtime: RuntimeKey; backend: Backend; row: Row; onChange: (p: Partial<Row>) => void; prefer?: string; onReadFailure?: () => void }) {
  if (runtime === 'local-strata') return <StrataModel row={row} onChange={onChange} />;
  if (runtime === 'local-hermes') return <HermesModel row={row} onChange={onChange} />;
  return <ModelControls onReadFailure={onReadFailure} provider={backend} model={row.model} effort={row.effort} prefer={prefer} approvals={row.perm?.approvals} onModel={(model) => onChange({ model })} onEffort={(effort) => onChange({ effort })} />;
}

/** Local · Hermes: the models Hermes lists (they read "Hermes · …"), as New agent shows them. */
function HermesModel({ row, onChange }: { row: Row; onChange: (p: Partial<Row>) => void }) {
  const [models, setModels] = useState<Array<{ id: string; label: string }>>(), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void managedApi.catalog('local').then((c) => { if (!live) return; const list = c.models.filter((m) => localRuntimeOfModel(m.id) === 'hermes'); setModels(list); if (!row.model && list[0]) onChange({ model: list[0].id }); if (!list.length) setError(c.subRuntimes?.find((s) => s.id === 'hermes')?.reason ?? 'Hermes listed no model.'); }, (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return models?.length ? <label>Model<select value={row.model} onChange={(e) => onChange({ model: e.target.value })}>{models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label> : <span className="faint small">{error || 'Reading Hermes’ models…'}</span>;
}

/** Local · Strata: its server and that server's models, as New agent picks them (a model of another server never). */
function StrataModel({ row, onChange }: { row: Row; onChange: (p: Partial<Row>) => void }) {
  const servers = useLocalServers(true), server = pickServer(servers.list, row.endpoint);
  const models = server?.state === 'running' ? (server.models ?? []).map((m) => `strata:${m.id}`) : [];
  useEffect(() => { if (!row.endpoint && servers.list?.[0]) onChange({ endpoint: servers.list[0].id }); }, [servers.list]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (models.length && !models.includes(row.model)) onChange({ model: models[0]! }); else if (servers.list && !models.length && row.model) onChange({ model: '' }); }, [models.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!servers.list) return <span className="faint small">{servers.error || 'Reading the Local servers…'}</span>;
  if (!server) return <span className="faint small">No Local server is set up.</span>;
  return (
    <>
      {servers.list.length > 1 ? <label>Server<select value={server.id} onChange={(e) => onChange({ endpoint: e.target.value, model: '' })}>{servers.list.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label> : null}
      {models.length ? <label>Model<select value={row.model} onChange={(e) => onChange({ model: e.target.value })}>{models.map((m) => <option key={m} value={m}>{m.slice('strata:'.length)}</option>)}</select></label> : <span className="faint small">{server.label} isn’t running. Start it from New agent first. Its models show once it answers.</span>}
    </>
  );
}
