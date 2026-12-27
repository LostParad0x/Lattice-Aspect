import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ApiError,
  activateAnnotationProvenance,
  createDiffAnnotation,
  listDiffAnnotations,
  reanchorDiffAnnotation,
  reconcileDiffAnnotations,
  recordSwarmDecision,
  reopenDiffAnnotation,
  resolveDiffAnnotation,
  revokeSwarmDecision,
  routeAnnotationToIssue,
  api,
} from '../../api';
import type {
  CreateDiffAnnotationInput,
  DiffAnnotationMutationResponse,
  DiffAnnotationRecord,
  DiffAnnotationSide,
  LinkedFindingInfo,
  LinkedWaiverInfo,
  ReanchorDiffAnnotationInput,
  ReconcileDiffAnnotationsInput,
  RecordSwarmDecisionInput,
  RouteAnnotationToIssueInput,
} from './types';
import { normalizeAnnotationPath } from './diff-lines';

export interface PendingProvenanceReanchor {
  readonly annotation: DiffAnnotationRecord;
  readonly input: ReanchorDiffAnnotationInput;
}

export interface ProvenanceReanchorFlowResult {
  readonly status: 'reanchored' | 'activation_required' | 'error';
  readonly annotation?: DiffAnnotationRecord;
  readonly error?: string;
}

export const PROVENANCE_HELD_MESSAGE =
  'The comment wasn’t moved, because comment history isn’t turned on. Nothing was upgraded.';

/** Detects server 409 CONFLICT refusal when v7 provenance storage has not yet been owner-activated. */
export function isProvenanceActivationRequiredError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.status !== 409) return false;
    return /provenance|schema upgrade to v7|activate-provenance/i.test(err.message);
  }
  if (err && typeof err === 'object' && 'status' in err && 'message' in err) {
    const status = Number((err as { status?: unknown }).status);
    const message = String((err as { message?: unknown }).message ?? '');
    return status === 409 && /provenance|schema upgrade to v7|activate-provenance/i.test(message);
  }
  return false;
}

/** Builds a strict manual re-anchor payload (never forwards schema migration flags; activation uses activate-provenance). */
export function sanitizeReanchorInput(input: ReanchorDiffAnnotationInput): ReanchorDiffAnnotationInput {
  const clean: ReanchorDiffAnnotationInput = {
    revisionRef: input.revisionRef,
    startLine: input.startLine,
    endLine: input.endLine,
    ...(input.snapshotSha !== undefined ? { snapshotSha: input.snapshotSha } : {}),
    ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
    ...(input.staged !== undefined ? { staged: input.staged } : {}),
    ...(input.lineAnchorSha !== undefined ? { lineAnchorSha: input.lineAnchorSha } : {}),
    ...(input.lineAnchorContent !== undefined ? { lineAnchorContent: input.lineAnchorContent } : {}),
  };
  return clean;
}

/**
 * Production provenance-gated re-anchor step shared by `useAnnotations` across all panels.
 * - If `provenanceActive === false`, holds immediately for owner consent without firing an unconsented mutation.
 * - Otherwise calls `reanchorFn`; if the server returns 409 provenance-required, holds for owner consent.
 * - Once activated (`provenanceActive === true`), re-anchors immediately with zero prompt.
 */
