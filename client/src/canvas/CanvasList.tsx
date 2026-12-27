import type { CanvasAgent, CanvasEdge, CanvasView } from '@shared/canvas';
import { relTime } from '../components/ui';
import { STATE_LABEL, explainEdge, providerName, titleOf } from './model';

/**
 * The Canvas as a list: the same cards and lines, grouped by project, for keyboard and screen-reader use or when a
 * picture is not wanted. Every action here is one the canvas offers too.
 */
export function CanvasList({ view, onOpenDesk, onMenu, onEdge, projects }: { view: CanvasView; onOpenDesk: (nodeId: string) => void; onMenu: (nodeId: string, at: { x: number; y: number }) => void; onEdge: (e: CanvasEdge, at: { x: number; y: number }) => void; projects: Array<{ id: string; name: string }> }) {
  const groups = new Map<string, CanvasAgent[]>();
  for (const a of view.agents) {
    const home = a.memberships.find((m) => view.projects.some((p) => p.id === m.projectId))?.projectId ?? '';
    groups.set(home, [...(groups.get(home) ?? []), a]);
  }
  const order = [...groups.keys()].sort((x, y) => (x === '' ? 1 : y === '' ? -1 : titleOf(view, `project:${x}`).localeCompare(titleOf(view, `project:${y}`))));
  const linesOf = (id: string) => view.edges.filter((e) => e.type !== 'membership' && (e.source === id || e.target === id));
  const at = (ev: React.MouseEvent) => {
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: r.left, y: r.bottom + 4 };
  };
  return (
    <div className="cv-list" role="region" aria-label="Canvas as a list">
      {order.map((pid) => (
        <section key={pid || 'none'} className="cv-list-group" aria-label={pid ? titleOf(view, `project:${pid}`) : 'No project shown here'}>
          <h3>{pid ? titleOf(view, `project:${pid}`) : 'No project shown here'}</h3>
          <ul>
            {groups.get(pid)!.map((a) => (
              <li key={a.nodeId} className="cv-list-item">
                <div className="cv-list-row">
                  <span className={`cv-prov p-${a.provider}`}>{providerName(a.provider)}</span>
                  <b className="cv-list-title">{a.title}</b>
                  <span className="cv-list-meta">
                    {a.unavailable ? 'Not found on this PC' : STATE_LABEL[a.state]}
                    {a.lastActivityAt ? ` · ${relTime(a.lastActivityAt)}` : ''}
                    {a.attention ? ` · ${a.attention} need${a.attention === 1 ? 's' : ''} you` : ''}
                    {a.memberships.length > 1 ? ` · also in ${a.memberships.slice(1).map((m) => titleOf(view, `project:${m.projectId}`)).join(', ')}` : ''}
                  </span>
                  <span className="grow" />
                  {a.unavailable ? null : (
                    <button className="btn sm" onClick={() => onOpenDesk(a.nodeId)}>
                      Open
                    </button>
                  )}
                  <button className="btn sm ghost" onClick={(e) => onMenu(a.nodeId, at(e))} aria-haspopup="menu">
                    Actions
                  </button>
                </div>
                {linesOf(a.nodeId).length ? (
                  <ul className="cv-list-lines">
                    {linesOf(a.nodeId).map((e) => {
                      const x = explainEdge(view, e, projects);
                      return (
                        <li key={e.id}>
                          <button className="cv-list-line" onClick={(ev) => onEdge(e, at(ev))}>
                            {x.kind}: {x.direction} · {x.status}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!view.agents.length ? <p className="cv-drawer-note">No agents on this canvas yet.</p> : null}
    </div>
  );
}
