import { useCallback, useEffect, useState } from 'react';
import { request } from '../api';
import type { RuntimesReport } from '@shared/runtimes';
import type { RuntimeDetectionReport } from '@shared/runtime-contract';
import { accountRouteChanged } from './managed-api';

/** System › Runtimes and New agent's real-turn line (wave 5 P3, 2026-11-05): GET /api/managed/runtimes, read only.
 * Detection (upgrade plan 3.2, 2026-11-10): the kept answer, or a new one when none is fresh; Check again is a change, so
 * it goes out holding the page key as every change from the page does. */
export const runtimesApi = {
  report: () => request<RuntimesReport>('GET', '/api/managed/runtimes'),
  detection: () => request<RuntimeDetectionReport>('GET', '/api/runtimes/detection'),
  checkAgain: () => request<RuntimeDetectionReport>('POST', '/api/runtimes/detection/check', {}),
};

/** Detection while `on` (read once each time the section opens, never on a timer) and Check again. An error leaves the
 * last answer. */
export function useRuntimeDetection(on: boolean, onRechecked?: () => void): { detection?: RuntimeDetectionReport; error?: string; checking: boolean; checkAgain: () => void } {
  const [detection, setDetection] = useState<RuntimeDetectionReport>(), [error, setError] = useState<string>(), [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!on) return;
    let live = true;
    setChecking(true);
    runtimesApi.detection().then(r => { if (live) { setDetection(r); setError(undefined); accountRouteChanged(); } }).catch(e => { if (live) setError((e as Error).message); }).finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [on]);
  const checkAgain = useCallback(() => {
    setChecking(true);
    runtimesApi.checkAgain().then(r => { setDetection(r); setError(undefined); accountRouteChanged(); onRechecked?.(); }).catch(e => setError((e as Error).message)).finally(() => setChecking(false));
  }, [onRechecked]);
  return { detection, error, checking, checkAgain };
}

/** The report while `on`, read again by reload() (after Nebula's rules are added or a start) and whenever `key` changes
 * (New agent passes its runtime: a turn confirmed after the start's reply is read on the next pick). An error leaves the
 * last report. */
export function useRuntimes(on: boolean, key?: string): { report?: RuntimesReport; error?: string; reload: () => void } {
  const [report, setReport] = useState<RuntimesReport>(), [error, setError] = useState<string>(), [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    runtimesApi.report().then(r => { if (live) { setReport(r); setError(undefined); } }).catch(e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [on, n, key]);
  const reload = useCallback(() => setN(x => x + 1), []);
  return { report, error, reload };
}
