import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Eye, EyeOff, FileText, LocateFixed, Network, Orbit } from 'lucide-react';
import type { GraphManifestEntry, GraphNodeDetail, Project } from '@shared/types';
import { api } from '../api';
import type { ActivityLayer } from '../command/GraphCore';
import type { CloudData } from '../command/cloud';
import { graphFor, loadCloud, stampOf } from '../command/graphData';
import { buildOverlay, DEFAULT_GROUPS, kindsOf } from '../activity/overlay';
import { useSharedActivityFeed } from '../queries/shared';
import { moduleOn } from '../modules';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useGraphs, useProjects } from '../workspaces/hooks';
import type { PanelProps } from './types';

const GraphCore = lazy(() => import('../command/GraphCore'));

/**
 * The Graph: a project's code graph, or the vault's link map, in 3D, with Live Activity's marks on the nodes whose files
 * were touched. An optional tool, not a centrepiece. Linked to a group it moves to the selected event's node; selecting
 * a node can open its file in the Editor (or its note in Memory). Hidden, it stops drawing and keeps its camera.
 */
type Params = { ns?: string; frame?: 'open' | 'orbit'; live?: boolean };

export default function GraphPanel(props: PanelProps<Params>) {
  const graphs = useGraphs();
  const projects = useProjects();
  const project = projects.find((p) => p.id === props.context.projectId);
  const manifest = props.params.ns ? graphs.find((g) => g.namespace === props.params.ns) : graphFor(project, graphs);
  // Node ids, file links and outstanding detail requests belong to one map revision.
  // Changing maps replaces that state before anything can read the old id in the new map.
  const key = JSON.stringify([manifest?.namespace, manifest?.projectId, stampOf(manifest)]);
  return <GraphView key={key} {...props} graphs={graphs} projects={projects} project={project} manifest={manifest} />;
}