export async function attemptReanchorWithProvenanceGate(
  annotation: DiffAnnotationRecord,
  input: ReanchorDiffAnnotationInput,
  opts: {
    readonly provenanceActive: boolean | undefined;
    readonly reanchorFn?: (id: string, body: ReanchorDiffAnnotationInput) => Promise<DiffAnnotationMutationResponse>;
  },
): Promise<ProvenanceReanchorFlowResult> {
  if (opts.provenanceActive === false) {
    return { status: 'activation_required' };
  }
  const doReanchor = opts.reanchorFn ?? reanchorDiffAnnotation;
  try {
    const res = await doReanchor(annotation.id, sanitizeReanchorInput(input));
    return { status: 'reanchored', annotation: res.annotation };
  } catch (err) {
    if (isProvenanceActivationRequiredError(err)) {
      return { status: 'activation_required' };
    }
    return { status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Production owner-confirmed activation + immediate pending re-anchor completion.
 * Calls `POST /api/native-hosts/swarm/annotations/activate-provenance`, then immediately executes the held
 * `PATCH /api/native-hosts/swarm/annotations/:id/reanchor`.
 */
export async function confirmProvenanceAndCompleteReanchor(
  pending: PendingProvenanceReanchor,
  opts: {
    readonly activateFn?: () => Promise<{ activated: boolean; alreadyActive: boolean; schemaVersion: number }>;
    readonly reanchorFn?: (id: string, body: ReanchorDiffAnnotationInput) => Promise<DiffAnnotationMutationResponse>;
  } = {},
): Promise<{
  readonly activated: boolean;
  readonly schemaVersion?: number;
  readonly annotation?: DiffAnnotationRecord;
  readonly error?: string;
}> {
  const doActivate = opts.activateFn ?? activateAnnotationProvenance;
  const doReanchor = opts.reanchorFn ?? reanchorDiffAnnotation;
  try {
    const actRes = await doActivate();
    if (!actRes?.activated) {
      return { activated: false, error: 'The app couldn’t confirm that comment history was turned on.' };
    }
    const res = await doReanchor(pending.annotation.id, sanitizeReanchorInput(pending.input));
    return { activated: true, schemaVersion: actRes.schemaVersion, annotation: res.annotation };
  } catch (err) {
    return { activated: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Lightweight client-only event bus so Changes Inspector, Diff Review, and Editor stay in sync
 * after an explicit user mutation (never initiates network calls unless a mounted panel subscribes).
 */
type BusListener = () => void;
const listeners = new Set<BusListener>();

export const annotationsBus = {
  subscribe(fn: BusListener): () => void {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  emit(): void {
    for (const fn of listeners) fn();
  },
};

export interface UseAnnotationsOptions {
  projectId?: string;
  repositoryKey?: string;
  revisionRef?: string;
  filePath?: string;
  side?: DiffAnnotationSide;
  enabled?: boolean;
}

export interface UseAnnotationsResult {
  annotations: DiffAnnotationRecord[];
  findingsById: ReadonlyMap<string, LinkedFindingInfo>;
  waiversByFindingId: ReadonlyMap<string, LinkedWaiverInfo>;
  suggestedLinesById: ReadonlyMap<string, { startLine: number; endLine: number }>;
  loading: boolean;
  mutating: boolean;
  unavailableReason: string | null;
  error: string | null;
  provenanceActive: boolean | undefined;
  pendingProvenanceReanchor: PendingProvenanceReanchor | null;
  provenanceError: string | null;
  provenanceHeldNotice: string | null;
  clearError: () => void;
  clearProvenanceHeldNotice: () => void;
  refresh: () => Promise<void>;
  create: (input: CreateDiffAnnotationInput) => Promise<DiffAnnotationRecord | undefined>;
  resolve: (id: string) => Promise<DiffAnnotationRecord | undefined>;
  reopen: (id: string) => Promise<DiffAnnotationRecord | undefined>;
  reanchor: (id: string, input: ReanchorDiffAnnotationInput) => Promise<DiffAnnotationRecord | undefined>;
  requestReanchor: (annotation: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput) => Promise<DiffAnnotationRecord | undefined>;
  confirmProvenanceActivation: () => Promise<DiffAnnotationRecord | undefined>;
  cancelProvenanceActivation: () => void;
  reconcile: (input: ReconcileDiffAnnotationsInput) => Promise<boolean>;
  activateProvenance: () => Promise<boolean>;
  routeToIssue: (id: string, input?: RouteAnnotationToIssueInput) => Promise<DiffAnnotationRecord | undefined>;
  recordWaiver: (input: RecordSwarmDecisionInput) => Promise<boolean>;
  revokeWaiver: (decisionId: string, reason?: string) => Promise<boolean>;
}

export function annotationTargetKey(opts: {
  readonly projectId?: string;
  readonly repositoryKey?: string;
  readonly revisionRef?: string;
  readonly filePath?: string;
  readonly side?: DiffAnnotationSide;
}): string {
  return [opts.projectId ?? '', opts.repositoryKey ?? '', opts.revisionRef ?? '', opts.filePath ?? '', opts.side ?? ''].join('\0');
}

const EMPTY_FINDINGS_MAP: ReadonlyMap<string, LinkedFindingInfo> = new Map();
const EMPTY_WAIVERS_MAP: ReadonlyMap<string, LinkedWaiverInfo> = new Map();
const EMPTY_SUGGESTED_MAP: ReadonlyMap<string, { startLine: number; endLine: number }> = new Map();

/**
 * Read-only hydration + explicit user-triggered mutation lifecycle for revision-bound diff annotations.
 * Opening, expanding, or moving UI panels only performs read-only GETs; every mutation requires an
 * explicit user action and carries the per-boot owner approval token via api.ts.
 *
 * Uses a monotonic request generation + AbortController + target identity key so late responses,
 * errors, or finalizers from a previous project/mode/revision never attach to the active target.
 */
export function useAnnotations(opts: UseAnnotationsOptions): UseAnnotationsResult {
  const { projectId, repositoryKey, revisionRef, filePath, side, enabled = true } = opts;
  const normPath = useMemo(() => (filePath ? normalizeAnnotationPath(filePath) : undefined), [filePath]);
  const activeKey = useMemo(
    () => annotationTargetKey({
      ...(projectId ? { projectId } : {}),
      ...(repositoryKey ? { repositoryKey } : {}),
      ...(revisionRef ? { revisionRef } : {}),
      ...(normPath ? { filePath: normPath } : {}),
      ...(side ? { side } : {}),
    }),
    [projectId, repositoryKey, revisionRef, normPath, side],
  );
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const loadGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const [loaded, setLoaded] = useState<{
    key: string;
    annotations: DiffAnnotationRecord[];
    findingsById: Map<string, LinkedFindingInfo>;
    waiversByFindingId: Map<string, LinkedWaiverInfo>;
    suggestedLinesById: Map<string, { startLine: number; endLine: number }>;
    unavailableReason: string | null;
    error: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [provenanceActive, setProvenanceActive] = useState<boolean | undefined>(undefined);
  const [pendingProvenanceReanchor, setPendingProvenanceReanchor] = useState<PendingProvenanceReanchor | null>(null);
  const [provenanceError, setProvenanceError] = useState<string | null>(null);
  const [provenanceHeldNotice, setProvenanceHeldNotice] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async (externalSignal?: AbortSignal) => {
    abortRef.current?.abort();
    const gen = ++loadGenRef.current;
    const reqKey = activeKey;
    if (!enabled || !projectId) {
      abortRef.current = null;
      setLoaded(null);
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    abortRef.current = ac;
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ac.abort();
        return;
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const isCurrent = () => !ac.signal.aborted && loadGenRef.current === gen && activeKeyRef.current === reqKey;
    setLoading(true);
    setLoaded((prev) => (prev && prev.key === reqKey ? { ...prev, error: null } : prev));
    try {
      const res = await listDiffAnnotations(
        {
          projectId,
          ...(repositoryKey ? { repositoryKey } : {}),
          ...(revisionRef ? { revisionRef } : {}),
          ...(normPath ? { filePath: normPath } : {}),
          ...(side ? { side } : {}),
          limit: 200,
        },
        ac.signal,
      );
      if (!isCurrent()) return;
      const nextList = Array.isArray(res.annotations) ? res.annotations : [];
      if (typeof res.provenanceActive === 'boolean') {
        setProvenanceActive(res.provenanceActive);
      } else if (nextList.some((item) => Boolean(item.provenance))) {
        setProvenanceActive(true);
      }

      let fMap = new Map<string, LinkedFindingInfo>();
      let wMap = new Map<string, LinkedWaiverInfo>();
      // Best-effort read-only hydration of linked findings & recorded owner waivers (never blocks annotations).
      try {
        const state = await api.swarmState(ac.signal);
        if (!isCurrent()) return;
        fMap = new Map<string, LinkedFindingInfo>();
        for (const rev of state.reviews ?? []) {
          for (const f of rev.findings ?? []) {
            fMap.set(f.id, {
              id: f.id,
              reviewId: f.reviewId,
              severity: f.severity,
              criterionRef: f.criterionRef,
              summary: f.summary,
              evidence: f.evidence,
              status: f.status,
              ...(f.spawnedTaskId ? { spawnedTaskId: f.spawnedTaskId } : {}),
            });
          }
        }
        const supersededDecisionIds = new Set(
          (state.decisions ?? []).map((dec) => dec.supersedesId).filter((id): id is string => Boolean(id)),
        );
        wMap = new Map<string, LinkedWaiverInfo>();
        for (const dec of state.decisions ?? []) {
          if (supersededDecisionIds.has(dec.id)) continue;
          for (const fid of dec.waivedFindingIds ?? []) {
            const linkedFinding = fMap.get(fid);
            if (linkedFinding && linkedFinding.status !== 'waived') continue;
            if (!wMap.has(fid)) {
              wMap.set(fid, {
                decisionId: dec.id,
                decisionText: dec.decisionText,
                revisionRef: dec.revisionRef,
                authority: dec.authority,
                createdAt: dec.createdAt,
              });
            }
          }
        }
      } catch {
        // Swarm state may be unavailable or disabled; standalone annotations remain fully usable.
      }
      if (!isCurrent()) return;
      setLoaded((prev) => ({
        key: reqKey,
        annotations: nextList,
        findingsById: fMap,
        waiversByFindingId: wMap,
        suggestedLinesById: prev && prev.key === reqKey ? prev.suggestedLinesById : new Map(),
        unavailableReason: null,
        error: null,
      }));
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
        setLoaded({
          key: reqKey,
          annotations: [],
          findingsById: new Map(),
          waiversByFindingId: new Map(),
          suggestedLinesById: new Map(),
          unavailableReason: 'Revision annotations are not enabled on this service.',
          error: null,
        });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        setLoaded((prev) => ({
          key: reqKey,
          annotations: prev && prev.key === reqKey ? prev.annotations : [],
          findingsById: prev && prev.key === reqKey ? prev.findingsById : new Map(),
          waiversByFindingId: prev && prev.key === reqKey ? prev.waiversByFindingId : new Map(),
          suggestedLinesById: prev && prev.key === reqKey ? prev.suggestedLinesById : new Map(),
          unavailableReason: null,
          error: message,
        }));
      }
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (isCurrent()) setLoading(false);
    }
  }, [activeKey, enabled, projectId, repositoryKey, revisionRef, normPath, side]);

  useEffect(() => {
    setPendingProvenanceReanchor(null);
    setProvenanceError(null);
    setProvenanceHeldNotice(null);
  }, [activeKey]);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => {
      ac.abort();
      abortRef.current?.abort();
    };
  }, [load, tick]);

  useEffect(() => annotationsBus.subscribe(() => setTick((t) => t + 1)), []);

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  const setCurrentError = useCallback((reqKey: string, message: string | null) => {
    if (activeKeyRef.current !== reqKey) return;
    setLoaded((prev) => ({
      key: reqKey,
      annotations: prev && prev.key === reqKey ? prev.annotations : [],
      findingsById: prev && prev.key === reqKey ? prev.findingsById : new Map(),
      waiversByFindingId: prev && prev.key === reqKey ? prev.waiversByFindingId : new Map(),
      suggestedLinesById: prev && prev.key === reqKey ? prev.suggestedLinesById : new Map(),
      unavailableReason: prev && prev.key === reqKey ? prev.unavailableReason : null,
      error: message,
    }));
  }, []);

  const updateCurrentAnnotations = useCallback((reqKey: string, updater: (prev: DiffAnnotationRecord[]) => DiffAnnotationRecord[]) => {
    if (activeKeyRef.current !== reqKey) return;
    setLoaded((prev) => ({
      key: reqKey,
      annotations: updater(prev && prev.key === reqKey ? prev.annotations : []),
      findingsById: prev && prev.key === reqKey ? prev.findingsById : new Map(),
      waiversByFindingId: prev && prev.key === reqKey ? prev.waiversByFindingId : new Map(),
      suggestedLinesById: prev && prev.key === reqKey ? prev.suggestedLinesById : new Map(),
      unavailableReason: prev && prev.key === reqKey ? prev.unavailableReason : null,
      error: null,
    }));
  }, []);

  const runMutation = useCallback(async <T,>(work: (reqKey: string) => Promise<T>): Promise<T | undefined> => {
    const reqKey = activeKeyRef.current;
    setMutating(true);
    setCurrentError(reqKey, null);
    try {
      const out = await work(reqKey);
      annotationsBus.emit();
      return out;
    } catch (err) {
      setCurrentError(reqKey, err instanceof Error ? err.message : String(err));
      return undefined;
    } finally {
      setMutating(false);
    }
  }, [setCurrentError]);

  const create = useCallback(
    (input: CreateDiffAnnotationInput) =>
      runMutation(async (reqKey) => {
        const res = await createDiffAnnotation(input);
        updateCurrentAnnotations(reqKey, (prev) => [res.annotation, ...prev.filter((a) => a.id !== res.annotation.id)]);
        return res.annotation;
      }),
    [runMutation, updateCurrentAnnotations],
  );

  const resolve = useCallback(
    (id: string) =>
      runMutation(async (reqKey) => {
        const res = await resolveDiffAnnotation(id);
        updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === id ? res.annotation : a)));
        return res.annotation;
      }),
    [runMutation, updateCurrentAnnotations],
  );

  const reopen = useCallback(
    (id: string) =>
      runMutation(async (reqKey) => {
        const res = await reopenDiffAnnotation(id);
        updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === id ? res.annotation : a)));
        return res.annotation;
      }),
    [runMutation, updateCurrentAnnotations],
  );

  const reanchor = useCallback(
    (id: string, input: ReanchorDiffAnnotationInput) =>
      runMutation(async (reqKey) => {
        const res = await reanchorDiffAnnotation(id, sanitizeReanchorInput(input));
        setProvenanceActive(true);
        updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === id ? res.annotation : a)));
        return res.annotation;
      }),
    [runMutation, updateCurrentAnnotations],
  );

  const requestReanchor = useCallback(
    async (annotation: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput): Promise<DiffAnnotationRecord | undefined> => {
      const reqKey = activeKeyRef.current;
      setCurrentError(reqKey, null);
      setProvenanceError(null);
      setProvenanceHeldNotice(null);
      if (provenanceActive === false) {
        setPendingProvenanceReanchor({ annotation, input });
        return undefined;
      }
      setMutating(true);
      try {
        const outcome = await attemptReanchorWithProvenanceGate(annotation, input, { provenanceActive });
        if (activeKeyRef.current !== reqKey) return undefined;
        if (outcome.status === 'activation_required') {
          setProvenanceActive(false);
          setPendingProvenanceReanchor({ annotation, input });
          return undefined;
        }
        if (outcome.status === 'reanchored' && outcome.annotation) {
          setProvenanceActive(true);
          updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === annotation.id ? outcome.annotation! : a)));
          annotationsBus.emit();
          return outcome.annotation;
        }
        if (outcome.error) {
          setCurrentError(reqKey, outcome.error);
        }
        return undefined;
      } finally {
        setMutating(false);
      }
    },
    [provenanceActive, setCurrentError, updateCurrentAnnotations],
  );

  const confirmProvenanceActivation = useCallback(async (): Promise<DiffAnnotationRecord | undefined> => {
    const pending = pendingProvenanceReanchor;
    if (!pending) return undefined;
    const reqKey = activeKeyRef.current;
    setMutating(true);
    setProvenanceError(null);
    setProvenanceHeldNotice(null);
    try {
      const outcome = await confirmProvenanceAndCompleteReanchor(pending);
      if (outcome.activated) {
        setProvenanceActive(true);
      }
      if (activeKeyRef.current !== reqKey) return undefined;
      if (outcome.annotation) {
        updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === pending.annotation.id ? outcome.annotation! : a)));
        setPendingProvenanceReanchor(null);
        annotationsBus.emit();
        return outcome.annotation;
      }
      setProvenanceError(outcome.error ?? 'Couldn’t turn on comment history.');
      return undefined;
    } finally {
      setMutating(false);
    }
  }, [pendingProvenanceReanchor, updateCurrentAnnotations]);

  const cancelProvenanceActivation = useCallback(() => {
    setPendingProvenanceReanchor(null);
    setProvenanceError(null);
    setProvenanceHeldNotice(PROVENANCE_HELD_MESSAGE);
  }, []);

  const clearProvenanceHeldNotice = useCallback(() => setProvenanceHeldNotice(null), []);

  const reconcile = useCallback(
    async (input: ReconcileDiffAnnotationsInput): Promise<boolean> => {
      const res = await runMutation(async (reqKey) => {
        const out = await reconcileDiffAnnotations(input);
        if (out?.result?.items?.length && activeKeyRef.current === reqKey) {
          setLoaded((prev) => {
            if (!prev || prev.key !== reqKey) return prev;
            const next = new Map(prev.suggestedLinesById);
            for (const item of out.result.items) {
              if (item.suggestedStartLine !== undefined && item.suggestedEndLine !== undefined) {
                next.set(item.annotationId, {
                  startLine: item.suggestedStartLine,
                  endLine: item.suggestedEndLine,
                });
              }
            }
            return { ...prev, suggestedLinesById: next };
          });
        }
        return out;
      });
      return res !== undefined;
    },
    [runMutation],
  );

  const activateProvenance = useCallback(
    async (): Promise<boolean> => {
      const res = await runMutation(() => activateAnnotationProvenance());
      if (res?.activated) setProvenanceActive(true);
      return Boolean(res?.activated);
    },
    [runMutation],
  );

  const routeToIssue = useCallback(
    (id: string, input: RouteAnnotationToIssueInput = {}) =>
      runMutation(async (reqKey) => {
        const res = await routeAnnotationToIssue(id, input);
        updateCurrentAnnotations(reqKey, (prev) => prev.map((a) => (a.id === id ? res.annotation : a)));
        return res.annotation;
      }),
    [runMutation, updateCurrentAnnotations],
  );

  const recordWaiver = useCallback(
    async (input: RecordSwarmDecisionInput): Promise<boolean> => {
      const res = await runMutation(() => recordSwarmDecision(input));
      return res !== undefined;
    },
    [runMutation],
  );

  const revokeWaiver = useCallback(
    async (decisionId: string, reason = 'Owner revoked waiver from diff review'): Promise<boolean> => {
      const res = await runMutation(() => revokeSwarmDecision(decisionId, reason));
      return res !== undefined;
    },
    [runMutation],
  );

  const clearError = useCallback(() => {
    setCurrentError(activeKeyRef.current, null);
  }, [setCurrentError]);

  const current = loaded && loaded.key === activeKey ? loaded : null;
  const annotations = current?.annotations ?? [];
  const findingsById = current?.findingsById ?? EMPTY_FINDINGS_MAP;
  const waiversByFindingId = current?.waiversByFindingId ?? EMPTY_WAIVERS_MAP;
  const suggestedLinesById = current?.suggestedLinesById ?? EMPTY_SUGGESTED_MAP;
  const unavailableReason = current?.unavailableReason ?? null;
  const error = current?.error ?? null;

  return {
    annotations,
    findingsById,
    waiversByFindingId,
    suggestedLinesById,
    loading,
    mutating,
    unavailableReason,
    error,
    provenanceActive,
    pendingProvenanceReanchor,
    provenanceError,
    provenanceHeldNotice,
    clearError,
    clearProvenanceHeldNotice,
    refresh,
    create,
    resolve,
    reopen,
    reanchor,
    requestReanchor,
    confirmProvenanceActivation,
    cancelProvenanceActivation,
    reconcile,
    activateProvenance,
    routeToIssue,
    recordWaiver,
    revokeWaiver,
  };
}

/**
 * Tracks whether a panel container is narrower than `breakpointPx` so Layout C automatically
 * falls back from the collapsible right rail to inline thread cards below anchored lines.
 */
export function useContainerNarrow(ref: RefObject<HTMLElement | null>, breakpointPx = 820): boolean {
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = (width: number) => {
      if (width > 0) setNarrow(width < breakpointPx);
    };
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) update(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, breakpointPx]);

  return narrow;
}
