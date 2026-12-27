import { useEffect, useRef, useState } from 'react';
import { FolderGit2, GitBranch, ShieldCheck } from 'lucide-react';
import { describeAccess } from '@shared/access';
import type { ManagedSession } from '@shared/unified';
import type { ApiError } from '../api';
import { Modal } from '../components/ui';
import { agentsQuery } from '../queries/shared';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { managedStatusQuery } from '../workspaces/ideQueries';
import { sessionRuntimeName } from './CarryOn';
import {
  managedApi,
  type ActiveAgentSession,
  type SecondSessionInput,
  type SecondSessionResult,
} from './managed-api';

export type { ActiveAgentSession };

type OpenListener = (session: ManagedSession) => void;
const openListeners = new Set<OpenListener>();

/** Registers a listener for the second-session dialog trigger; returns an unsubscribe function. */
export function onSecondSessionDialogOpen(listener: OpenListener): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

/** Opens the explicit "Start a second conversation (new worktree)" confirmation dialog. Never starts an agent by itself. */
export function openSecondSessionDialog(session: ManagedSession): void {
  for (const listener of openListeners) listener(session);
}

export interface SubmitSecondSessionParams {
  session: ManagedSession;
  title: string;
  trustRuntime: boolean;
  idempotencyKey: string;
  startSecondSession: (sessionId: string, input: SecondSessionInput) => Promise<SecondSessionResult>;
  dockOpen: (type: 'conversation', params: { sessionKey: string; title: string }) => unknown;
  refreshLists: () => void;
  toast?: (message: string, tone?: 'ok' | 'warn' | 'info') => void;
  onClose: () => void;
}

export async function submitSecondSession(
  params: SubmitSecondSessionParams,
): Promise<{ ok: true; result: SecondSessionResult } | { ok: false; error: string; conflict?: boolean }> {
  const { session, title, trustRuntime, idempotencyKey, startSecondSession, dockOpen, refreshLists, toast, onClose } = params;
  if (!session.projectId) {
    return { ok: false, error: 'Link this agent to a project with a Git repository to start a second conversation.' };
  }
  if (!trustRuntime) {
    return { ok: false, error: 'Tick the box to confirm the new worktree and its limits before starting a second conversation.' };
  }
  try {
    const trimmed = title.trim();
    const result = await startSecondSession(session.id, {
      idempotencyKey,
      trustRuntime: true,
      ...(trimmed ? { title: trimmed } : {}),
    });
    refreshLists();
    dockOpen('conversation', { sessionKey: result.session.key, title: result.session.title });
    toast?.(`Started a second conversation, “${result.session.title}”, in a new Git worktree.`, 'ok');
    onClose();
    return { ok: true, result };
  } catch (error) {
    const ae = error as ApiError;
    return {
      ok: false,
      error: ae.message || 'Couldn’t start a second conversation.',
      ...(ae.code === 'CONFLICT' ? { conflict: true } : {}),
    };
  }
}

export interface SecondSessionDialogFaceProps {
  session: ManagedSession;
  activeSessions: readonly ActiveAgentSession[];
  loading: boolean;
  title: string;
  trustRuntime: boolean;
  busy: boolean;
  error?: string;
  onTitleChange: (value: string) => void;
  onTrustChange: (checked: boolean) => void;
  onSubmit: () => void;
  onClose: () => void;
}

