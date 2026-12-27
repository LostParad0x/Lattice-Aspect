import { useCallback, useEffect, useRef, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { useWs } from '../store';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { offeredRuntimes } from '../modules';
import { newAgentStart, readNewAgentLast } from '../agents/capability';
import { ADD_TO_TEAM, ADD_TO_TEAM_NOTE, type LocalTeammate } from '@shared/local-team';

/**
 * "Add it to my team" (2026-11-23; shared/local-team.ts, server/local/team.ts, docs/LOCAL-MODELS.md §26): the one press that
 * makes a running local model an agent of the owner's and opens its conversation. Shown on the one-press card once its
 * server runs and on each running launch profile of the Servers tab. The agent gets New agent's own permissions and the
 * project New agent would start in (the workspace's, else the one last used), and nothing is sent: the composer is where
 * the first message is written. Once an agent is bound to the server, the button opens it instead, and a quiet link adds
 * another.
 */

/** The Local · Strata agents bound to an endpoint, read when shown and again after an add. */
export function useLocalTeam(visible: boolean) {
  const [team, setTeam] = useState<LocalTeammate[]>();
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const load = useCallback(() => wsApi.localTeam().then((r) => { if (live.current) setTeam(r.teammates); }).catch(() => undefined), []);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);
  return { team, load };
}

/** The project a new agent starts in, as New agent chooses it: the workspace's, else the one last used while it is offered. */
function useTeamProject(workspaceProject?: string): string | undefined {
  const ws = useWs();
  const runtimes = offeredRuntimes(MANAGED_RUNTIMES);
  const projects = ws?.projects.filter((p) => !!p.rootPath && !p.archived);
  const start = newAgentStart({ runtimes, provider: 'local', localRuntime: 'strata', ...(workspaceProject ? { workspaceProject } : {}), last: readNewAgentLast(runtimes), ...(projects ? { projects } : {}) });
  return start.projectId && projects?.some((p) => p.id === start.projectId) ? start.projectId : undefined;
}

/** Open an agent's conversation: a layout action, it sends nothing. */
export const openTeammate = (t: Pick<LocalTeammate, 'key' | 'title'>) => void import('../workspaces/dock').then(({ dock }) => dock.open('conversation', { sessionKey: t.key, title: t.title }, { another: true }));

export interface AddToTeamProps {
  endpoint: string;
  /** The model's name as the card says it. */
  name: string;
  team?: LocalTeammate[];
  /** primary: the card's main button; quiet: a link beside a row's own buttons. */
  look?: 'primary' | 'quiet';
  workspaceProject?: string;
  onAdded?: (t: LocalTeammate) => void;
}

/** The button with its state: Add it to my team, or Open <name> once one is on the team (with Add another). */
export function AddToTeam(p: AddToTeamProps) {
  const project = useTeamProject(p.workspaceProject);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const key = useRef(crypto.randomUUID());
  const add = () => {
    setBusy(true);
    setRefusal(undefined);
    void wsApi
      .addLocalToTeam({ endpoint: p.endpoint, idempotencyKey: key.current, ...(project ? { projectId: project } : {}) })
      .then((r) => {
        key.current = crypto.randomUUID();
        openTeammate(r.teammate);
        p.onAdded?.(r.teammate);
      })
      .catch((e) => setRefusal((e as Error).message))
      .finally(() => setBusy(false));
  };
  return <AddToTeamView {...p} busy={busy} refusal={refusal} onAdd={add} onOpen={openTeammate} />;
}

/** As drawn (tests render it directly). */
export function AddToTeamView({ endpoint, name, team, look = 'primary', busy, refusal, onAdd, onOpen }: AddToTeamProps & { busy?: boolean; refusal?: string; onAdd?: () => void; onOpen?: (t: LocalTeammate) => void }) {
  const mate = team?.find((t) => t.endpoint === endpoint);
  const quiet = look === 'quiet';
  return (
    <>
      {mate ? (
        <>
          <button type="button" className={quiet ? 'ide-link' : 'btn primary oc-go'} onClick={() => onOpen?.(mate)} title={`${mate.title} is on your team: open its conversation`}>
            {`Talk to ${mate.title}`}
          </button>
          <button type="button" className="ide-link" disabled={busy} onClick={onAdd} title={ADD_TO_TEAM_NOTE}>
            {busy ? 'Adding…' : 'Add another agent on it'}
          </button>
        </>
      ) : (
        <button type="button" className={quiet ? 'ide-link lt-add' : 'btn primary oc-go lt-add'} disabled={busy} onClick={onAdd} title={ADD_TO_TEAM_NOTE} aria-label={`${ADD_TO_TEAM}: ${name}`}>
          {quiet ? null : <UserPlus size={14} aria-hidden />}
          {busy ? 'Adding…' : ADD_TO_TEAM}
        </button>
      )}
      {refusal ? (
        <span className="sy-bad tiny" role="alert">
          {refusal}
        </span>
      ) : null}
    </>
  );
}
