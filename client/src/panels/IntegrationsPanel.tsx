import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Bot, CircleSlash, Network, RefreshCw, Radio, Send, Waypoints } from 'lucide-react';
import type { PanelProps } from './types';
import { api, type HealthInfo } from '../api';
import { useApp } from '../store';
import { useRuntimeDetection } from '../agents/runtimes';
import { moduleOffNote, moduleOn } from '../modules';
import { CapabilityList, relTime } from '../components/ui';
import { useGraphs, useLiveProjects } from '../workspaces/hooks';
import { desktop } from '../workspaces/desktop';
import { platformApi } from '../platform/api';
import { RemoteAgentsSection, SharedToolsSection } from '../platform/Connections';
import { remoteAgentNames, uncoveredCrew } from '../platform/connections-view';
import type { GraphManifestEntry, ProviderStatus } from '@shared/types';
import type { OrchestrationStatus } from '@shared/orchestration';
import type { ActivityFeed } from '@shared/activity';
import type { McpReadiness, ToolCatalog } from '@shared/platform';
import './platform.css';

/**
 * Tools & Integrations: what this installation is really connected to and what each connection can do, as the
 * service established it (commands run, files read): Claude, Codex and Cursor, the vault and graphs, coordination, the
 * shared tools by permission class, and what the remote agents would need (2026-10-24). Nothing here starts a session,
 * invokes a tool, connects an agent or sends anything; "Check again" re-runs the version and capability checks, and
 * rebuilding a graph is local parsing the user confirms first.
 */