function GraphView({ params, setParams, context, visible, setTitle, graphs, projects, project, manifest }: PanelProps<Params> & {
  graphs: GraphManifestEntry[]; projects: Project[]; project: Project | undefined; manifest: GraphManifestEntry | undefined;
}) {
  const reducedPref = useApp((s) => s.ws?.preferences.reducedMotion ?? 'system');
  const [cloud, setCloud] = useState<{ ns: string; data?: CloudData; error?: string }>();
  const [selected, setSelected] = useState<string | undefined>();
  const [detail, setDetail] = useState<GraphNodeDetail | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const [reset, setReset] = useState(0);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const stageRef = useRef<HTMLDivElement>(null);
  const live = params.live ?? true;
  const frame = params.frame ?? 'open';

  const label = manifest?.label;
  const ns = manifest?.namespace;
  useEffect(() => setTitle(label ? `Graph: ${label}` : 'Graph'), [label, setTitle]);
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!manifest) {
      setCloud(undefined);
      return;
    }
    let alive = true;
    setCloud((c) => (c?.ns === manifest.namespace ? c : { ns: manifest.namespace }));
    loadCloud(manifest.namespace, stampOf(manifest))
      .then((data) => alive && setCloud({ ns: manifest.namespace, data }))
      .catch((e) => alive && setCloud({ ns: manifest.namespace, error: (e as Error).message }));
    return () => {
      alive = false;
    };
  }, [manifest?.namespace, manifest]);
  useEffect(() => {
    setDetail(undefined);
    if (!selected || !ns) return;
    let alive = true;
    api
      .graphNode(ns, selected)
      .then((d) => alive && setDetail(d))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [selected, ns]);

  const data = cloud?.data;
  const feed = useSharedActivityFeed(live && manifest && data ? { projectId: context.projectId, ns: manifest.namespace, window: 1440, kinds: kindsOf(DEFAULT_GROUPS), limit: 200 } : undefined);
  const drawnIds = useMemo(() => new Set((data?.nodes ?? []).map((n) => n[0])), [data]);
  const drawnCommunities = useMemo(() => new Set((data?.nodes ?? []).map((n) => n[2])), [data]);
  const overlay = useMemo(() => (live && feed.data && data ? buildOverlay(feed.data, drawnIds, drawnCommunities, {}) : undefined), [live, feed.data, data, drawnIds, drawnCommunities]);
  const activity = useMemo<ActivityLayer | undefined>(() => (overlay ? { marks: overlay.marks, groups: overlay.groups, windowSec: 1440 * 60, tips: overlay.tips, stamp: overlay.stamp } : undefined), [overlay]);
  const nodeOfEvent = useMemo(() => {
    const m = new Map<string, string>();
    for (const [node, ids] of overlay?.nodeEvents ?? []) for (const id of ids) if (!m.has(id)) m.set(id, node);
    return m;
  }, [overlay]);
  // a linked selection (an event chosen in a linked Live Activity panel) moves the camera to that event's node
  const link = useWorkspaces((s) => (context.mode === 'linked' ? s.links[context.group ?? 'a'] : undefined));
  const linkedNode = link?.eventId ? nodeOfEvent.get(link.eventId) : undefined;
  const follow = linkedNode ? { nodeId: linkedNode, seq: link?.seq ?? 0 } : undefined;

  const aspect = Math.round(Math.max(1, Math.min(2.6, size.w / Math.max(1, size.h))) * 10) / 10;
  const fitPx = frame === 'orbit' ? Math.max(90, Math.min(size.w, size.h) * 0.42) : Math.max(160, Math.min(size.w * 0.86, size.h * aspect * 0.82));
  const reduced = reducedPref === 'on' ? true : reducedPref === 'off' ? false : window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const highlight = useMemo(() => new Set<string>(), []);
  const vaultMap = manifest?.kind === 'markdown-links';

  const openNode = () => {
    const n = detail?.node;
    if (!n?.sourceFile) return;
    if (vaultMap) {
      dock.open('memory', { path: n.sourceFile });
      return;
    }
    const proj = projects.find((p) => p.id === manifest?.projectId);
    if (proj?.rootPath) dock.open('editor', { root: `project:${proj.id}`, path: n.sourceFile.replace(/\\/g, '/') });
  };

  return (
    <div className="sw-fill sw-graph">
      <header className="sw-ph">
        <Network size={15} aria-hidden />
        <span className="sw-ph-title">{manifest?.label ?? 'Graph'}</span>
        <span className="sw-ph-meta">{data ? <span>{data.total.toLocaleString()} nodes{data.nodes.length < data.total ? ` · ${data.nodes.length.toLocaleString()} drawn` : ''}</span> : null}</span>
        <span className="grow" />
        <select className="select sm" value={manifest?.namespace ?? ''} onChange={(e) => setParams({ ns: e.target.value || undefined })} aria-label="Which map">
          <option value="">The project’s map</option>
          {graphs
            .filter((g) => !g.sample)
            .map((g) => (
              <option key={g.namespace} value={g.namespace}>
                {g.label}
              </option>
            ))}
        </select>
        {/* the marks are Live Activity's (upgrade plan 5.2): no switch for them while that module is off */}
        {moduleOn('activity') ? (
          <button className={`sw-icon-btn${live ? ' on' : ''}`} onClick={() => setParams({ live: !live })} aria-pressed={live} title={live ? 'Hide Live Activity marks' : 'Show Live Activity marks'} aria-label="Live Activity marks">
            {live ? <Eye size={13} /> : <EyeOff size={13} />}
          </button>
        ) : null}
        <button className="sw-icon-btn" onClick={() => setParams({ frame: frame === 'open' ? 'orbit' : 'open' })} title={frame === 'open' ? 'Orbit view' : '3D view'} aria-label="Switch view">
          <Orbit size={13} />
        </button>
        <button className="sw-icon-btn" onClick={() => setReset((r) => r + 1)} title="Reset the view" aria-label="Reset the view">
          <LocateFixed size={13} />
        </button>
      </header>
      <div className="sw-graph-stage" ref={stageRef}>
        {!manifest ? (
          <div className="sw-panel-unavailable" role="note">
            <Network size={20} aria-hidden />
            <p>{project ? `No map for ${project.name} yet. Build its code graph from the project page, or choose another map.` : 'Choose a map, or set this panel or the workspace to a project.'}</p>
          </div>
        ) : cloud?.error ? (
          <div className="sw-quiet err">{cloud.error}</div>
        ) : !data ? (
          <div className="sw-quiet pulse">Loading {manifest.label}…</div>
        ) : failed ? (
          <div className="sw-quiet err">The 3D view could not start: {failed}</div>
        ) : (
          <Suspense fallback={<div className="sw-quiet pulse">Starting the graph…</div>}>
            <GraphCore
              data={data}
              reducedMotion={!!reduced}
              fitPx={fitPx}
              frame={frame}
              layoutAspect={aspect}
              highlight={highlight}
              selectedId={selected}
              autoRotate={!reduced}
              resetKey={reset}
              activity={activity}
              follow={follow}
              paused={!visible}
              label={`${manifest.label}: ${data.nodes.length} of ${data.total} nodes`}
              onSelect={(id) => setSelected(id)}
              onOpen={(id) => {
                setSelected(id);
              }}
              onReset={() => setReset((r) => r + 1)}
              onInteract={() => undefined}
              onFailure={(r) => setFailed(r)}
            />
          </Suspense>
        )}
        {detail ? (
          <div className="sw-graph-card" role="dialog" aria-label="Selected node">
            <b>{detail.node.label}</b>
            <span className="faint small">
              {detail.node.fileType ?? 'node'} · degree {detail.degree}
              {detail.community?.label ? ` · ${detail.community.label}` : ''}
            </span>
            {detail.node.sourceFile ? (
              <button className="btn sm ghost" onClick={openNode} title={detail.node.sourceFile}>
                {vaultMap ? <BookOpen size={12} /> : <FileText size={12} />} {vaultMap ? 'Read the note' : 'Open the file'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
