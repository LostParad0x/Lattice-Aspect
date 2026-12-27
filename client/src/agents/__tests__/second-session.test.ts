import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@shared/unified';
import type { MenuItem } from '../../workspaces/Menu';
import { agentMenu } from '../../workspaces/NavRail';
import { countActiveAgentSessions } from '../../workspaces/AgentStrip';
import {
  SecondSessionDialogFace,
  onSecondSessionDialogOpen,
  submitSecondSession,
  type ActiveAgentSession,
} from '../SecondSessionDialog';

type Host = { type: string; props: Record<string, unknown> };
function hosts(node: ReactNode, out: Host[] = []): Host[] {
  if (Array.isArray(node)) {
    for (const n of node) hosts(n as ReactNode, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'function') return hosts((el.type as (p: unknown) => ReactNode)(el.props), out);
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  if (typeof el.type !== 'object') hosts(el.props.children, out);
  return out;
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: unknown }).children);
  return '';
}

function makeSession(overrides: Partial<ManagedSession> & { id: string; title: string }): ManagedSession {
  const projectId = 'projectId' in overrides ? overrides.projectId : 'proj-alpha';
  return {
    id: overrides.id,
    key: overrides.key ?? `claude:${overrides.id}`,
    version: 1,
    provider: overrides.provider ?? 'claude',
    title: overrides.title,
    ...(projectId ? { projectId } : {}),
    cwd: overrides.cwd ?? 'C:\\Dev\\Alpha',
    createdBy: 'user',
    kind: 'managed',
    binding: { executor: 'owned-process', writer: 'unknown' },
    config: overrides.config ?? {
      model: 'claude-sonnet',
      policy: 'workspace',
      access: 'restricted',
      role: 'edit',
      network: 'off',
      approvals: 'scoped',
      trustRuntime: true,
    },
    configVersion: 1,
    connection: 'disconnected',
    execution: overrides.execution ?? 'idle',
    outcome: 'unreviewed',
    createdAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:00:00.000Z',
    ...(overrides.agentId ? { agentId: overrides.agentId } : {}),
    ...(overrides.parentSessionId ? { parentSessionId: overrides.parentSessionId } : {}),
    ...(overrides.archivedAt ? { archivedAt: overrides.archivedAt } : {}),
  };
}

