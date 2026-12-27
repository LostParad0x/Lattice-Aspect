import { Ban, Cable, Check, Circle, Lock, Server, Wrench } from 'lucide-react';
import type { McpReadiness, ToolCatalog, ToolDescriptor } from '@shared/platform';
import { relTime } from '../components/ui';
import { PERMISSION_LEVEL, TOOL_APPROVAL, TOOL_AVAILABILITY, TOOL_ENVIRONMENT, catalogCounts, groupRequirements, groupTools, offeredTo, permissionLabel, requirementCounts, toolInvocable } from './connections-view';

/**
 * The Connections panel's platform sections (2026-10-24): the shared tools with their
 * permission classes, and what Aura and Nova would need before any remote connection. Read-only: no button here starts,
 * invokes, approves or connects anything, and what is not operational never reads as if it were.
 */


export function SharedToolsSection({ catalog, error }: { catalog?: ToolCatalog; error?: string }) {
  const groups = catalog ? groupTools(catalog.tools) : [];
  return (
    <section className="in-sec" aria-label="Shared tools">
      <h3>
        <Wrench size={13} aria-hidden /> Shared tools
      </h3>
      {error ? <p className={catalog ? 'pf-warn' : 'sy-bad'}>{catalog ? `The latest read failed (${error}); this is the previous catalog.` : `The catalog could not be read: ${error}`}</p> : null}
      {!catalog && !error ? <p className="faint">Reading…</p> : null}
      {catalog ? (
        <>
          <p className="pf-scope">
            {catalogCounts(catalog.tools)}. Nothing here runs a tool. Agents and apps get these according to their permission level{catalog.tools.length ? '' : ', and none is listed yet'}.
          </p>
          {groups.map((g) => (
            <details key={g.category} className="in-card pf-group" open={catalog.tools.length <= 8}>
              <summary>
                <b>{g.label}</b>
                <span className="faint">
                  {g.tools.length} tool{g.tools.length === 1 ? '' : 's'}
                  {g.invocable < g.tools.length ? ` · ${g.invocable ? `${g.invocable} invocable` : 'none invocable'}` : ''}
                </span>
              </summary>
              <ul className="pf-tools">
                {g.tools.map((t) => (
                  <ToolRow key={t.id} t={t} classes={catalog.permissionClasses} />
                ))}
              </ul>
            </details>
          ))}
          <details className="pf-more pf-classes">
            <summary>Permission classes</summary>
            <ol>
              {catalog.permissionClasses.map((c) => (
                <li key={c.id}>
                  <b className={`pf-perm ${PERMISSION_LEVEL[c.id] ?? 'low'}`}>{c.label}</b>: {c.detail}
                </li>
              ))}
            </ol>
            <p className="faint tiny">From the least to the most consequential. Holding one never implies the next.</p>
          </details>
        </>
      ) : null}
    </section>
  );
}

function ToolRow({ t, classes }: { t: ToolDescriptor; classes: ToolCatalog['permissionClasses'] }) {
  const usable = toolInvocable(t);
  const avail = t.availability.state;
  return (
    <li className={`pf-tool${usable ? '' : ' pf-off'}`}>
      <div className="pf-tool-head">
        <b>{t.name}</b>
        <span className="pf-id">{t.id}</span>
        <span className="grow" />
        <span className="badge cap" data-s={avail === 'available' && t.approval === 'blocked' ? 'blocked' : avail} title={usable ? 'An agent or app with this permission level can use it. Nothing in this panel runs it.' : 'Can’t be used here'}>
          {usable ? null : <Ban size={10} aria-hidden />}
          {avail === 'available' && t.approval === 'blocked' ? 'blocked' : (TOOL_AVAILABILITY[avail] ?? avail)}
        </span>
      </div>
      {t.description ? <p className="pf-tool-desc">{t.description}</p> : null}
      <p className="pf-tool-meta" title={`Times out after ${Math.round(t.timeoutMs / 1000)} s · ${t.cancellable ? 'can be cancelled' : 'cannot be cancelled'}`}>
        <span className={`pf-perm ${PERMISSION_LEVEL[t.permission] ?? 'low'}`}>{permissionLabel(t.permission, classes)}</span>
        <span>{TOOL_APPROVAL[t.approval] ?? t.approval}</span>
        <span>{t.audit === 'action' ? 'changes something' : 'observation'}</span>
        <span>runs in {TOOL_ENVIRONMENT[t.environment] ?? t.environment}</span>
        <span>offered to {offeredTo(t.providers)}</span>
      </p>
      {!usable && t.availability.reason ? <p className="pf-why">{t.availability.reason}</p> : null}
    </li>
  );
}