/** Hookless dialog body + footer seam for deterministic testing and modal rendering (theme tokens only). */
export function SecondSessionDialogFace(props: SecondSessionDialogFaceProps) {
  const { session, activeSessions, loading, title, trustRuntime, busy, error, onTitleChange, onTrustChange, onSubmit, onClose } = props;
  const runtimeLabel = sessionRuntimeName(session);
  const accessSummary = describeAccess({ provider: session.provider, config: session.config, cwd: 'its isolated worktree' });
  const canSubmit = Boolean(session.projectId && trustRuntime && !busy);
  const placeholder = `${session.title} (session ${Math.max(activeSessions.length, 1) + 1})`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', color: 'var(--fg-1)' }}>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          padding: '10px 12px',
          borderRadius: 'var(--radius-sm, 8px)',
          border: '1px solid var(--line-2)',
          background: 'var(--bg-2, var(--surface-1))',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <strong style={{ color: 'var(--fg-0)' }}>{session.title}</strong>
          <span className="fr-count">{runtimeLabel}</span>
          <span className="tiny muted">{session.config.model}</span>
        </div>
        <div className="tiny muted" style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <ShieldCheck size={12} aria-hidden />
          <span>Policy: {session.config.policy}</span>
          <span>·</span>
          <span>{accessSummary.label}</span>
          <span>·</span>
          <span>Network: {accessSummary.network}</span>
        </div>
      </div>

      {!session.projectId ? (
        <div className="sw-warn-note" role="status">
          This agent isn’t linked to a project folder. Link it to a Git project before starting a second conversation in a separate worktree.
        </div>
      ) : null}

      <div className="field">
        <span className="label">
          Open conversations for this agent ({activeSessions.length})
        </span>
        {loading && !activeSessions.length ? (
          <p className="tiny faint" style={{ margin: 0 }}>Loading open conversations…</p>
        ) : (
          <ul
            role="list"
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              maxHeight: '160px',
              overflow: 'auto',
            }}
          >
            {activeSessions.map((item) => (
              <li
                key={item.id}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '2px',
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-xs, 6px)',
                  border: '1px solid var(--line-1)',
                  background: 'var(--bg-1, transparent)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'space-between' }}>
                  <span className="small" style={{ color: 'var(--fg-0)', fontWeight: 500 }}>{item.title}</span>
                  <span className="tiny muted">{item.execution}</span>
                </div>
                <span className="tiny faint" style={{ display: 'flex', alignItems: 'center', gap: '5px', overflowWrap: 'anywhere' }}>
                  <FolderGit2 size={11} aria-hidden />
                  <span>{item.cwd}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="field">
        <label className="label" htmlFor="second-session-title">New conversation title (optional)</label>
        <input
          id="second-session-title"
          className="input"
          type="text"
          maxLength={160}
          value={title}
          placeholder={placeholder}
          disabled={busy}
          onChange={(e) => onTitleChange(e.currentTarget.value)}
        />
      </div>

      <label
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: '8px',
          padding: '8px 10px',
          borderRadius: 'var(--radius-xs, 6px)',
          border: '1px solid var(--line-2)',
          cursor: busy ? 'default' : 'pointer',
        }}
      >
        <input
          type="checkbox"
          data-testid="second-session-confirm"
          checked={trustRuntime}
          disabled={busy || !session.projectId}
          onChange={(e) => onTrustChange(e.currentTarget.checked)}
          style={{ marginTop: '2px' }}
        />
        <span className="small" style={{ color: 'var(--fg-1)' }}>
          Start a separate conversation for this agent in a new Git worktree, with the same limits it has now or narrower ({runtimeLabel} · {session.config.policy}). This never gives it more permissions or merges agents, and its other conversations stay as they are.
        </span>
      </label>

      {error ? (
        <div className="sw-warn-note" role="alert">
          {error}
        </div>
      ) : null}

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'flex-end', paddingTop: '4px' }}>
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          data-testid="second-session-submit"
          disabled={!canSubmit}
          onClick={onSubmit}
        >
          <GitBranch size={13} aria-hidden /> {busy ? 'Starting…' : 'Start a second conversation'}
        </button>
      </div>
    </div>
  );
}

export function SecondSessionDialog({ session, onClose }: { session: ManagedSession; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  const [activeSessions, setActiveSessions] = useState<ActiveAgentSession[]>(() => [
    {
      id: session.id,
      key: session.key,
      title: session.title,
      cwd: session.cwd,
      provider: session.provider,
      execution: session.execution,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    },
  ]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [trustRuntime, setTrustRuntime] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const keyRef = useRef(crypto.randomUUID());

  useEffect(() => {
    let live = true;
    keyRef.current = crypto.randomUUID();
    setLoading(true);
    setError(undefined);
    const lookupId = session.agentId ?? session.id;
    void managedApi
      .agentSessions(lookupId)
      .then((res) => {
        if (live && res.sessions.length) setActiveSessions(res.sessions);
      })
      .catch((err: unknown) => {
        if (live) setError((err as Error).message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [session.id, session.agentId]);

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    const outcome = await submitSecondSession({
      session,
      title,
      trustRuntime,
      idempotencyKey: keyRef.current,
      startSecondSession: managedApi.startSecondSession,
      dockOpen: (type, params) => dock.open(type, params),
      refreshLists: () => {
        managedStatusQuery.refresh();
        agentsQuery.refresh();
      },
      toast,
      onClose,
    });
    if (!outcome.ok) {
      if (outcome.conflict) keyRef.current = crypto.randomUUID();
      setError(outcome.error);
    }
    setBusy(false);
  };

  return (
    <Modal title="Start a second conversation (new worktree)" size="narrow" onClose={onClose}>
      <SecondSessionDialogFace
        session={session}
        activeSessions={activeSessions}
        loading={loading}
        title={title}
        trustRuntime={trustRuntime}
        busy={busy}
        error={error}
        onTitleChange={setTitle}
        onTrustChange={setTrustRuntime}
        onSubmit={() => void handleSubmit()}
        onClose={onClose}
      />
    </Modal>
  );
}

/** Mounted once in the shell navigation so agent menus from both NavRail and AgentStrip open the confirmation dialog. */
export function SecondSessionDialogHost() {
  const [session, setSession] = useState<ManagedSession | null>(null);
  useEffect(() => onSecondSessionDialogOpen((next) => setSession(next)), []);
  if (!session) return null;
  return <SecondSessionDialog session={session} onClose={() => setSession(null)} />;
}