export default function IntegrationsPanel({ visible }: PanelProps) {
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const { detection, checkAgain: recheckSignIn } = useRuntimeDetection(visible);
  const [providers, setProviders] = useState<ProviderStatus[]>();
  const [checking, setChecking] = useState(false);
  const [health, setHealth] = useState<HealthInfo>();
  const [orch, setOrch] = useState<OrchestrationStatus>();
  const [feed, setFeed] = useState<ActivityFeed>();
  const [building, setBuilding] = useState<string>();
  const [error, setError] = useState<string>();
  // the platform's read models: a failed read keeps the last answer on screen beside its error
  const [tools, setTools] = useState<ToolCatalog>();
  const [toolsError, setToolsError] = useState<string>();
  const [mcp, setMcp] = useState<McpReadiness>();
  const [mcpError, setMcpError] = useState<string>();
  const graphs = useGraphs();
  const projects = useLiveProjects();

  // each section fills in as its own answer arrives (the provider checks can take a few seconds)
  const load = useCallback(async (force = false) => {
    setError(undefined);
    await Promise.allSettled([
      api
        .providers(force)
        .then(setProviders)
        .catch((err) => setError((err as Error).message)),
      api.health().then(setHealth),
      api.orchStatus().then(setOrch),
      ...(moduleOn('activity') ? [api.activityFeed({ limit: 1, window: 60 }).then(setFeed)] : []),
      platformApi
        .tools()
        .then((t) => (setTools(t), setToolsError(undefined)))
        .catch((err) => setToolsError((err as Error).message)),
      // the gateway's readiness only while the MCP gateway module is on (upgrade plan 5.2)
      ...(moduleOn('mcp-gateway') ? [platformApi
        .mcpReadiness()
        .then((m) => (setMcp(m), setMcpError(undefined)))
        .catch((err) => setMcpError((err as Error).message))] : []),
    ]);
  }, []);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load]);

  const checkAgain = async () => {
    setChecking(true);
    try {
      recheckSignIn();
      await load(true);
    } finally {
      setChecking(false);
    }
  };

  const rebuild = async (g: GraphManifestEntry) => {
    const project = g.projectId ? projects.find((p) => p.id === g.projectId) : undefined;
    if (g.kind === 'markdown-links') {
      const r = await ask({ title: 'Rebuild the map of your notes?', message: 'Reads the links in your notes and replaces the map Lattice Aspect keeps in its own folder. Your notes don’t change.', confirmLabel: 'Rebuild map' });
      if (!r.ok) return;
      setBuilding(g.namespace);
      try {
        await api.buildVaultMap();
        toast('The map of your notes was rebuilt.', 'ok');
      } catch (err) {
        toast((err as Error).message, 'danger');
      } finally {
        setBuilding(undefined);
      }
      return;
    }
    if (!project) return toast('This graph’s project isn’t available, so it can’t be rebuilt here.', 'warn');
    const r = await ask({ title: `Rebuild the ${project.name} code graph?`, message: `Runs Graphify on ${project.rootPath} . It reads the code on this PC without using a model, and saves the graph in Lattice Aspect’s folder, never in the project.`, confirmLabel: 'Build graph' });
    if (!r.ok) return;
    setBuilding(g.namespace);
    try {
      await api.buildProjectGraph(project.id);
      toast(`The ${project.name} graph was rebuilt.`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBuilding(undefined);
    }
  };

  // the crew members no section covers (GPT Work today), for the "Not connected" list
  const others = uncoveredCrew(mcp);
  const remote = remoteAgentNames(mcp);
  return (
    <div className="sw-fill sw-integrations">
      <div className="sw-ph">
        <Waypoints size={14} aria-hidden />
        <span className="sw-ph-title">Connections</span>
        <span className="grow" />
        <button className="btn sm ghost" onClick={() => void checkAgain()} disabled={checking} title="Check each tool’s version and what it can do again. No model is used.">
          <RefreshCw size={12} className={checking ? 'spin' : undefined} /> {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>
      <div className="tl-scroll in-body" tabIndex={0} aria-label="Connections">
        {error ? <p className="sw-quiet err">{error}</p> : null}
        {health?.warnings?.length ? (
          <section className="in-sec" aria-label="Warnings">
            {health.warnings.map((w) => (
              <p key={w} className="in-card flat" role="status" style={{ display: 'flex', alignItems: 'baseline', gap: 8, color: 'var(--warn)' }}>
                <CircleSlash size={13} aria-hidden /> {w}
              </p>
            ))}
          </section>
        ) : null}
        <section className="in-sec" aria-label="Coding agents">
          <h3>
            <Bot size={13} aria-hidden /> Coding agents
          </h3>
          {!providers ? <p className="faint">Checking…</p> : null}
          {providers?.map((p) => (
            <details key={p.provider} className="in-card" open={providers.length <= 2}>
              <summary>
                <span className={`in-dot${p.available ? ' ok' : ''}`} aria-hidden />
                <b>{p.displayName}</b>
                <span className="faint">{p.available ? (p.version ?? 'found') : 'not found on this PC'}</span>
                <span className="grow" />
                {p.liveSessions ? <span className="sw-badge">{p.liveSessions.length} live</span> : null}
                <span className="faint tiny">checked {relTime(p.checkedAt)}</span>
              </summary>
              {detection?.runtimes.filter(r => r.key === p.provider && r.installed && r.signedIn !== 'not-needed').map(r =>
                <p key={r.key}>{r.signedIn === 'yes' ? 'Signed in' : r.signedIn === 'no' ? 'Sign-in needed' : 'Sign-in unknown'}</p>)}
              <CapabilityList p={{ ...p, capabilities: p.capabilities.filter(c =>
                ['availability', 'discovery', 'session-history'].includes(c.key) && (c.status === 'verified' || c.status === 'unavailable')) }} />
            </details>
          ))}
        </section>

        <section className="in-sec" aria-label="Knowledge">
          <h3>
            <BookOpen size={13} aria-hidden /> Knowledge
          </h3>
          <div className="in-card flat">
            <div className="in-line">
              <span className={`in-dot${health?.vault.available ? ' ok' : ''}`} aria-hidden />
              <b>Notes folder</b>
              <span className="faint">{health ? (health.vault.available ? 'found, read only' : 'not set up yet') : '…'}</span>
            </div>
            {health?.vault.path ? <p className="in-path">{health.vault.path}</p> : null}
            {health ? <p className="faint tiny">You review memory changes before they’re saved. {health.memory.canonicalWritesEnabled ? 'Approved changes are written to your notes.' : 'Approved changes go to a practice copy, not your notes.'}</p> : null}
          </div>
          <div className="in-card flat">
            <div className="in-line">
              <Network size={13} aria-hidden />
              <b>Graphs</b>
              <span className="faint" title={moduleOn('graph') ? undefined : moduleOffNote('graph')}>{!moduleOn('graph') ? 'switched off' : graphs.length ? `${graphs.length} built` : 'none built yet'}</span>
            </div>
            <ul className="in-graphs">
              {graphs.map((g) => (
                <li key={g.namespace}>
                  <span className={`in-dot${g.status === 'ready' ? ' ok' : g.status === 'stale' || g.status === 'partial' ? ' warn' : ''}`} aria-hidden />
                  <span className="in-g-name" title={g.statusDetail ?? g.sourceRoot}>
                    {g.label}
                  </span>
                  <span className="faint tiny">
                    {g.nodeCount.toLocaleString()} nodes · {g.status}
                    {g.importedAt ? ` · ${relTime(g.importedAt)}` : ''}
                  </span>
                  {!g.sample && (g.kind === 'markdown-links' || g.projectId) ? (
                    <button className="btn sm ghost" onClick={() => void rebuild(g)} disabled={building === g.namespace}>
                      <RefreshCw size={11} className={building === g.namespace ? 'spin' : undefined} /> {building === g.namespace ? 'Building…' : 'Rebuild'}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="in-sec" aria-label="Coordination">
          <h3>
            <Send size={13} aria-hidden /> Coordination and observation
          </h3>
          <div className="in-card flat">
            <div className="in-line">
              <span className={`in-dot${orch?.enabled ? ' ok' : ''}`} aria-hidden />
              <b>Handoff outbox</b>
              <span className="faint">{orch ? (orch.enabled ? 'on, and every message needs your approval' : `off${orch.disabledReason ? `: ${orch.disabledReason}` : ''}`) : '…'}</span>
            </div>
            {orch?.slots.length ? <p className="faint tiny">{orch.slots.map((s) => `${s.name}: ${s.held}/${s.limit} in use${s.waiting ? `, ${s.waiting} waiting` : ''}`).join(' · ')}</p> : null}
            {orch?.recovery.length ? <p className="faint tiny">{orch.recovery.join(' ')}</p> : null}
          </div>
          <div className="in-card flat">
            <div className="in-line">
              <Radio size={13} aria-hidden />
              <b>Live Activity</b>
              <span className="faint" title={moduleOn('activity') ? undefined : moduleOffNote('activity')}>{!moduleOn('activity') ? 'switched off' : feed ? (feed.enabled ? `collector ${feed.coverage.collector}` : `off${feed.disabledReason ? `: ${feed.disabledReason}` : ''}`) : '…'}</span>
            </div>
            {feed?.enabled ? (
              <p className="faint tiny">
                {feed.coverage.sources} sources watched{feed.coverage.partialSources ? `, ${feed.coverage.partialSources} partly` : ''}
                {feed.coverage.unavailableSources ? `, ${feed.coverage.unavailableSources} unavailable` : ''} · Claude live feed {feed.coverage.liveFeed.claude} · Codex from its conversation files · other AI tools while they reply · kept {feed.coverage.retentionHours} h
                {feed.coverage.lastCollectedAt ? ` · last read ${relTime(feed.coverage.lastCollectedAt)}` : ''}
              </p>
            ) : null}
          </div>
          <div className="in-card flat">
            <div className="in-line">
              <span className={`in-dot${desktop.available ? ' ok' : ''}`} aria-hidden />
              <b>Desktop app</b>
              <span className="faint">{desktop.available ? 'this window is the Lattice Aspect app' : 'this is a browser tab. Pop-out windows and the Browser panel need the app.'}</span>
            </div>
          </div>
        </section>

        <SharedToolsSection catalog={tools} error={toolsError} />

        {moduleOn('mcp-gateway') ? <RemoteAgentsSection readiness={mcp} error={mcpError} /> : null}

        <section className="in-sec" aria-label="Not connected">
          <h3>
            <CircleSlash size={13} aria-hidden /> Not connected
          </h3>
          <ul className="in-none">
            {remote ? (
              <li>
                <b>{remote}</b>: not connected, and this version can’t connect them. Remote agents shows what each would need. They can only share context through files, such as your notes.
              </li>
            ) : null}
            <li>
              <b>{others ? `${others} and other assistants` : 'Other assistants'}</b>: Lattice Aspect can’t see or reach them. They can only share context through files, such as your notes.
            </li>
            <li>
              <b>Cloud services</b>: This tool lists connections on this PC only.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