type RemoteAgent = McpReadiness['agents'][number];

/**
 * A remote agent's badge and its one line, from what the gateway's files show (2026-11-05): no listener, a listener with
 * no call of its own yet, or its newest call with the date. None of them says the gateway runs now: it is not probed.
 */
export function remoteAgentLine(a: Pick<RemoteAgent, 'state' | 'transport' | 'listener' | 'lastCall'>): { badge: string; tone: 'ok' | 'muted'; line: string } {
  const port = a.listener ? `127.0.0.1:${a.listener.port}` : '';
  const run = a.listener?.started === false ? ' The gateway’s latest run did not start it.' : '';
  if (a.state === 'called' && a.lastCall) return { badge: `last call ${a.lastCall.at.slice(0, 10)}`, tone: 'ok', line: `Connects through its listener on ${port}. Newest call of its own: ${a.lastCall.action}, ${a.lastCall.outcome === 'OK' ? 'answered OK' : a.lastCall.outcome}, ${relTime(a.lastCall.at)}.${run}` };
  if (a.state === 'listener-ready') return { badge: 'listener set up', tone: 'muted', line: `Its listener on ${port} is set up; the gateway log shows no call of its own yet.${run}` };
  return { badge: 'not connected', tone: 'muted', line: `Would connect by ${a.transport}` };
}

/** Aura and Nova as the gateway's files show them, what each still needs, and the MCP gateway as its own process. */
export function RemoteAgentsSection({ readiness, error }: { readiness?: McpReadiness; error?: string }) {
  return (
    <section className="in-sec" aria-label="Remote agents (MCP)">
      <h3>
        <Cable size={13} aria-hidden /> Remote agents (MCP)
      </h3>
      {error ? <p className={readiness ? 'pf-warn' : 'sy-bad'}>{readiness ? `The latest read failed (${error}); this is the previous report.` : `Readiness could not be read: ${error}`}</p> : null}
      {!readiness && !error ? <p className="faint">Reading…</p> : null}
      {readiness ? (
        <>
          <p className="pf-scope">Remote listeners are {readiness.remote.enabled ? 'on' : 'off'}. {readiness.remote.detail}</p>
          {readiness.agents.map((a) => {
            const view = remoteAgentLine(a);
            return (
            <div key={a.callsign} className="in-card flat pf-agent">
              <div className="in-line">
                <span className={`in-dot${view.tone === 'ok' ? ' ok' : ''}`} aria-hidden />
                <b>{a.name}</b>
                <span className="faint">{a.platform}</span>
                <span className="grow" />
                <span className="sw-badge" title={a.state === 'not-connected' ? undefined : 'From the gateway’s remote.json and its log; the gateway itself is not probed.'}>{view.badge}</span>
              </div>
              <p className="pf-detail pf-flush">{view.line}</p>
              <p className="pf-req-counts">{requirementCounts(a.requirements)}</p>
              {groupRequirements(a.requirements).map((g) => (
                <details key={g.status} className={`pf-more pf-req-group r-${g.status}`}>
                  <summary>
                    {g.label} · {g.items.length}
                  </summary>
                  <ul className="pf-reqs" aria-label={`${a.name}: ${g.label.toLowerCase()}`}>
                    {g.items.map((r) => (
                      <li key={r.id} className={`r-${r.status}`}>
                        {r.status === 'done' ? <Check size={12} aria-hidden /> : r.status === 'needs-owner-approval' ? <Lock size={12} aria-hidden /> : <Circle size={11} aria-hidden />}
                        <b>{r.label}</b>
                        <span className="pf-detail">{r.detail}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
            );
          })}
          <div className="in-card flat pf-gateway">
            <div className="in-line">
              <Server size={13} aria-hidden />
              <b>MCP gateway</b>
              <span className="faint">its own process · not probed</span>
            </div>
            <p className="in-path">{readiness.gateway.endpoint}</p>
            <p className="pf-detail pf-flush">
              This service does not probe it, so whether it is running is not known here.{readiness.gateway.detail ? ` ${readiness.gateway.detail}` : ''}
            </p>
            {readiness.gateway.tools.length ? (
              <p className="pf-detail pf-flush">
                Tools: {readiness.gateway.tools.map((t, i) => (
                  <span key={t}>
                    {i ? ', ' : ''}
                    <span className="pf-id">{t}</span>
                  </span>
                ))}
              </p>
            ) : null}
            {readiness.gateway.owner ? <p className="faint tiny">Owner: {readiness.gateway.owner}</p> : null}
          </div>
          {readiness.notes.length ? (
            <details className="pf-more">
              <summary>About this report · {readiness.notes.length}</summary>
              <ul className="in-notes">
                {readiness.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
