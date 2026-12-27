import { useMemo } from 'react';
import type { GraphManifestEntry, Project } from '@shared/types';
import { useApp } from '../store';

/**
 * Store selectors that return stable references (a selector that builds a new array on every call makes React
 * re-render without end under zustand 5): select the stored array, derive in useMemo.
 */
const NO_PROJECTS: Project[] = [];
const NO_GRAPHS: GraphManifestEntry[] = [];

export function useProjects(): Project[] {
  return useApp((s) => s.ws?.projects ?? NO_PROJECTS);
}

export function useLiveProjects(): Project[] {
  const all = useProjects();
  return useMemo(() => all.filter((p) => !p.archived), [all]);
}

export function useGraphs(): GraphManifestEntry[] {
  return useApp((s) => s.ws?.graphs ?? NO_GRAPHS);
}