describe('R5(b) client second-session menu, confirmation dialog, and active-sessions count badge', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('includes "Start a second conversation (new worktree)" in agentMenu, disabled with tooltip when unbound to a project, and opens dialog without starting anything silently', () => {
    const bound = makeSession({ id: 'a'.repeat(32), title: 'Alpha Builder', projectId: 'proj-alpha' });
    const unbound = makeSession({ id: 'b'.repeat(32), title: 'Scratch Agent', projectId: undefined });

    const boundEntries = agentMenu(bound);
    const secondBound = boundEntries.find((e): e is MenuItem => typeof e === 'object' && 'id' in e && e.id === 'second-session');
    expect(secondBound).toBeDefined();
    expect(secondBound!.label).toBe('Start a second conversation (new worktree)');
    expect(secondBound!.disabled).toBeFalsy();

    let openedFor: ManagedSession | undefined;
    const off = onSecondSessionDialogOpen((s) => { openedFor = s; });
    try {
      secondBound!.onSelect?.();
      expect(openedFor?.id).toBe(bound.id);
    } finally {
      off();
    }

    const unboundEntries = agentMenu(unbound);
    const secondUnbound = unboundEntries.find((e): e is MenuItem => typeof e === 'object' && 'id' in e && e.id === 'second-session');
    expect(secondUnbound).toBeDefined();
    expect(secondUnbound!.disabled).toBe(true);
    expect(secondUnbound!.title).toMatch(/project/i);
  });

  it('renders active sessions and scope in SecondSessionDialogFace and requires explicit confirmation before calling startSecondSession and opening the new conversation', async () => {
    const source = makeSession({ id: 'a'.repeat(32), title: 'Alpha Builder', cwd: 'C:\\Dev\\Alpha' });
    const activeSessions: ActiveAgentSession[] = [
      {
        id: source.id,
        key: source.key,
        title: source.title,
        cwd: 'C:\\Dev\\Alpha',
        provider: 'claude',
        execution: 'idle',
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
      },
      {
        id: 'c'.repeat(32),
        key: `claude:${'c'.repeat(32)}`,
        title: 'Alpha Builder (session 2)',
        cwd: 'C:\\Temp\\worktrees\\alpha\\s2',
        provider: 'claude',
        execution: 'running',
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        parentSessionId: source.id,
      },
    ];

    // Unchecked confirmation -> Start button MUST be disabled!
    const uncheckedTree = hosts(
      SecondSessionDialogFace({
        session: source,
        activeSessions,
        loading: false,
        title: 'Alpha Builder · Hotfix',
        trustRuntime: false,
        busy: false,
        onTitleChange: () => undefined,
        onTrustChange: () => undefined,
        onSubmit: () => undefined,
        onClose: () => undefined,
      }),
    );
    const allText = uncheckedTree.map((h) => textOf(h.props.children)).join(' ');
    expect(allText).toContain('Alpha Builder');
    expect(allText).toContain('claude-sonnet');
    expect(allText).toContain('C:\\Dev\\Alpha');
    expect(allText).toContain('C:\\Temp\\worktrees\\alpha\\s2');

    const startBtnUnchecked = uncheckedTree.find((h) => h.type === 'button' && h.props['data-testid'] === 'second-session-submit');
    expect(startBtnUnchecked).toBeDefined();
    expect(startBtnUnchecked!.props.disabled).toBe(true);

    // Calling submitSecondSession while trustRuntime is false MUST NOT call API.
    const startSecondSession = vi.fn();
    const dockOpen = vi.fn();
    const refreshLists = vi.fn();
    const onClose = vi.fn();
    const blocked = await submitSecondSession({
      session: source,
      title: 'Alpha Builder · Hotfix',
      trustRuntime: false,
      idempotencyKey: 'ui-key-0001',
      startSecondSession,
      dockOpen,
      refreshLists,
      onClose,
    });
    expect(blocked.ok).toBe(false);
    expect(startSecondSession).not.toHaveBeenCalled();
    expect(dockOpen).not.toHaveBeenCalled();

    // Checked confirmation -> Start button enabled and submits cleanly, refreshes queries, and opens new conversation!
    const checkedTree = hosts(
      SecondSessionDialogFace({
        session: source,
        activeSessions,
        loading: false,
        title: 'Alpha Builder · Hotfix',
        trustRuntime: true,
        busy: false,
        onTitleChange: () => undefined,
        onTrustChange: () => undefined,
        onSubmit: () => undefined,
        onClose: () => undefined,
      }),
    );
    const startBtnChecked = checkedTree.find((h) => h.type === 'button' && h.props['data-testid'] === 'second-session-submit');
    expect(startBtnChecked!.props.disabled).toBe(false);

    const newSession = makeSession({
      id: 'd'.repeat(32),
      title: 'Alpha Builder · Hotfix',
      cwd: 'C:\\Temp\\worktrees\\alpha\\hotfix',
      agentId: 'agent_1111111111111111',
      parentSessionId: source.id,
    });
    startSecondSession.mockResolvedValue({
      session: newSession,
      agentId: 'agent_1111111111111111',
      worktreePath: newSession.cwd,
      activeSessions: [...activeSessions],
      activeCount: 3,
    });

    const submitted = await submitSecondSession({
      session: source,
      title: 'Alpha Builder · Hotfix',
      trustRuntime: true,
      idempotencyKey: 'ui-key-0002',
      startSecondSession,
      dockOpen,
      refreshLists,
      onClose,
    });
    expect(submitted.ok).toBe(true);
    expect(startSecondSession).toHaveBeenCalledWith(source.id, {
      idempotencyKey: 'ui-key-0002',
      trustRuntime: true,
      title: 'Alpha Builder · Hotfix',
    });
    expect(refreshLists).toHaveBeenCalledTimes(1);
    expect(dockOpen).toHaveBeenCalledWith('conversation', {
      sessionKey: newSession.key,
      title: newSession.title,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('counts active non-archived sessions per persistent agentId for AgentStrip badge without merging separate agents', () => {
    const parent = makeSession({ id: 'a'.repeat(32), title: 'Builder' });
    const child = makeSession({
      id: 'b'.repeat(32),
      title: 'Builder (session 2)',
      agentId: 'agent_1234567890abcdef',
      parentSessionId: parent.id,
    });
    const archivedChild = makeSession({
      id: 'c'.repeat(32),
      title: 'Builder (archived)',
      agentId: 'agent_1234567890abcdef',
      parentSessionId: parent.id,
      archivedAt: '2026-12-07T11:00:00.000Z',
    });
    const separateSameName = makeSession({ id: 'd'.repeat(32), title: 'Builder' });

    const counts = countActiveAgentSessions([parent, child, archivedChild, separateSameName]);
    expect(counts.get(parent.id)).toBe(2);
    expect(counts.get(child.id)).toBe(2);
    expect(counts.get(archivedChild.id)).toBeUndefined();
    expect(counts.get(separateSameName.id)).toBe(1);
  });

  it('Verifier P3 #3: resolves transitive parentSessionId -> agentId across archived intermediate parents while counting only active sessions', () => {
    const s1 = makeSession({ id: '1'.repeat(32), title: 'Builder Root' });
    const s2Archived = makeSession({
      id: '2'.repeat(32),
      title: 'Builder Intermediate (archived)',
      agentId: 'agent_aaaaaaaaaaaaaaaa',
      parentSessionId: s1.id,
      archivedAt: '2026-12-07T11:30:00.000Z',
    });
    const s3Active = makeSession({
      id: '3'.repeat(32),
      title: 'Builder Grandchild (active)',
      agentId: 'agent_aaaaaaaaaaaaaaaa',
      parentSessionId: s2Archived.id,
    });
    const separate = makeSession({ id: '4'.repeat(32), title: 'Builder Root' });

    const counts = countActiveAgentSessions([s1, s2Archived, s3Active, separate]);
    expect(counts.get(s1.id)).toBe(2);
    expect(counts.get(s3Active.id)).toBe(2);
    expect(counts.get(s2Archived.id)).toBeUndefined();
    expect(counts.get(separate.id)).toBe(1);
  });
});
